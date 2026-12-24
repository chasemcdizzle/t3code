import { assert, describe, it } from "@effect/vitest";

import { signatureProblems } from "./verify-mac-signature.ts";

const TEAM = "ABCDE12345";

const developerId = (identifier: string, team: string) =>
  [
    "Executable=/tmp/example",
    `designated => identifier ${identifier} and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = ${team}`,
  ].join("\n");

describe("signatureProblems", () => {
  it("accepts a Developer ID signature from the expected team", () => {
    assert.deepStrictEqual(signatureProblems(developerId("t3", TEAM), TEAM), []);
    assert.deepStrictEqual(
      signatureProblems(developerId('"com.t3tools.t3code"', `"${TEAM}"`), TEAM),
      [],
    );
  });

  it("rejects another team's signature", () => {
    assert.deepStrictEqual(signatureProblems(developerId("t3", "ZZZZZ99999"), TEAM), [
      "it is signed by team ZZZZZ99999, not ABCDE12345",
    ]);
  });

  it("rejects an ad hoc signature, whose requirement is the build's own hash", () => {
    const adHoc = '# designated => cdhash H"0123456789abcdef0123456789abcdef01234567"';
    const problems = signatureProblems(adHoc, TEAM);
    assert.include(problems, "it is ad hoc signed, so its requirement names this exact build");
    assert.include(problems, "its requirement names no team");
  });

  it("rejects an unsigned executable", () => {
    assert.deepStrictEqual(signatureProblems("", TEAM), [
      "it has no designated requirement (unsigned?)",
    ]);
  });
});
