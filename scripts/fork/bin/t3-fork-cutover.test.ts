import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const script = `${import.meta.dirname}/t3-fork-cutover.sh`;
const launcherPath = "Library/Application Support/T3ServiceLauncher/T3ServiceLauncher.app";

// Stand-ins for every command that could reach the real app, service, network or privacy database.
// `loaded` is the service job. `t3 update` writes what the real one does, or stops halfway.
const TOOLS: Record<string, string> = {
  launchctl: `echo "launchctl $*" >>"$HOME/calls"
case "$1 $2" in
  bootout*service.watch*|bootout*service-watch*) exit 0 ;;
  bootout*) rm -f "$HOME/loaded" ;;
  bootstrap*service-watch*) exit 0 ;;
  bootstrap*) touch "$HOME/loaded"; jq '{origin: "http://x", serverVersion: .activeVersion}' "$HOME/.t3/runtime/service-state.json" >"$HOME/.t3/userdata/server-runtime.json" ;;
  *service-watch*) exit 113 ;;
  print*) [[ -f "$HOME/loaded" ]] && echo "	pid = 77" ;;
esac`,
  ps: `case "$*" in
  "-o comm= -p 77") echo "$HOME/${launcherPath}/Contents/MacOS/T3ServiceLauncher" ;;
  *ppid*) echo 1 ;;
  *) echo "\${T3_TEST_TERMINAL:-/bin/bash}" ;;
esac`,
  pgrep: "exit 1",
  sleep: "exit 0",
  osascript: "exit 0",
  open: `echo "open $*" >>"$HOME/calls"`,
  curl: "exit 0",
  node: `echo "node $*" >>"$HOME/calls"`,
  shasum: "exit 0",
  gh: `mkdir -p x/t3-9 && cp "$HOME/new-t3" x/t3-9/t3 && tar -czf t3-9-darwin-arm64.tar.gz -C x t3-9 && touch SHA256SUMS`,
};

const NEW_T3 = `#!/bin/bash
case "$1" in
  --version) echo 9 ;;
  update)
    echo migrated >"$HOME/.t3/userdata/statev2.sqlite"
    echo '{"activeVersion":"9"}' >"$HOME/.t3/runtime/service-state.json"
    echo new-plist >"$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist"
    [[ -e "$HOME/update-fails" ]] && exit 1
    mkdir -p "$HOME/.t3/runtime/versions/9" && cp "$0" "$HOME/.t3/runtime/versions/9/t3"
    launchctl bootstrap gui x ;;
  install) cp "$0" "$T3CODE_INSTALL_BIN_DIR/t3" ;;
esac
`;

const shell = Effect.fn("shell")(function* (
  home: string,
  command: string,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("/bin/bash", ["-c", command], {
      cwd: home,
      stderr: "ignore",
      env: {
        HOME: home,
        PATH: `${home}/tools:/usr/bin:/bin:/usr/sbin:/sbin`,
        T3_FORK_TOOLS_DIR: `${home}/tools`,
        T3_BUILDER_DIR: `${home}/builder`,
        T3_CLI: `${home}/t3`,
        ...env,
      },
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  return { stdout: stdout.trim(), exitCode: Number(exitCode) };
}, Effect.scoped);

const setUp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-cutover-" });
  yield* fs.makeDirectory(`${home}/tools`);
  const executable = (path: string, body: string) =>
    fs.writeFileString(`${home}/${path}`, body, { mode: 0o755 });
  for (const [name, body] of Object.entries(TOOLS)) {
    yield* executable(`tools/${name}`, `#!/bin/bash\n${body}\n`);
  }
  yield* executable("new-t3", NEW_T3);
  yield* executable("t3", "#!/bin/bash\necho 5\n");
  yield* shell(
    home,
    `mkdir -p builder/scripts/fork/bin builder/scripts/fork/service-launcher Library/LaunchAgents
     mkdir -p .t3/userdata .t3/runtime/versions/5 "${launcherPath}/Contents/MacOS"
     touch "${launcherPath}/Contents/Info.plist"
     printf '#!/bin/bash\\necho old-launcher\\n' >"${launcherPath}/Contents/MacOS/T3ServiceLauncher"
     printf '#!/bin/bash\\nexit 0\\n' >builder/scripts/fork/bin/run-as-launcher
     printf '#!/bin/bash\\nmkdir -p "$1/T3ServiceLauncher.app/Contents/MacOS" && printf "#!/bin/bash\\\\necho new-launcher\\\\n" >"$1/T3ServiceLauncher.app/Contents/MacOS/T3ServiceLauncher" && chmod +x "$1/T3ServiceLauncher.app/Contents/MacOS/T3ServiceLauncher"\\n' >builder/scripts/fork/service-launcher/build.sh
     chmod -R +x builder Library
     echo original >.t3/userdata/statev2.sqlite; echo wal >.t3/userdata/statev2.sqlite-wal
     echo '{"activeVersion":"5"}' >.t3/runtime/service-state.json
     echo old-plist >Library/LaunchAgents/com.t3tools.t3code.service.plist
     echo watchdog >Library/LaunchAgents/com.chase.t3-service-watch.plist
     touch loaded .t3/runtime/versions/5/t3`,
  );
  const state = shell(
    home,
    `cat .t3/userdata/statev2.sqlite .t3/userdata/statev2.sqlite-wal Library/LaunchAgents/*.plist
     jq -r .activeVersion .t3/runtime/service-state.json; ./t3 --version
     "${launcherPath}/Contents/MacOS/T3ServiceLauncher"; test -f loaded && echo loaded`,
  ).pipe(Effect.map(({ stdout }) => stdout.split("\n")));
  const cutover = (answer: string, env?: Record<string, string>) =>
    shell(home, `echo ${answer} | bash "${script}" run 9`, env);
  return { home, state, cutover };
});

const BEFORE = ["original", "wal", "watchdog", "old-plist", "5", "5", "old-launcher", "loaded"];

it.layer(NodeServices.layer)("t3-fork-cutover run", (it) => {
  it.effect("changes nothing inside T3 or without confirmation", () =>
    Effect.gen(function* () {
      const { state, cutover } = yield* setUp;
      expect((yield* cutover("switch", { T3_TEST_TERMINAL: "/x/versions/5/t3" })).exitCode).toBe(1);
      expect((yield* cutover("no")).exitCode).toBe(1);
      expect(yield* state).toEqual(BEFORE);
    }).pipe(Effect.scoped),
  );

  it.effect("switches the service, launcher and command, and retires the watchdog", () =>
    Effect.gen(function* () {
      const { home, state, cutover } = yield* setUp;
      expect((yield* cutover("switch")).exitCode).toBe(0);
      expect(yield* state).toEqual([
        "migrated",
        "wal",
        "new-plist",
        "9",
        "9",
        "new-launcher",
        "loaded",
      ]);
      const compared = yield* shell(home, "grep -c 'tcc-check.ts compare' calls");
      expect(compared.stdout).toBe("3");
    }).pipe(Effect.scoped),
  );

  it.effect("puts everything back when the update stops halfway", () =>
    Effect.gen(function* () {
      const { home, state, cutover } = yield* setUp;
      yield* shell(home, "touch update-fails");
      expect((yield* cutover("switch")).exitCode).toBe(1);
      expect(yield* state).toEqual(BEFORE);
    }).pipe(Effect.scoped),
  );
});
