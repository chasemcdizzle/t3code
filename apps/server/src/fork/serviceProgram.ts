import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/**
 * Fork only. The signed app launchd runs in place of `t3`, when this Mac has it, so the macOS
 * privacy grants sit on a program no update replaces. Why: docs/fork/adr/0005-service-launcher-app.md
 */
export const forkServiceProgram = Effect.fn("fork.service_program")(function* (
  platform: NodeJS.Platform,
  homeDir: string,
) {
  if (platform !== "darwin") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const program = (yield* Path.Path).join(
    homeDir,
    "Library/Application Support/T3ServiceLauncher/T3ServiceLauncher.app/Contents/MacOS/T3ServiceLauncher",
  );
  const installed = yield* fs.exists(program).pipe(Effect.orElseSucceed(() => false));
  return installed ? program : undefined;
});
