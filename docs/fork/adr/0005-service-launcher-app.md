# 0005. Keep the signed launcher app for the background service

Accepted on 2026-12-24 with Chase's explicit approval. Replaces item 4 of [0004](0004-automated-fork-nightly-feed.md).

## Decision

launchd keeps running `T3ServiceLauncher.app` for the T3 background service. The fork writes that program into the service file itself, through one hook in `bootService.ts`. The watchdog that used to patch the file afterwards is retired.

## Why not upstream's launcher

Upstream copies the current `t3` to a fixed path, `~/.t3/runtime/launcher/t3`, and runs that. We tested both on macOS 26.3.2.

- Its Full Disk Access survived updates signed by the same team. After one run of a copy with another signature (we used an ad hoc one), macOS turned the permission off, and restoring the right signature did not bring it back. A switch between fork and upstream builds also puts a differently signed copy there.
- Every `t3` shares its main-executable UUID with the Node release it is built from. Apple [identifies programs for Local Network access](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy) by that UUID too and warns that duplicates misbehave.
- A bare program has no usage descriptions, which macOS requires before it can ask for the microphone, camera, contacts or calendars.

The launcher app changes only when its own source changes. It already holds Full Disk Access, Accessibility, Screen Recording, Input Monitoring and Removable Volumes. Version 2 adds usage descriptions and entitlements. Run under launchd, it kept all of them.

## Costs

- One more signed program, about 100 lines of C.
- Without the app, the service falls back to upstream's launcher and its own permissions.
