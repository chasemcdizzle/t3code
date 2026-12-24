import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  applyResolution,
  conflictIdentity,
  MAX_CONFLICT_LINES,
  MAX_FILES,
  recordOutcome,
  refusal,
  resolveConflicts,
  type ConflictFile,
  type Resolution,
} from "./resolve-conflicts.ts";

const conflicted = (upstream: string, fork: string, label = "v1") =>
  [
    "before",
    `<<<<<<< ${label}`,
    upstream,
    "||||||| parent of abc (fork)",
    "old",
    "=======",
    fork,
    ">>>>>>> abc (fork)",
    "after",
  ].join("\n");
const file = (path: string, text = conflicted("new", "old // fork: hook")): ConflictFile => ({
  path,
  status: "UU",
  text,
});
const answer = (replacement: string, path = "src/a.ts"): Resolution => ({
  confident: true,
  explanation: "kept both",
  hunks: [{ file: path, hunk: 1, replacement }],
});

it("refuses conflicts that are too large, not text, or touch signing and updates", () => {
  expect(refusal([file("src/a.ts")])).toBeNull();
  expect(refusal(Array.from({ length: MAX_FILES + 1 }, (_, n) => file(`src/${n}.ts`)))).toContain(
    "files conflict",
  );
  expect(
    refusal([file("src/a.ts", conflicted("line\n".repeat(MAX_CONFLICT_LINES + 1), "x"))]),
  ).toContain("conflicting lines");
  expect(refusal([{ ...file("src/a.ts"), status: "UD" }])).toContain("deleted");
  expect(refusal([file("src/a.ts", "no markers")])).toContain("no text conflict");
  for (const path of [
    "scripts/build-desktop-artifact.ts",
    "packages/shared/src/cliRelease.ts",
    "pnpm-lock.yaml",
    ".github/workflows/ci.yml",
    "apps/desktop/src/electron/safeStorageSecret.ts",
  ]) {
    expect(refusal([file(path)]), path).toContain("signing");
  }
});

it("recognizes the same conflict on another tag, and a different one", () => {
  const first = conflictIdentity([file("src/a.ts")]);
  const later = conflicted("new", "old // fork: hook", "v2");
  expect(conflictIdentity([file("src/a.ts", `moved\n${later}`)])).toBe(first);
  expect(conflictIdentity([file("src/a.ts", conflicted("newer", "old // fork: hook"))])).not.toBe(
    first,
  );
});

it("uses an answer only when it covers every conflict without markers", () => {
  expect(applyResolution(file("src/a.ts"), answer("new // fork: hook\n"))).toEqual({
    text: "before\nnew // fork: hook\nafter",
  });
  expect(applyResolution(file("src/a.ts"), answer(""))).toEqual({ text: "before\nafter" });
  expect(applyResolution(file("src/a.ts"), answer("x", "src/b.ts"))).toHaveProperty("problem");
  expect(applyResolution(file("src/a.ts"), answer("<<<<<<< v1\nx"))).toHaveProperty("problem");
});

const run = Effect.fn("run")(function* (cwd: string, command: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("/bin/sh", ["-c", command], { cwd, stdout: "ignore", stderr: "ignore" }),
  );
  return yield* child.exitCode;
}, Effect.scoped);

/** A repository stopped in the middle of rebasing a fork commit onto a tag that changed the same line. */
const conflictedRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-conflict-" });
  yield* run(
    root,
    `mkdir repo && cd repo && git init -q -b main . && git config user.email t@t && git config user.name t
     git config commit.gpgsign false && git config merge.conflictStyle diff3 && git config rerere.enabled false
     printf 'one\\ntwo\\nthree\\n' > a.ts && git add . && git commit -qm base
     git checkout -qb fork && printf 'one\\ntwo // fork: hook\\nthree\\n' > a.ts && git commit -qam 'fork hook'
     git checkout -q main && printf 'one\\ntwo changed\\nthree\\n' > a.ts && git commit -qam upstream
     git checkout -q fork; git rebase main`,
  );
  return { repo: `${root}/repo`, attempts: `${root}/state/attempts.json` };
});

it.layer(NodeServices.layer)("resolveConflicts", (it) => {
  it.effect("resolves a real conflict so the rebase can continue", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { repo, attempts } = yield* conflictedRepository;
      const prompts: Array<string> = [];
      yield* resolveConflicts({
        repo,
        attempts,
        onto: "v1",
        forkSha: "abc",
        ask: (prompt) => {
          prompts.push(prompt);
          return Effect.succeed(answer("two changed // fork: hook", "a.ts"));
        },
      });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("fork hook");
      expect(yield* run(repo, "GIT_EDITOR=true git rebase --continue")).toBe(0);
      expect(yield* fs.readFileString(`${repo}/a.ts`)).toBe(
        "one\ntwo changed // fork: hook\nthree\n",
      );
      yield* recordOutcome(attempts, {
        onto: "v1",
        forkSha: "abc",
        status: "resolved",
        reason: "ok",
      });
      expect(yield* fs.readFileString(attempts)).toContain('"status":"resolved"');
    }).pipe(Effect.scoped),
  );

  it.effect("never asks twice about one conflict, on the same tag or a later one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { repo, attempts } = yield* conflictedRepository;
      let asked = 0;
      const attempt = (onto: string) =>
        resolveConflicts({
          repo,
          attempts,
          onto,
          forkSha: "abc",
          ask: () => {
            asked += 1;
            return Effect.succeed({ ...answer("x", "a.ts"), confident: false });
          },
        }).pipe(Effect.flip);
      expect((yield* attempt("v1")).message).toContain("not confident");
      expect((yield* attempt("v1")).message).toContain("already tried on v1 (escalated");
      expect((yield* attempt("v2")).message).toContain("already tried on v1");
      expect(asked).toBe(1);
      expect(yield* fs.readFileString(`${repo}/a.ts`)).toContain("<<<<<<<");
    }).pipe(Effect.scoped),
  );
});
