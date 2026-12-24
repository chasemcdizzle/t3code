import { expect, it } from "vite-plus/test";

import { keychainAllows, lostPermissions, type Snapshot } from "./tcc-check.ts";

const snapshot = (
  permissions: Record<string, string>,
  grant: Partial<Snapshot["grants"][number]> = {},
  identifier = "com.chase.t3-service-launcher",
): Snapshot => ({
  takenAt: "2026-12-24T00:00:00Z",
  probe: { program: "/launcher", identifier, permissions },
  grants: [
    {
      client: identifier,
      permission: "SystemPolicyAllFiles",
      allowed: true,
      matchesInstalled: true,
      ...grant,
    },
  ],
  keychain: true,
  versions: {},
});
const before = snapshot({
  "Full Disk Access": "granted",
  "Automation: System Events": "granted",
  "Volume: Backup": "granted",
  Camera: "not asked",
});

it("nothing is lost when a disk is unplugged, an app is closed, or a permission is added", () => {
  const after = snapshot({
    "Full Disk Access": "granted",
    "Automation: System Events": "not running",
    Camera: "granted",
  });
  expect(lostPermissions(before, after)).toEqual([]);
});

it("reports a revoked permission, a stale signature, and a changed identity", () => {
  const kept = before.probe.permissions;
  expect(lostPermissions(before, snapshot({ ...kept, "Full Disk Access": "denied" }))).toEqual([
    "Full Disk Access: was granted, now denied.",
  ]);
  expect(lostPermissions(before, snapshot(kept, { matchesInstalled: false }))).toEqual([
    "com.chase.t3-service-launcher SystemPolicyAllFiles: grant given to a different signature than the installed one.",
  ]);
  expect(lostPermissions(before, snapshot(kept, { allowed: false }))).toHaveLength(1);
  expect(lostPermissions(before, snapshot(kept, {}, "/versions/1/t3"))[0]).toContain(
    "attributes the service to /versions/1/t3",
  );
});

it("reads the team list of the desktop app's own Keychain item", () => {
  const item = (service: string, teams: string) => `keychain: "/login.keychain-db"
attributes:
    "svce"<blob>="${service}"
access: 1 entries
    entry 0:
        authorizations (1): partition_id
        don't-require-password
        description: ${teams}
`;
  const dump =
    item("Other", "teamid:AAAAAAAAAA") +
    item("t3code Safe Storage", "teamid:ARK85ZXQ4Z, teamid:SCYYUXMNA9");
  expect(keychainAllows(dump, "SCYYUXMNA9")).toBe(true);
  expect(keychainAllows(dump, "AAAAAAAAAA")).toBe(false);
  expect(keychainAllows("", "SCYYUXMNA9")).toBe(false);
});
