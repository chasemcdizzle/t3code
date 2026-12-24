import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { RELEASE_REPOSITORY_LINES, stampReleaseRepository } from "./stamp-release-repository.ts";

it.layer(NodeServices.layer)("stamping the release repository", (it) => {
  it.effect("finds every line in today's sources, and refuses a tree without them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stamp-" });
      for (const [file] of RELEASE_REPOSITORY_LINES) {
        yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
        yield* fs.copyFile(path.join(import.meta.dirname, "../..", file), path.join(root, file));
      }
      yield* stampReleaseRepository(root, "someone/fork");
      for (const [file] of RELEASE_REPOSITORY_LINES) {
        assert.include(yield* fs.readFileString(path.join(root, file)), "someone/fork");
      }
      const again = yield* Effect.flip(stampReleaseRepository(root, "someone/fork"));
      assert.include(again.message, "no longer has exactly one line");
    }).pipe(Effect.scoped),
  );
});
