#!/usr/bin/env node

// Proves macOS privacy permissions survive an update. Take a snapshot before and after, from a T3
// terminal or agent so the background service is what macOS sees, then compare the two:
//   node scripts/fork/tcc-check.ts snapshot --out before.json [--lan 192.168.1.20:3773]
//   node scripts/fork/tcc-check.ts compare before.json after.json

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const FRAMEWORKS = [
  "Foundation",
  "ApplicationServices",
  "AVFoundation",
  "Speech",
  "EventKit",
  "Contacts",
  "Photos",
];
/** The programs that should hold T3 Code's grants, by the name macOS stores them under. */
const clients = (home: string) => ({
  "com.t3tools.t3code": "/Applications/T3 Code (Nightly).app",
  "com.chase.t3-service-launcher": `${home}/Library/Application Support/T3ServiceLauncher/T3ServiceLauncher.app`,
  [`${home}/.t3/runtime/launcher/t3`]: `${home}/.t3/runtime/launcher/t3`,
});

const Probe = Schema.Struct({
  program: Schema.String,
  identifier: Schema.String,
  permissions: Schema.Record(Schema.String, Schema.String),
});
const Grant = Schema.Struct({
  client: Schema.String,
  permission: Schema.String,
  allowed: Schema.Boolean,
  /** Whether the installed program still satisfies the signature the grant was given to. */
  matchesInstalled: Schema.Boolean,
});
export const Snapshot = Schema.Struct({
  takenAt: Schema.String,
  probe: Probe,
  grants: Schema.Array(Grant),
  /** Whether the installed desktop app may read its saved sign-ins without asking. */
  keychain: Schema.Boolean,
  versions: Schema.Record(Schema.String, Schema.String),
});
export type Snapshot = typeof Snapshot.Type;
const decodeProbe = Schema.decodeEffect(Schema.fromJsonString(Probe));
const decodeSnapshot = Schema.decodeEffect(Schema.fromJsonString(Snapshot));
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Snapshot));

/** What `after` lost since `before`. New grants and first-time questions are not losses. */
export function lostPermissions(before: Snapshot, after: Snapshot): ReadonlyArray<string> {
  const lost: Array<string> = [];
  if (before.probe.identifier !== after.probe.identifier) {
    lost.push(
      `macOS now attributes the service to ${after.probe.identifier}, not ${before.probe.identifier}, so it starts with none of the old grants.`,
    );
  }
  for (const [permission, status] of Object.entries(before.probe.permissions)) {
    const now = after.probe.permissions[permission];
    // An unplugged disk is not a lost permission.
    if (status !== "granted" || now === "granted") continue;
    if (now === undefined && /olume: /.test(permission)) continue;
    // Automation can only be read while the other app runs.
    if (now === "not running") continue;
    lost.push(`${permission}: was granted, now ${now ?? "not reported"}.`);
  }
  for (const grant of before.grants.filter((entry) => entry.allowed && entry.matchesInstalled)) {
    const now = after.grants.find(
      (entry) => entry.client === grant.client && entry.permission === grant.permission,
    );
    if (now?.allowed && now.matchesInstalled) continue;
    const reason =
      now === undefined
        ? "removed"
        : now.allowed
          ? "given to a different signature than the installed one"
          : "switched off";
    lost.push(`${grant.client} ${grant.permission}: grant ${reason}.`);
  }
  if (before.keychain && !after.keychain) {
    lost.push("Keychain: the desktop app must ask before it can read its saved sign-ins.");
  }
  return lost;
}

/**
 * Whether team `teamId` is in the partition list of the desktop app's Keychain item. `dump` is
 * `security dump-keychain -a`, which prints access rules and no secrets.
 */
export function keychainAllows(dump: string, teamId: string): boolean {
  const item = dump
    .split(/^keychain: /m)
    .find((entry) => entry.includes('"svce"<blob>="t3code Safe Storage"'));
  const partitions = /partition_id\n(?:.*\n){1,2}?\s*description: (.*)/.exec(item ?? "")?.[1];
  return partitions?.split(", ").includes(`teamid:${teamId}`) ?? false;
}

class TccCheckError extends Schema.TaggedError<TccCheckError>()("TccCheckError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const run = Effect.fn("run")(function* (command: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(command, args, { stderr: "ignore" }));
  const [stdout, exitCode] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  return { stdout: stdout.trim(), ok: exitCode === 0 };
}, Effect.scoped);

const decodeRows = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        client: Schema.String,
        service: Schema.String,
        auth_value: Schema.Int,
        csreq: Schema.String,
      }),
    ),
  ),
);

const readGrants = Effect.fn("readGrants")(function* (home: string, scratch: string) {
  const fs = yield* FileSystem.FileSystem;
  const installed: Record<string, string> = clients(home);
  const names = Object.keys(installed)
    .map((name) => `'${name.replaceAll("'", "''")}'`)
    .join(", ");
  const grants: Array<typeof Grant.Type> = [];
  for (const library of ["/Library", `${home}/Library`]) {
    const { stdout, ok } = yield* run("/usr/bin/sqlite3", [
      "-readonly",
      "-json",
      `${library}/Application Support/com.apple.TCC/TCC.db`,
      `SELECT client, service, max(auth_value) AS auth_value, ifnull(hex(csreq), '') AS csreq
       FROM access WHERE client IN (${names}) GROUP BY client, service, csreq`,
    ]);
    if (!ok) {
      return yield* new TccCheckError({
        reason:
          "Cannot read the privacy database. Run this from a T3 terminal or agent that has Full Disk Access.",
      });
    }
    for (const row of yield* decodeRows(stdout || "[]")) {
      const file = `${scratch}/requirement`;
      yield* fs.writeFile(file, Uint8Array.from(Buffer.from(row.csreq, "hex")));
      const requirement = yield* run("/usr/bin/csreq", ["-r", file, "-t"]);
      const matches =
        requirement.ok &&
        (yield* run("/usr/bin/codesign", [
          "--verify",
          `-R=${requirement.stdout}`,
          installed[row.client]!,
        ])).ok;
      grants.push({
        client: row.client.replace(home, "~"),
        permission: row.service.replace("kTCCService", ""),
        allowed: row.auth_value >= 2,
        matchesInstalled: matches,
      });
    }
  }
  return grants;
});

const takeSnapshot = Effect.fn("takeSnapshot")(function* (lan: string) {
  const fs = yield* FileSystem.FileSystem;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tcc-" });
  const home = (yield* run("/bin/sh", ["-c", 'printf %s "$HOME"'])).stdout;
  const built = yield* run("/usr/bin/clang", [
    "-fobjc-arc",
    "-o",
    `${scratch}/probe`,
    `${import.meta.dirname}/tcc/probe.m`,
    ...FRAMEWORKS.flatMap((name) => ["-framework", name]),
  ]);
  if (!built.ok) {
    return yield* new TccCheckError({
      reason: "Could not build tcc/probe.m. Install Xcode's command line tools.",
    });
  }
  const probe = yield* run(`${scratch}/probe`, lan === "" ? [] : lan.split(":"));
  const version = (command: string, ...args: ReadonlyArray<string>) =>
    run(command, args).pipe(
      Effect.map(({ stdout }) => stdout),
      Effect.orElseSucceed(() => "not found"),
    );
  const signature = yield* run("/bin/sh", [
    "-c",
    `codesign -dv "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p'`,
    "sh",
    clients(home)["com.t3tools.t3code"],
  ]);
  const loginKeychain = `${home}/Library/Keychains/login.keychain-db`;
  const keychainArgs = (yield* fs.exists(loginKeychain))
    ? ["dump-keychain", "-a", loginKeychain]
    : ["dump-keychain", "-a"];
  const keychain = yield* run("/usr/bin/security", keychainArgs);
  return {
    takenAt: (yield* run("/bin/date", ["-u", "+%Y-%m-%dT%H:%M:%SZ"])).stdout,
    probe: yield* decodeProbe(probe.stdout),
    grants: yield* readGrants(home, scratch),
    keychain: keychainAllows(keychain.stdout, signature.stdout),
    versions: {
      macOS: yield* version("/usr/bin/sw_vers", "-productVersion"),
      desktop: yield* version(
        "/usr/bin/defaults",
        "read",
        "/Applications/T3 Code (Nightly).app/Contents/Info",
        "CFBundleShortVersionString",
      ),
      server: yield* version(
        "/usr/bin/plutil",
        "-extract",
        "activeVersion",
        "raw",
        `${home}/.t3/runtime/service-state.json`,
      ),
    },
  } satisfies Snapshot;
}, Effect.scoped);

if (import.meta.main) {
  const snapshot = Command.make(
    "snapshot",
    {
      out: Flag.String("out").pipe(Flag.withDescription("Where to write the snapshot.")),
      lan: Flag.String("lan").pipe(
        Flag.withDescription(
          "An address:port on your network. Tests Local Network, which can prompt once.",
        ),
        Flag.withDefault(""),
      ),
    },
    ({ out, lan }) =>
      Effect.gen(function* () {
        const taken = yield* takeSnapshot(lan);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(out, yield* encodeSnapshot(taken));
        yield* Console.log(`Service runs as ${taken.probe.identifier}`);
        for (const [name, status] of Object.entries(taken.probe.permissions)) {
          yield* Console.log(`  ${status.padEnd(12)} ${name}`);
        }
        yield* Console.log(
          `  ${taken.keychain ? "granted" : "will ask"}`.padEnd(15) + "Desktop app: Keychain",
        );
        const stale = taken.grants.filter((grant) => grant.allowed && !grant.matchesInstalled);
        for (const grant of stale) {
          yield* Console.log(
            `  no effect    ${grant.client} ${grant.permission}: given to another signature`,
          );
        }
      }),
  );
  const compare = Command.make(
    "compare",
    { before: Argument.String("before"), after: Argument.String("after") },
    ({ before, after }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const read = (file: string) => fs.readFileString(file).pipe(Effect.flatMap(decodeSnapshot));
        const [old, now] = [yield* read(before), yield* read(after)];
        const lost = lostPermissions(old, now);
        if (lost.length > 0) {
          return yield* new TccCheckError({ reason: `Lost permissions:\n  ${lost.join("\n  ")}` });
        }
        const kept = Object.values(old.probe.permissions).filter((status) => status === "granted");
        yield* Console.log(
          `Kept all ${kept.length} service permissions: server ${old.versions.server} to ${now.versions.server}, desktop ${old.versions.desktop} to ${now.versions.desktop}.`,
        );
      }),
  );
  Command.make("tcc-check").pipe(
    Command.withSubcommands([snapshot, compare]),
    Command.run({ version: "0.0.0" }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
