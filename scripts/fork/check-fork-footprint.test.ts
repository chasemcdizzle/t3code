import { expect, it } from "vite-plus/test";

import {
  checkFootprint,
  CHURN_LIMIT,
  CHURN_WARN,
  type FootprintFile,
  hunksByFile,
  newestUpstreamTag,
} from "./check-fork-footprint.ts";

const hook = (path: string, overrides: Partial<FootprintFile> = {}): FootprintFile => ({
  path,
  status: "modified",
  hunks: [["import x; // fork: note"], ["use(x); // fork: note"]],
  churn: 0,
  ...overrides,
});
const quiet = "apps/server/src/quiet.ts";
const errorsOf = (file: FootprintFile, hooks: Record<string, string> = { [file.path]: "why" }) =>
  checkFootprint([file], hooks).errors.join("\n");

it("accepts fork files of any size and a small, marked, registered hook", () => {
  const report = checkFootprint(
    [
      hook("apps/server/src/fork/BroadcastNote.ts", {
        status: "added",
        hunks: [Array.from({ length: 500 }, () => "x")],
      }),
      hook("packages/shared/src/forkRelease.ts", { status: "added" }),
      hook(quiet),
      hook("packages/shared/package.json", { hunks: [['"./forkRelease": "x",']] }),
    ],
    { [quiet]: "why", "packages/shared/package.json": "why" },
  );
  expect(report).toEqual({ errors: [], warnings: [], upstreamFiles: 2, upstreamLines: 3 });
});

it("rejects each way a change makes the next rebase conflict", () => {
  expect(errorsOf(hook(quiet), {})).toContain("not registered");
  expect(errorsOf(hook(quiet, { hunks: [["fork: a"], ["unmarked"]] }))).toContain("// fork:");
  expect(errorsOf(hook(quiet, { hunks: [Array(7).fill("// fork: x")] }))).toContain("the limit is");
  expect(errorsOf(hook(quiet, { status: "added" }))).toContain("fork directory");
  expect(errorsOf(hook(quiet, { status: "deleted", hunks: null }))).toContain("cannot delete");
  expect(errorsOf(hook(quiet, { churn: CHURN_LIMIT }))).toContain("quieter file");
  expect(
    checkFootprint([hook(quiet, { churn: CHURN_WARN })], { [quiet]: "why" }).warnings,
  ).toHaveLength(1);
  expect(checkFootprint([], { [quiet]: "why" }).errors).toEqual([
    `${quiet}: registered in hooks.json but no longer edited.`,
  ]);
});

it("rejects generated, instruction, provider and contract files even when registered", () => {
  for (const path of [
    "AGENTS.md",
    "apps/server/src/provider/agentContextBudget.json",
    "apps/server/src/policy/fixtures/current.json",
    "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts",
    "packages/provider-acp/src/server/adapter.ts",
    "packages/contracts/src/settings.ts",
    "pnpm-lock.yaml",
  ]) {
    expect(errorsOf(hook(path))).toContain("never edit this upstream file");
  }
});

it("reads hunks from a diff, including added lines that look like headers", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1 +1,2 @@",
    "-old",
    "+one // fork: x",
    "+++ b/not-a-file",
    "@@ -9,0 +11 @@",
    "+two",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");
  expect([...hunksByFile(diff)]).toEqual([
    ["a.ts", [["one // fork: x", "++ b/not-a-file"], ["two"]]],
  ]);
});

it("picks the newest upstream tag by build, never a fork release", () => {
  expect(
    newestUpstreamTag([
      "v0.1.18-nightly.20261222.6614002",
      "v0.1.18-nightly.20261224.6720",
      "v0.1.17-nightly.20261212.6133",
      "v0.1.17",
      "",
    ]),
  ).toBe("v0.1.18-nightly.20261224.6720");
});
