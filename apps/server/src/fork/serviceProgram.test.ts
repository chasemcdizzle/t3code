import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { forkServiceProgram } from "./serviceProgram.ts";

it.effect("launchd runs the signed app only on a Mac that has it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-service-" });
    const program = path.join(
      home,
      "Library/Application Support/T3ServiceLauncher/T3ServiceLauncher.app/Contents/MacOS/T3ServiceLauncher",
    );
    assert.isUndefined(yield* forkServiceProgram("darwin", home));
    yield* fs.makeDirectory(path.dirname(program), { recursive: true });
    yield* fs.writeFileString(program, "");
    assert.equal(yield* forkServiceProgram("darwin", home), program);
    assert.isUndefined(yield* forkServiceProgram("linux", home));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
