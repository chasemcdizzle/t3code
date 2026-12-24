/**
 * Fork only. A fork build adds a three-digit sequence to the upstream Nightly it was rebased onto:
 * upstream build 6720 becomes 6720001, 6720002, and so on. Those releases exist only in the fork's
 * repository, for this Mac's platform, so every other server moves to the upstream build instead.
 */
const NIGHTLY = /^(\d+\.\d+\.\d+-nightly\.\d{8}\.)(\d+)$/;
/** Upstream counts builds up from one, so it is far from ever reaching a number this large. */
const FIRST_FORK_BUILD = 1_000_000;

/** The upstream Nightly under a fork build, or null when `version` is not a fork build. */
export function upstreamBaseOf(version: string): string | null {
  const [, prefix, build] = NIGHTLY.exec(version) ?? [];
  if (prefix === undefined || Number(build) < FIRST_FORK_BUILD) return null;
  return `${prefix}${Math.floor(Number(build) / 1_000)}`;
}

/** The build a server should run to match `version`: fork builds only go to servers on the fork. */
export function releaseForServer(
  version: string,
  serverVersion: string | null | undefined,
): string {
  return upstreamBaseOf(serverVersion?.trim() ?? "") === null
    ? (upstreamBaseOf(version) ?? version)
    : version;
}

/**
 * What an SSH host downloads. The fork publishes only `darwin-arm64`, and the host's platform is
 * unknown until its script runs, so every SSH host gets the upstream build from upstream.
 */
export function sshRelease(version: string): {
  readonly archiveVersion: string;
  readonly releaseBaseUrl?: string;
} {
  const base = upstreamBaseOf(version);
  return base === null
    ? { archiveVersion: version }
    : {
        archiveVersion: base,
        releaseBaseUrl: "https://github.com/pingdotgg/t3code/releases/download",
      };
}
