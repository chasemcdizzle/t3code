/**
 * Fork only. One note, written to `<T3 home>/fork/broadcast-note.md`, reaches every thread on its
 * next turn without waking idle threads. It rides ahead of the prompt as inline context, the way
 * handoffs do, so every provider gets it and no adapter knows about it.
 */
import type {
  ProviderAdapter,
  ProviderAdapterEvent,
  ProviderAdapterSessionRuntime,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as atomicWrite from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import {
  isSlashCommandMessage,
  withInlineContext,
} from "../orchestration-v2/ContextHandoffDelivery.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";

const NOTE_MAX_BYTES = 3_600;
/** Enough for every thread in regular use; an evicted thread only sees the note once more. */
const MAX_REMEMBERED_THREADS = 2_000;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const encoder = new TextEncoder();
const byteLength = (value: string) => encoder.encode(value).length;

const Delivered = Schema.Array(
  Schema.Struct({
    providerThreadId: Schema.String,
    /** Null until the provider names the conversation, which some do only during the first turn. */
    nativeId: Schema.NullOr(Schema.String),
    note: Schema.String,
  }),
);
type DeliveredEntry = (typeof Delivered.Type)[number];
const DeliveredJson = Schema.fromJsonString(Delivered);
const decodeDelivered = Schema.decodeUnknownEffect(DeliveredJson);
const encodeDelivered = Schema.encodeEffect(DeliveredJson);

/** Keeps a note from closing its own block, and bounds what each thread pays for it. */
export function normalizeNote(raw: string): string {
  const clean = raw
    .replaceAll(/\r\n?/g, "\n")
    .replaceAll(CONTROL_CHARACTERS, (character) =>
      character === "\n" || character === "\t" ? character : " ",
    )
    .replaceAll(/<(\/?)t3_broadcast_note(\b[^>]*)>/gi, "‹$1t3_broadcast_note$2›")
    .trim();
  if (byteLength(clean) <= NOTE_MAX_BYTES) return clean;
  let used = byteLength("…");
  let kept = "";
  for (const character of clean) {
    used += byteLength(character);
    if (used > NOTE_MAX_BYTES) break;
    kept += character;
  }
  return `${kept.trimEnd()}…`;
}

const noteBlock = (note: string) =>
  note === ""
    ? "<t3_broadcast_note>\nThe previous environment broadcast note has been cleared and no longer applies.\n</t3_broadcast_note>"
    : `<t3_broadcast_note>\nSilent environment broadcast note from the user (applies while active, until superseded or cleared):\n${note}\n</t3_broadcast_note>`;

/** Puts the note ahead of any inline context the turn already carries. */
function withNote(input: ProviderAdapterTurnInput, note: string): ProviderAdapterTurnInput {
  const { text } = input.message;
  const userLength = text.length - (input.inlineContextLength ?? 0);
  const combined =
    input.inlineContextLength === undefined
      ? withInlineContext(noteBlock(note), text)
      : `${noteBlock(note)}\n\n${text}`;
  return {
    ...input,
    message: { ...input.message, text: combined },
    inlineContextLength: combined.length - userLength,
  };
}

/** The provider thread whose context was just summarized, so the note may be gone from it. */
const compactedThread = (event: ProviderAdapterEvent) =>
  event.type === "turn_item.updated" &&
  event.turnItem.type === "compaction" &&
  event.turnItem.status === "completed"
    ? event.turnItem.providerThreadId
    : null;

export class BroadcastNote extends Context.Service<
  BroadcastNote,
  { readonly wrap: (runtime: ProviderAdapterSessionRuntime) => ProviderAdapterSessionRuntime }
>()("t3/fork/BroadcastNote") {}

export const layer = Layer.effect(
  BroadcastNote,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const notePath = path.join(config.baseDir, "fork", "broadcast-note.md");
    // Per server state, so a dev server sharing the home cannot overwrite it.
    const deliveredPath = path.join(config.stateDir, "fork", "broadcast-note-delivered.json");

    // Sessions close when idle, so memory alone would forget who still needs a cleared notice.
    const delivered = new Map<string, DeliveredEntry>(
      yield* fs.readFileString(deliveredPath).pipe(
        Effect.flatMap(decodeDelivered),
        Effect.map((entries) =>
          entries.map((entry): [string, DeliveredEntry] => [entry.providerThreadId, entry]),
        ),
        Effect.orElseSucceed((): Array<[string, DeliveredEntry]> => []),
      ),
    );
    const save = Effect.suspend(() => encodeDelivered([...delivered.values()])).pipe(
      Effect.flatMap((contents) =>
        atomicWrite.writeFileStringAtomically({ filePath: deliveredPath, contents }),
      ),
      Effect.provide(services),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to save broadcast note deliveries.", { cause }),
      ),
    );
    // A missing file is no note. Any other failure must not look like the user cleared it.
    const readNote = fs.readFileString(notePath).pipe(
      Effect.map((raw): string | null => normalizeNote(raw)),
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed("")
          : Effect.logWarning("Failed to read the broadcast note.", { error }).pipe(
              Effect.as(null),
            ),
      ),
    );

    const lastNote = (input: ProviderAdapterTurnInput) => {
      const entry = delivered.get(input.providerThread.id);
      if (entry === undefined || input.nativeThreadHasTurns === false) return "";
      const nativeId = input.providerThread.nativeThreadRef?.nativeId ?? null;
      return entry.nativeId === null || nativeId === null || entry.nativeId === nativeId
        ? entry.note
        : "";
    };

    const startTurn = Effect.fn("BroadcastNote.startTurn")(function* (
      runtime: ProviderAdapterSessionRuntime,
      input: ProviderAdapterTurnInput,
    ) {
      // A resume sends no prompt, and a command only runs when it opens one: both wait a turn.
      const command = isSlashCommandMessage({ role: "user", text: input.message.text });
      const note = input.resume || command ? null : yield* readNote;
      if (note === null || note === lastNote(input)) return yield* runtime.startTurn(input);
      yield* runtime.startTurn(withNote(input, note));
      const providerThreadId = input.providerThread.id;
      delivered.delete(providerThreadId);
      if (note !== "") {
        delivered.set(providerThreadId, {
          providerThreadId,
          nativeId: input.providerThread.nativeThreadRef?.nativeId ?? null,
          note,
        });
      }
      for (const oldest of delivered.keys()) {
        if (delivered.size <= MAX_REMEMBERED_THREADS) break;
        delivered.delete(oldest);
      }
      yield* save;
    });

    const forget = (providerThreadId: string) =>
      Effect.suspend(() => (delivered.delete(providerThreadId) ? save : Effect.void));

    return BroadcastNote.of({
      wrap: (runtime) => ({
        ...runtime,
        startTurn: (input) => startTurn(runtime, input),
        rollbackThread: (input) =>
          runtime.rollbackThread(input).pipe(Effect.tap(() => forget(input.providerThread.id))),
        ...(runtime.applyPreparedCompaction === undefined
          ? {}
          : {
              applyPreparedCompaction: (input) =>
                runtime.applyPreparedCompaction!(input).pipe(
                  Effect.tap((applied) =>
                    applied === null ? Effect.void : forget(input.providerThread.id),
                  ),
                ),
            }),
        // Every text delta passes here, so other events must stay free. The next delivery saves.
        events: Stream.map(runtime.events, (event) => {
          const compacted = compactedThread(event);
          if (compacted !== null) delivered.delete(compacted);
          return event;
        }),
      }),
    });
  }),
);

/** The provider registry with the note added to every session it opens. */
export const layerAdapterRegistry = Layer.effect(
  ProviderAdapterRegistry.ProviderAdapterRegistryV2,
  Effect.gen(function* () {
    const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const broadcast = yield* BroadcastNote;
    return ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
      ...registry,
      get: Effect.fn("BroadcastNote.ProviderAdapterRegistryV2.get")(function* (instanceId) {
        const adapter = yield* registry.get(instanceId);
        return {
          ...adapter,
          openSession: (input) => adapter.openSession(input).pipe(Effect.map(broadcast.wrap)),
        } satisfies ProviderAdapter["Service"];
      }),
    });
  }),
).pipe(
  Layer.provide(Layer.mergeAll(ProviderAdapterRegistry.layerFromProviderInstanceRegistry, layer)),
);
