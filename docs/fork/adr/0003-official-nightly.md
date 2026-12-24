# 0003. Use official T3 Code Nightly across machines

**Superseded on 2026-12-19 by [0004](0004-automated-fork-nightly-feed.md) for Macs that run the fork.** Other machines still follow it.

Accepted on 2026-12-15. Supersedes [0001](0001-rebase-onto-nightly-tags.md) and [0002](0002-private-update-feed-with-official-identity.md).

## Decision

Use the official signed desktop, CLI, background service and Nightly release source on each Mac. Follow the [update guide](https://t3.codes/docs/updating) and [background service guide](https://t3.codes/docs/background-service). Check each installation individually. A linked server version cannot establish the desktop version or signing identity.

The fork was built to keep the macOS launcher at a stable path. [Upstream implemented that path](https://github.com/pingdotgg/t3code/pull/25999). A fork-only version sent to the official server updater resulted in a missing checksum file. Paired official releases avoid maintaining a second distribution system.

## What survives

- Personal signing, provisioning and signature checks remain in Git as build history. Official releases use the publisher's signature.
- The launcher experiments included extra rollback and permission repair logic. Use the supported service installer for repair. Check the launcher and macOS permissions after the first switch.
- The alternate feed and worktree cleanup preview were experiments. Neither is a dependency of the official install. Sidebar vocabulary records design ideas.
- Keep personal workflows, project configuration and settings separate from the binaries. Preserve the existing data directory. Remote workers have their own update windows.

## How to change T3

1. Check the current official release, settings and documented extension points first. Use configuration, workflows or supported integrations where they solve the problem.
2. For an unmet need, describe the gap, proposed exception, risks, owner and rollback. Obtain case-by-case approval before implementing or installing a deviation.
3. For an approved source experiment, branch from an exact upstream release tag. Keep small commits and a test of the missing behavior. Use isolated test data. Record which upstream change would retire the patch.
4. Recheck the gap on newer releases. Leave historical branches intact. Official updates never merge personal Git changes into a binary.

## Switching an existing installation

Back up the app, service configuration and database. Wait until affected sessions, terminals and workflows are idle. Never cancel work to update. Retire conflicting wrappers during the switch. Replace a personally signed desktop from the official distribution and use the official server updater. Check the live version, launcher, settings, threads and reconnect behavior before moving to another machine. If an update fails, preserve the backup and check schema compatibility before considering rollback.
