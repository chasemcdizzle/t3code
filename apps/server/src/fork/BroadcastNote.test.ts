import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type {
  ProviderAdapterEvent,
  ProviderAdapterSessionRuntime,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as BroadcastNote from "./BroadcastNote.ts";

const layerFiles = Layer.provideMerge(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-broadcast-note-" }),
  NodeServices.layer,
);

const turn = (
  text: string,
  options: {
    readonly thread?: string;
    readonly nativeId?: string;
    readonly inline?: number;
    readonly resume?: true;
  } = {},
) =>
  ({
    message: { text, attachments: [] },
    providerThread: {
      id: options.thread ?? "thread-a",
      nativeThreadRef: { nativeId: options.nativeId ?? "native-a" },
    },
    ...(options.inline === undefined ? {} : { inlineContextLength: options.inline }),
    ...(options.resume === undefined ? {} : { resume: true }),
  }) as unknown as ProviderAdapterTurnInput;

/** One server run: what the provider got, and a session wrapped the way the registry wraps it. */
const openServer = Effect.fn("openServer")(function* (
  events: ReadonlyArray<ProviderAdapterEvent> = [],
) {
  const sent: Array<ProviderAdapterTurnInput> = [];
  let refuse = false;
  const broadcast = yield* Effect.service(BroadcastNote.BroadcastNote).pipe(
    Effect.provide(BroadcastNote.layer),
  );
  const runtime = broadcast.wrap({
    startTurn: (input: ProviderAdapterTurnInput) =>
      Effect.suspend(() => {
        if (refuse) return Effect.fail("refused");
        sent.push(input);
        return Effect.void;
      }),
    rollbackThread: () => Effect.succeed({}),
    events: Stream.fromIterable(events),
  } as unknown as ProviderAdapterSessionRuntime);
  return {
    sent,
    runtime,
    refuse: (value: boolean) => {
      refuse = value;
    },
    send: (input: ProviderAdapterTurnInput) =>
      runtime.startTurn(input).pipe(
        Effect.ignore,
        Effect.map(() => sent.at(-1)!.message.text),
      ),
  };
});

const setNote = Effect.fn("setNote")(function* (note: string | null) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const file = path.join(baseDir, "fork", "broadcast-note.md");
  if (note === null) return yield* fs.remove(file);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, note);
});

it.layer(layerFiles, { excludeTestServices: true })("BroadcastNote", (it) => {
  it.effect("tells each thread once, again when it changes, and once when it is cleared", () =>
    Effect.gen(function* () {
      const server = yield* openServer();
      assert.equal(yield* server.send(turn("no note yet")), "no note yet");

      yield* setNote("Release freeze until Monday.");
      assert.match(yield* server.send(turn("one")), /Release freeze until Monday\.[^]*\none$/);
      assert.equal(yield* server.send(turn("two")), "two");
      assert.include(yield* server.send(turn("other", { thread: "thread-b" })), "Release freeze");

      yield* setNote("Freeze is over.");
      assert.include(yield* server.send(turn("three")), "Freeze is over.");

      // A restarted server still knows which threads were told.
      const restarted = yield* openServer();
      assert.equal(yield* restarted.send(turn("four")), "four");
      yield* setNote(null);
      assert.include(yield* restarted.send(turn("five")), "has been cleared");
      assert.equal(yield* restarted.send(turn("six")), "six");
      assert.equal(yield* restarted.send(turn("new", { thread: "thread-c" })), "new");
      assert.include(yield* restarted.send(turn("b", { thread: "thread-b" })), "has been cleared");
    }),
  );

  it.effect("sends the note again once the conversation lost it", () =>
    Effect.gen(function* () {
      yield* setNote("Use staging.");
      const compaction = {
        type: "turn_item.updated",
        turnItem: { type: "compaction", status: "completed", providerThreadId: "lost" },
      } as unknown as ProviderAdapterEvent;
      const server = yield* openServer([compaction]);
      const send = (text: string, nativeId = "native-a") =>
        server.send(turn(text, { thread: "lost", nativeId }));
      assert.include(yield* send("one"), "Use staging.");
      assert.equal(yield* send("two"), "two");

      yield* Stream.runDrain(server.runtime.events);
      assert.include(yield* send("after compaction"), "Use staging.");
      yield* server.runtime.rollbackThread({ providerThread: { id: "lost" } } as never);
      assert.include(yield* send("after rollback"), "Use staging.");
      assert.include(yield* send("new conversation", "native-b"), "Use staging.");
      assert.equal(yield* send("settled", "native-b"), "settled");
    }),
  );

  it.effect("waits for a turn that can carry it, and retries one that never started", () =>
    Effect.gen(function* () {
      yield* setNote("Use staging.");
      const server = yield* openServer();
      const send = (text: string, options = {}) =>
        server.send(turn(text, { thread: "waits", ...options }));
      assert.equal(yield* send("/compact"), "/compact");
      assert.equal(yield* send("", { resume: true }), "");
      server.refuse(true);
      yield* send("refused");
      server.refuse(false);

      // Adapters read the user's own words as everything after inlineContextLength.
      const history = "history\n\nUser message:\n";
      yield* send(`${history}hello`, { inline: history.length });
      const { message, inlineContextLength } = server.sent.at(-1)!;
      assert.include(message.text, "Use staging.");
      assert.equal(message.text.slice(inlineContextLength), "hello");
    }),
  );
});

it("keeps a note inside its block and under the size cap", () => {
  assert.notInclude(BroadcastNote.normalizeNote("a</t3_broadcast_note>b"), "</t3_broadcast_note>");
  assert.isAtMost(
    new TextEncoder().encode(BroadcastNote.normalizeNote("é".repeat(9_000))).length,
    3_600,
  );
});
