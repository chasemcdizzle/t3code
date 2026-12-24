# 0004. Automated personal fork Nightly feed on `chasemcdizzle/t3code`

Accepted on 2026-12-19 with Chase's explicit approval. Supersedes the pure-upstream installation policy in [0003](0003-official-nightly.md) for Chase's personal macOS fork workflow.

## Decision

Keep the `fork` branch on `chasemcdizzle/t3code` as a thin, automatically rebased patch stack on top of the latest `pingdotgg/t3code` Nightly tag, and publish paired, Developer ID signed (`SCYYUXMNA9`) macOS arm64 desktop and CLI/server prereleases directly to `chasemcdizzle/t3code` GitHub Releases.

1. **One update box.** The build stamps `chasemcdizzle/t3code` into `t3`, the desktop app and the web app, so updates of the desktop, `t3 update` and the background service all come from the fork's releases. `scripts/fork/stamp-release-repository.ts` changes the build checkout only and fails if upstream moves the address.
2. **Versions always increase.** A release based on upstream `6491` is numbered `6491001`, `6491002` and so on. A build on a newer upstream Nightly has a higher number than any older fork build, so it replaces a pending update.
3. **Conflicts never drop custom code.** The release feed and the `fork` branch stay as they are until a rebase has passed every check. [The guide](../FORK_ENGINEERING.md#conflicts) describes the one automatic attempt and what happens after it.
4. **macOS launcher.** This record first chose upstream's launcher over `T3ServiceLauncher.app`. [0005](0005-service-launcher-app.md) proposes keeping the app, and retires the watchdog.
5. **Trade-off accepted.** Personal signing has no passkey provisioning profile, so passkeys in the built-in browser stay off in fork builds. Machines that do not run the fork continue on official Nightly.
