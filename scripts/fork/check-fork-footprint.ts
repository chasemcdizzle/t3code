#!/usr/bin/env node

// Keeps the fork cheap to rebase. Upstream merges hundreds of changes a week, so every upstream
// line the fork edits is a future conflict. Rules and reasons: docs/fork/FORK_ENGINEERING.md

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { upstreamBaseOf } from "@t3tools/shared/cliRelease";

export const CHURN_DAYS = 14;
export const CHURN_WARN = 10;
export const CHURN_LIMIT = 25;
/** Upstream lines a file or the whole fork may add. Move logic into a fork file before raising one. */
export const FILE_LINE_LIMIT = 6;
export const TOTAL_LINE_LIMIT = 40;

/** Upstream never writes here, so nothing here can conflict. */
const FORK_OWNED = [
  /^(apps|packages)\/[^/]+\/src\/fork(\/|[A-Z][^/]*$)/,
  /^scripts\/fork\//,
  /^docs\/fork\//,
];

/** Generated, instruction and per-provider files. No registered reason makes these worth editing. */
const FORBIDDEN: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|\/)(AGENTS|CLAUDE|README|SECURITY)\.md$/, "put fork notes in docs/fork/"],
  [/(^|\/)(agentContextBudget|policy\/fixtures\/[^/]+)\.json$/, "generated from upstream's code"],
  [
    /^(pnpm-lock\.yaml|pnpm-workspace\.yaml)$/,
    "a fork dependency conflicts on every upstream bump",
  ],
  [/(^|\/)Adapters\/|^packages\/provider-/, "hook the provider registry, which covers every agent"],
  [/^packages\/contracts\//, "a fork-only wire field breaks servers and phones on upstream"],
];

export interface FootprintFile {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted";
  /** Added lines, one list per hunk; null for a binary file. */
  readonly hunks: ReadonlyArray<ReadonlyArray<string>> | null;
  /** Upstream commits to it in the last `CHURN_DAYS` before the base. */
  readonly churn: number;
}

export interface FootprintReport {
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly upstreamFiles: number;
  readonly upstreamLines: number;
}

/** `hooks` maps each upstream file the fork may edit to why nothing less invasive works. */
export function checkFootprint(
  files: ReadonlyArray<FootprintFile>,
  hooks: Readonly<Record<string, string>>,
): FootprintReport {
  const errors: Array<string> = [];
  const warnings: Array<string> = [];
  const upstream = files.filter((file) => !FORK_OWNED.some((owned) => owned.test(file.path)));
  let upstreamLines = 0;
  for (const { path, status, hunks, churn } of upstream) {
    const forbidden = FORBIDDEN.find(([pattern]) => pattern.test(path));
    if (forbidden !== undefined) {
      errors.push(`${path}: never edit this upstream file: ${forbidden[1]}.`);
      continue;
    }
    if (status === "added") {
      errors.push(`${path}: new files belong in a fork directory, such as src/fork/.`);
      continue;
    }
    if (status === "deleted" || hunks === null) {
      errors.push(`${path}: the fork cannot delete or replace an upstream file.`);
      continue;
    }
    if (!(hooks[path]?.trim() ?? "")) {
      errors.push(`${path}: not registered. Give its reason in docs/fork/hooks.json.`);
    }
    const lines = hunks.reduce((total, hunk) => total + hunk.length, 0);
    upstreamLines += lines;
    if (lines > FILE_LINE_LIMIT) {
      errors.push(`${path}: adds ${lines} lines; the limit is ${FILE_LINE_LIMIT}.`);
    }
    // JSON has no comments, so its registered reason is the only marker.
    if (
      !path.endsWith(".json") &&
      hunks.some((hunk) => !hunk.some((line) => line.includes("fork:")))
    ) {
      errors.push(`${path}: every hook needs a \`// fork: <why>\` comment on its line.`);
    }
    if (churn >= CHURN_LIMIT) {
      errors.push(
        `${path}: upstream changed it ${churn} times in ${CHURN_DAYS} days; hook a quieter file.`,
      );
    } else if (churn >= CHURN_WARN) {
      warnings.push(`${path}: upstream changed it ${churn} times in ${CHURN_DAYS} days.`);
    }
  }
  if (upstreamLines > TOTAL_LINE_LIMIT) {
    errors.push(`The fork adds ${upstreamLines} upstream lines; the limit is ${TOTAL_LINE_LIMIT}.`);
  }
  const edited = new Set(upstream.map((file) => file.path));
  for (const path of Object.keys(hooks)) {
    if (!edited.has(path)) errors.push(`${path}: registered in hooks.json but no longer edited.`);
  }
  return { errors, warnings, upstreamFiles: upstream.length, upstreamLines };
}

/** The added lines of each hunk in `git diff -U0` output, by file. Binary files have no hunks. */
export function hunksByFile(
  diff: string,
): ReadonlyMap<string, ReadonlyArray<ReadonlyArray<string>>> {
  const files = new Map<string, Array<Array<string>>>();
  let hunks: Array<Array<string>> | undefined;
  let hunk: Array<string> | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      hunks = undefined;
      hunk = undefined;
    } else if (hunk === undefined && line.startsWith("+++ b/")) {
      files.set(line.slice("+++ b/".length).replace(/\t$/, ""), (hunks = []));
    } else if (line.startsWith("@@ ")) {
      hunks?.push((hunk = []));
    } else if (line.startsWith("+")) {
      hunk?.push(line.slice(1));
    }
  }
  return files;
}

class ForkFootprintError extends Schema.TaggedError<ForkFootprintError>()("ForkFootprintError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const Hooks = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

const git = Effect.fn("git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make("git", args, { cwd, stderr: "ignore" }));
  const [stdout, exitCode] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  if (exitCode !== 0) {
    return yield* new ForkFootprintError({ reason: `git ${args[0]} failed in ${cwd}.` });
  }
  return stdout;
}, Effect.scoped);

/** The newest upstream Nightly this checkout contains; fork releases carry their own tags. */
export function newestUpstreamTag(tags: ReadonlyArray<string>): string | undefined {
  const build = (tag: string) => Number(tag.slice(tag.lastIndexOf(".") + 1));
  return tags
    .filter((tag) => /^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/.test(tag))
    .filter((tag) => upstreamBaseOf(tag.slice(1)) === null)
    .toSorted((a, b) => build(b) - build(a))[0];
}

const readFootprint = Effect.fn("readFootprint")(function* (root: string, base: string) {
  const status = yield* git(root, ["diff", "--name-status", "--no-renames", "-z", base]);
  const diff = hunksByFile(
    yield* git(root, ["diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", base]),
  );
  const since = Number(yield* git(root, ["log", "-1", "--format=%ct", base]));
  const log = yield* git(root, [
    "log",
    "--format=",
    "--name-only",
    `--since=${since - CHURN_DAYS * 86_400}`,
    base,
  ]);
  const churn = new Map<string, number>();
  for (const path of log.split("\n")) churn.set(path, (churn.get(path) ?? 0) + 1);
  const fields = status.split("\0");
  const files: Array<FootprintFile> = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const path = fields[index + 1]!;
    files.push({
      path,
      status: fields[index] === "A" ? "added" : fields[index] === "D" ? "deleted" : "modified",
      hunks: diff.get(path) ?? null,
      churn: churn.get(path) ?? 0,
    });
  }
  return files;
});

if (import.meta.main) {
  Command.make(
    "check-fork-footprint",
    {
      base: Flag.String("base").pipe(
        Flag.withDescription("Upstream tag the fork sits on. Defaults to the newest one it holds."),
        Flag.withDefault(""),
      ),
    },
    (flags) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = (yield* Path.Path).resolve(import.meta.dirname, "../..");
        const merged = yield* git(root, ["tag", "--merged", "HEAD", "-l", "v*-nightly.*"]);
        const base = flags.base || newestUpstreamTag(merged.split("\n"));
        if (base === undefined) {
          return yield* new ForkFootprintError({
            reason: "No upstream Nightly tag here. Run `git fetch upstream --tags`.",
          });
        }
        const hooks = yield* fs
          .readFileString(`${root}/docs/fork/hooks.json`)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Hooks)));
        const report = checkFootprint(yield* readFootprint(root, base), hooks);
        for (const warning of report.warnings) yield* Console.log(`warning  ${warning}`);
        for (const error of report.errors) yield* Console.error(`error    ${error}`);
        const size = `${report.upstreamLines} lines in ${report.upstreamFiles} upstream files over ${base}`;
        if (report.errors.length > 0) {
          return yield* new ForkFootprintError({
            reason: `Fork footprint too large or misplaced: ${size}. See docs/fork/FORK_ENGINEERING.md.`,
          });
        }
        yield* Console.log(`Fork footprint ok: ${size}.`);
      }),
  ).pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
