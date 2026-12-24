#!/usr/bin/env node

// macOS ties privacy grants and keychain access to a signature's designated requirement. A fork
// build keeps them across updates only while every shipped executable is signed by the same team
// and none is ad hoc signed, so this fails a release before it reaches an installed machine.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;

/**
 * Why `requirement`, the `codesign -d -r-` output for one executable, would not survive an update
 * on a machine that granted `teamId`'s builds. Empty when it would.
 */
export function signatureProblems(requirement: string, teamId: string): ReadonlyArray<string> {
  // codesign prefixes an implicit requirement, such as an ad hoc one, with "# ".
  const designated = requirement
    .split("\n")
    .map((line) => line.replace(/^\s*#\s*/, "").trimStart())
    .find((line) => line.startsWith("designated =>"));
  if (designated === undefined) return ["it has no designated requirement (unsigned?)"];
  const problems: Array<string> = [];
  if (/\bcdhash\b/.test(designated)) {
    problems.push("it is ad hoc signed, so its requirement names this exact build");
  }
  if (!/\banchor apple generic\b/.test(designated)) {
    problems.push("it is not signed with an Apple-issued certificate");
  }
  const team = /certificate leaf\[subject\.OU\] = "?([A-Z0-9]+)"?/.exec(designated)?.[1];
  if (team === undefined) {
    problems.push("its requirement names no team");
  } else if (team !== teamId) {
    problems.push(`it is signed by team ${team}, not ${teamId}`);
  }
  return problems;
}

class MacSignatureRejectedError extends Schema.TaggedError<MacSignatureRejectedError>()(
  "MacSignatureRejectedError",
  { failures: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `These would lose macOS privacy grants or keychain access on update:\n${this.failures.join("\n")}`;
  }
}

class InvalidTeamIdError extends Schema.TaggedError<InvalidTeamIdError>()("InvalidTeamIdError", {
  teamId: Schema.String,
}) {
  override get message(): string {
    return `'${this.teamId}' is not a 10-character Apple Developer Team ID.`;
  }
}

const codesign = Effect.fn("codesign")(function* (args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // codesign prints a requirement on stdout and its own diagnostics on stderr.
  const child = yield* spawner.spawn(ChildProcess.make("codesign", args, { stderr: "ignore" }));
  const [stdout, exitCode] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  return { stdout, ok: exitCode === 0 };
}, Effect.scoped);

/** A requirement only describes the signature; the seal says the signed bytes are still the ones on disk. */
const targetProblems = Effect.fn("targetProblems")(function* (target: string, teamId: string) {
  const sealed = yield* codesign(["--verify", "--strict", "--deep", target]);
  if (!sealed.ok) return ["its signature does not verify (unsigned, or changed after signing)"];
  const requirement = yield* codesign(["-d", "-r-", target]);
  if (!requirement.ok) return ["codesign could not read its requirement"];
  return signatureProblems(requirement.stdout, teamId);
});

const cli = Command.make(
  "verify-mac-signature",
  {
    team: Flag.String("team").pipe(
      Flag.withDescription("Apple Developer Team ID every target must be signed by."),
    ),
    targets: Argument.String("target").pipe(
      Argument.withDescription("An .app bundle or a signed executable."),
      Argument.atLeast(1),
    ),
  },
  ({ team, targets }) =>
    Effect.gen(function* () {
      if (!TEAM_ID_PATTERN.test(team)) return yield* new InvalidTeamIdError({ teamId: team });
      const failures: Array<string> = [];
      for (const target of targets) {
        for (const problem of yield* targetProblems(target, team)) {
          failures.push(`  ${target}: ${problem}`);
        }
      }
      if (failures.length > 0) return yield* new MacSignatureRejectedError({ failures });
      yield* Effect.log(
        `[verify-mac-signature] ${String(targets.length)} target(s) signed by ${team}.`,
      );
    }),
).pipe(Command.withDescription("Check that macOS executables keep their grants across updates."));

if (import.meta.main) {
  Command.run(cli, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
