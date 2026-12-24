import type { ServerConfig } from "@t3tools/contracts/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  collectServerUpdateTargets,
  resolveFleetTargetVersion,
  type UpdateEverythingMachine,
} from "~/components/sidebar/updateEverything.logic";
import { resolveVersionMismatch } from "~/versionSkew";

const app = "0.1.18-nightly.20261224.6720002";
const upstream = "0.1.18-nightly.20261224.6720";

const machine = (label: string, serverVersion: string): UpdateEverythingMachine => ({
  environmentId: EnvironmentId.make(label),
  label,
  serverConfig: {
    environment: {
      environmentId: EnvironmentId.make(label),
      label,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion,
      capabilities: { repositoryIdentity: true, serverSelfUpdate: "boot-service" },
    },
  } as unknown as ServerConfig,
  connected: true,
  connectionError: null,
  turnedOff: false,
  hostedByThisApp: false,
  canMaintain: true,
  updateState: { status: "idle" },
});

it("a mixed fleet gets releases each server can download", () => {
  const { targets, skipped } = collectServerUpdateTargets(
    [
      machine("mac-mini on upstream", "0.1.18-nightly.20261220.6504"),
      machine("macbook on the fork", "0.1.18-nightly.20261222.6614002"),
      machine("already on the base", upstream),
      machine("upstream ahead of the fork", "0.1.18-nightly.20261225.6800"),
      machine("already on this fork build", app),
    ],
    app,
  );
  expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
    ["mac-mini on upstream", upstream],
    ["macbook on the fork", app],
  ]);
  expect(skipped).toEqual([]);
});

it("the update banner names the same release as the fleet update", () => {
  expect(resolveVersionMismatch("0.1.18-nightly.20261220.6504", app)?.clientVersion).toBe(upstream);
  expect(resolveVersionMismatch(upstream, app)).toBeNull();
  expect(resolveVersionMismatch("0.1.18-nightly.20261222.6614002", app)?.clientVersion).toBe(app);
});

it("a newer upstream release on npm never replaces the fork release", () => {
  const next = "0.1.19-nightly.20270101.7000";
  expect(resolveFleetTargetVersion(app, next)).toBe(app);
  expect(resolveFleetTargetVersion(upstream, next)).toBe(next);
});
