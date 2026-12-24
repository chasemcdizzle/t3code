import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const repoRoot = `${import.meta.dirname}/../../..`;
const releaseScript = `${import.meta.dirname}/t3-fork-release`;

// Stand-ins for everything that would reach the network, notify or build. The build step always
// fails, so each run ends right after the part under test: what gets pushed, and what is retried.
const TOOLS: Record<string, string> = {
  gh: `echo "gh $*" >>"$HOME/calls"
case "$*" in
  *SHA256SUMS*) echo true ;;
  *hasIssuesEnabled*) echo false ;;
esac`,
  osascript: `echo "notify $*" >>"$HOME/calls"`,
  claude: `echo "claude" >>"$HOME/calls"; cat >/dev/null; cat "$HOME/answer.json"`,
  vp: `echo "vp $*" >>"$HOME/calls"
case "$*" in
  "env exec"*) command -v node ;;
  "run check:changed"*) test ! -e "$HOME/gate-fails" ;;
  "run build:desktop") exit 9 ;;
esac`,
  node: `case "$1" in
  -p) echo 1.2.3 ;;
  scripts/fork/resolve-conflicts.ts) shift; exec "$REAL_NODE" "$REAL_REPO/scripts/fork/resolve-conflicts.ts" "$@" ;;
esac`,
};

const shell = Effect.fn("shell")(function* (home: string, script: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("/bin/bash", ["-c", script], {
      cwd: home,
      stderr: "ignore",
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        REAL_NODE: process.execPath,
        REAL_REPO: repoRoot,
        T3_FORK_TOOLS_DIR: `${home}/tools`,
        T3_MAIN_REPO_DIR: `${home}/main`,
        T3_BUILDER_DIR: `${home}/builder`,
        T3_FORK_STATE_DIR: `${home}/state`,
        T3_FORK_LOG_FILE: `${home}/log`,
      },
    }),
  );
  const [stdout] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  return stdout.trim();
}, Effect.scoped);

/** An upstream with two Nightlies and a fork of the first, whose commit edits `a.ts` line two. */
const setUp = Effect.fn("setUp")(function* (upstreamEdit: string) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-release-" });
  yield* fs.makeDirectory(`${home}/tools`);
  for (const [name, body] of Object.entries(TOOLS)) {
    yield* fs.writeFileString(`${home}/tools/${name}`, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  yield* fs.writeFileString(
    `${home}/answer.json`,
    `{"structured_output":{"confident":true,"explanation":"kept both","hunks":[{"file":"a.ts","hunk":1,"replacement":"TWO // fork: hook"}]}}`,
  );
  yield* shell(
    home,
    `git config --global user.email t@t; git config --global user.name t; git config --global init.defaultBranch main
     git config --global advice.detachedHead false
     git init -q --bare origin.git; git init -q --bare upstream.git
     git init -q main && cd main && git remote add origin ../origin.git && git remote add upstream ../upstream.git
     printf 'one\\ntwo\\nthree\\n' >a.ts; echo '{"engines":{"node":"1.2.3"}}' >package.json
     for dir in scripts apps/server apps/web packages/shared; do mkdir -p $dir && touch $dir/keep; done
     git add . && git commit -qm base && git tag v0.1.0-nightly.20260101.10
     ${upstreamEdit}
     git commit -qam upstream && git tag v0.1.0-nightly.20260102.20 && git push -q upstream main --tags
     git switch -qc fork v0.1.0-nightly.20260101.10
     mkdir -p scripts/fork && touch scripts/fork/resolve-conflicts.ts && git add . && git commit -qm 'fork tools'
     printf 'one\\ntwo // fork: hook\\nthree\\n' >a.ts && git commit -qam 'fork hook'
     git push -q origin fork && git push -q origin HEAD:refs/heads/conflict/rebase-old
     git fetch -q origin`,
  );
  const sync = shell(home, `bash "${releaseScript}" sync`);
  const calls = (pattern: string) =>
    shell(home, `grep -c -- '${pattern}' calls || true`).pipe(Effect.map(Number));
  const onOrigin = (script: string) => shell(home, `git -C origin.git ${script}`);
  return { home, sync, calls, onOrigin };
});

const CLEAN = "echo more >b.ts; git add b.ts";
const CONFLICT = "printf 'one\\nTWO\\nthree\\n' >a.ts";
const hooked = "show fork:a.ts";

it.layer(NodeServices.layer)("t3-fork-release sync", (it) => {
  it.effect("moves the fork and a clean main checkout to a newer Nightly", () =>
    Effect.gen(function* () {
      const { home, sync, calls, onOrigin } = yield* setUp(CLEAN);
      yield* sync;
      expect(yield* onOrigin("log --format=%s fork -3")).toBe("fork hook\nfork tools\nupstream");
      expect(yield* shell(home, "git -C main rev-parse fork")).toBe(
        yield* onOrigin("rev-parse fork"),
      );
      expect(yield* calls("gh release create")).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("gives up on a build that failed twice", () =>
    Effect.gen(function* () {
      const { home, sync, calls } = yield* setUp(CLEAN);
      yield* shell(
        home,
        "git -C upstream.git tag -d v0.1.0-nightly.20260102.20; git -C main tag -d v0.1.0-nightly.20260102.20",
      );
      yield* sync;
      yield* sync;
      yield* sync;
      expect(yield* calls("run build:desktop")).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("never moves a main checkout that has commits of its own", () =>
    Effect.gen(function* () {
      const { home, sync } = yield* setUp(CLEAN);
      yield* shell(home, "cd main && echo mine >mine.ts && git add . && git commit -qm unpushed");
      yield* sync;
      expect(yield* shell(home, "git -C main log --format=%s -1")).toBe("unpushed");
    }).pipe(Effect.scoped),
  );

  it.effect("resolves a small conflict with one call and pushes only after the checks pass", () =>
    Effect.gen(function* () {
      const { home, sync, calls, onOrigin } = yield* setUp(CONFLICT);
      yield* sync;
      expect(yield* calls("^claude")).toBe(1);
      expect(yield* onOrigin(hooked)).toBe("one\nTWO // fork: hook\nthree");
      expect(yield* shell(home, "cat state/conflict-attempts.json")).toContain(
        '"status":"resolved"',
      );
    }).pipe(Effect.scoped),
  );

  it.effect("hands a rejected resolution over once and leaves the fork alone", () =>
    Effect.gen(function* () {
      const { home, sync, calls, onOrigin } = yield* setUp(CONFLICT);
      yield* shell(home, "touch gate-fails");
      const before = yield* onOrigin("rev-parse fork");
      yield* sync;
      yield* sync;
      expect(yield* onOrigin("rev-parse fork")).toBe(before);
      expect(yield* calls("^claude")).toBe(1);
      expect(yield* calls("^notify.*needs you")).toBe(1);
      expect(yield* onOrigin("for-each-ref --format='%(refname:short)' refs/heads")).toBe(
        "conflict/rebase\nfork",
      );
      expect(yield* shell(home, "cat state/conflict-report.md")).toContain("failed its checks");
      // The rejected resolution must not come back through rerere.
      expect(yield* shell(home, "find main/.git/rr-cache -name 'postimage*'")).toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect("retries a handed-over rebase when forced, and cleans up after it", () =>
    Effect.gen(function* () {
      const { home, sync, onOrigin } = yield* setUp(CONFLICT);
      yield* shell(home, "touch gate-fails");
      yield* sync;
      yield* shell(home, `rm gate-fails; bash "${releaseScript}" force`);
      expect(yield* onOrigin(hooked)).toBe("one\nTWO // fork: hook\nthree");
      expect(yield* onOrigin("for-each-ref --format='%(refname:short)' refs/heads")).toBe("fork");
    }).pipe(Effect.scoped),
  );
});
