#!/usr/bin/env node

// Points a release build at the fork's releases, the way update-release-package-versions.ts gives
// it its version: in the build checkout only. Editing the source instead would conflict with
// upstream, and a build-time define that goes missing ships a build that updates to upstream.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

/** One line per place upstream names its own releases as where updates come from. */
export const RELEASE_REPOSITORY_LINES = [
  ["packages/shared/src/cliRelease.ts", 'const CLI_RELEASE_REPOSITORY = "pingdotgg/t3code";'],
  [
    "apps/desktop/src/app/DesktopStartupRecovery.ts",
    'const RELEASES_URL = "https://github.com/pingdotgg/t3code/releases";',
  ],
] as const;

class ReleaseRepositoryStampError extends Schema.TaggedError<ReleaseRepositoryStampError>()(
  "ReleaseRepositoryStampError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export const stampReleaseRepository = Effect.fn("stampReleaseRepository")(function* (
  root: string,
  repository: string,
) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    return yield* new ReleaseRepositoryStampError({
      reason: `'${repository}' is not an owner/name repository.`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [file, line] of RELEASE_REPOSITORY_LINES) {
    const contents = yield* fs.readFileString(path.join(root, file));
    if (contents.split(line).length !== 2) {
      return yield* new ReleaseRepositoryStampError({
        reason: `${file} no longer has exactly one line \`${line}\`. Upstream moved it: update RELEASE_REPOSITORY_LINES.`,
      });
    }
    yield* fs.writeFileString(
      path.join(root, file),
      contents.replace(line, () => line.replace("pingdotgg/t3code", repository)),
    );
  }
});

if (import.meta.main) {
  Command.make(
    "stamp-release-repository",
    { repository: Argument.String("owner/name") },
    ({ repository }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* stampReleaseRepository(path.resolve(import.meta.dirname, "../.."), repository);
      }),
  ).pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
