// Upstream only signs macOS builds together with its passkey provisioning profile. A fork has no
// such profile, but macOS in-app updates still need a stable signature, so a signed build without
// a configured profile signs with these entitlements and ships without in-app browser passkeys.

export function hasMacPasskeyProfile(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.T3CODE_MACOS_PROVISIONING_PROFILE?.trim() ?? "").length > 0;
}

/** The hardened-runtime entitlements upstream grants, minus everything a provisioning profile authorizes. */
export const MAC_ENTITLEMENTS_WITHOUT_PASSKEYS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
    <key>com.apple.security.automation.apple-events</key>
    <true/>
    <key>com.apple.security.device.camera</key>
    <true/>
    <key>com.apple.security.device.audio-input</key>
    <true/>
  </dict>
</plist>
`;
