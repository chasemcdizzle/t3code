# Working on the personal fork

The `fork` branch is upstream's newest Nightly tag plus a few commits. A script rebases it onto each new Nightly, tests it, signs it and publishes it to the update box. Upstream merges hundreds of changes a week, so the fork survives by touching almost none of upstream's lines.

## Rules

`scripts/fork/check-fork-footprint.ts` enforces these before every push from the main checkout and before every release.

1. **New files first.** Put code in `apps/*/src/fork/`, `packages/*/src/fork*`, `scripts/fork/` or `docs/fork/`. Upstream never writes there, so it cannot conflict.
2. **One thin hook.** Connect to upstream with one to three lines marked `// fork: <why>`, at the place every provider, platform or version passes through. Record the file and reason in [`hooks.json`](hooks.json).
3. **Avoid busy files.** The check warns when upstream changed a file 10 times in 14 days and fails at 25. Look for a quieter place that sees the same data.
4. **Never edit** `AGENTS.md`, `CLAUDE.md`, `README.md`, lockfiles, generated fixtures, provider adapters or `packages/contracts`. A fork-only wire field also breaks servers and phones on upstream builds.
5. **Limits:** 6 added lines per upstream file and 40 in total. Move logic into a fork file before you raise a limit.

If a feature needs more than a hook, propose the extension point upstream.

## Commands

| Command                                     | Does                                                               |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `node scripts/fork/check-fork-footprint.ts` | Checks the rules                                                   |
| `t3-fork-release status`, `doctor`          | Shows the installed and published versions, and what is wrong      |
| `t3-fork-release rehearse [ref]`            | Builds, signs and verifies a ref without publishing                |
| `t3-fork-release force`                     | Retries work that failed or waits for you                          |
| `t3-fork-release pull <version>`            | Takes a bad release out of the update box                          |
| `t3-fork-cutover.sh check`                  | Rehearses the one-time move of this Mac's service. Changes nothing |

`~/.local/bin` holds installed copies of the commands. After a change to `scripts/fork/bin`, run `scripts/fork/bin/install.sh`. It also adds the footprint check to `git push` in that checkout.

## How a Nightly becomes an update

1. launchd runs `t3-fork-release sync` every 15 minutes and after each push of `fork`.
2. It rebases in a throwaway worktree. `git rerere` replays conflicts that were solved before, and `--empty=drop` retires commits upstream has merged.
3. A new conflict gets one automatic attempt, described below.
4. The result must pass the footprint check, `vp run check:changed` and the fork's tests. Only then is `fork` pushed.
5. It builds, checks signatures and the built-in update address, uploads a draft, compares checksums, publishes, and downloads the checksum file the way an update does. A release that fails there is pulled.

A failing build is tried twice, then waits for a new commit, a new Nightly or `force`.

### Conflicts

`scripts/fork/resolve-conflicts.ts` allows one model call per rebase, with no tools, no file access and a four-minute limit. It refuses more than 5 files or 200 lines, deleted or binary files, and anything about signing, updates, credentials or dependencies.

Each attempt is written to `~/.t3/fork-release/conflict-attempts.json` before the model is asked. The same rebase, or the same conflict on a later Nightly, is never attempted again. When it gives up you get one notification, one report, one `conflict/rebase` branch, and one GitHub issue if the repository has issues turned on. The published fork stays as it was.

## Versions and other machines

A fork version is the upstream build number plus three digits: `6720002` is the second fork build of `6720`. Dropping the digits gives a real upstream release.

- A server on a fork build is offered fork builds.
- A server on an upstream build, such as an unenrolled Mac mini, is offered the matching upstream build. It cannot download fork builds, because its update address is upstream's.
- SSH hosts always run the upstream build. The fork publishes for Apple silicon Macs only.

To move another Apple silicon Mac onto the fork, wait until its agents are idle. Copy `~/Library/Application Support/T3ServiceLauncher` to the same place on that Mac, then run this in Terminal there:

```bash
v=<newest fork version>
curl -fsSL "https://github.com/chasemcdizzle/t3code/releases/download/v$v/t3-$v-darwin-arm64.tar.gz" | tar -xz -C /tmp
"/tmp/t3-$v-darwin-arm64/t3" update "$v" --yes
T3CODE_INSTALL_BIN_DIR="$(dirname "$(command -v t3)")" ~/.t3/runtime/versions/"$v"/t3 install
```

Give its launcher app the permissions once, in System Settings. After that it updates from the fork like this Mac.

## Broadcast note

Write a note to `~/.t3/fork/broadcast-note.md`. Every agent on this machine receives it silently with its next turn, once per change. It does not start turns or appear as your message. Delete the file to clear it: agents that saw the note are told once that it no longer applies. Notes are cut at 3,600 bytes. A message sent into a turn that is already running does not carry the note.

## macOS permissions

launchd runs `T3ServiceLauncher.app`, which starts the current `t3` version. macOS gives privacy permissions to that app, so an update never changes who holds them. The reasons are in [ADR 0005](adr/0005-service-launcher-app.md).

- Rebuild it only when `scripts/fork/service-launcher` changes. Keep its bundle id and signing team. `build.sh` refuses a build that would lose permissions.
- To test permissions, take a snapshot before and after a change:

```bash
app="$HOME/Library/Application Support/T3ServiceLauncher/T3ServiceLauncher.app"
scripts/fork/bin/run-as-launcher "$app" "$(command -v node)" scripts/fork/tcc-check.ts snapshot --out before.json
node scripts/fork/tcc-check.ts compare before.json after.json
```

Add `--lan <address>:<port>` to include Local Network. macOS may ask once.
