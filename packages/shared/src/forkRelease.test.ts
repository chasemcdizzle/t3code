import { expect, it } from "vite-plus/test";

import { releaseForServer, sshRelease, upstreamBaseOf } from "./forkRelease.ts";

const fork = "0.1.18-nightly.20261224.6720002";
const upstream = "0.1.18-nightly.20261224.6720";

it("only a fork build has an upstream base", () => {
  expect(upstreamBaseOf(fork)).toBe(upstream);
  expect(upstreamBaseOf("0.1.19-nightly.20270801.12001001")).toBe("0.1.19-nightly.20270801.12001");
  for (const version of [upstream, "0.1.18", "0.1.18-preview.20261224.6720002", "", "dev"]) {
    expect(upstreamBaseOf(version)).toBeNull();
  }
});

it("a fork build only goes to servers already on the fork", () => {
  expect(releaseForServer(fork, "0.1.18-nightly.20261222.6614002")).toBe(fork);
  expect(releaseForServer(fork, "0.1.18-nightly.20261220.6504")).toBe(upstream);
  expect(releaseForServer(fork, "0.1.17")).toBe(upstream);
  expect(releaseForServer(fork, null)).toBe(upstream);
  expect(releaseForServer(upstream, "0.1.18-nightly.20261222.6614002")).toBe(upstream);
});

it("an SSH host gets a build published for every platform", () => {
  expect(sshRelease(fork)).toEqual({
    archiveVersion: upstream,
    releaseBaseUrl: "https://github.com/pingdotgg/t3code/releases/download",
  });
  expect(sshRelease(upstream)).toEqual({ archiveVersion: upstream });
});
