// Upstream only signs macOS builds with its passkey provisioning profile. A fork has none, so a
// signed build without one takes these entitlements and ships without in-app browser passkeys.

/** What upstream grants, minus everything a provisioning profile authorizes. From the repo root. */
export const FORK_MAC_ENTITLEMENTS = "scripts/fork/entitlements.mac.plist";

export const hasMacPasskeyProfile = (env: Readonly<Record<string, string | undefined>>): boolean =>
  (env.T3CODE_MACOS_PROVISIONING_PROFILE?.trim() ?? "") !== "";
