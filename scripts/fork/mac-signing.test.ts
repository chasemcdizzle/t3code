import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { createBuildConfig, renderMacPasskeyEntitlements } from "../build-desktop-artifact.ts";
import { FORK_MAC_ENTITLEMENTS, hasMacPasskeyProfile } from "./mac-signing.ts";

const noEnv = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
const keysOf = (plist: string) =>
  [...plist.matchAll(/<key>(com\.apple\.security\.[^<]+)<\/key>/g)].map((match) => match[1]);

it.layer(NodeServices.layer)("fork mac signing", (it) => {
  it("treats a blank provisioning profile as not configured", () => {
    assert.isFalse(hasMacPasskeyProfile({ T3CODE_MACOS_PROVISIONING_PROFILE: "  " }));
    assert.isTrue(
      hasMacPasskeyProfile({ T3CODE_MACOS_PROVISIONING_PROFILE: "t3.provisionprofile" }),
    );
  });

  it.effect("signs with the fork's entitlements only when there is no profile", () =>
    Effect.gen(function* () {
      const build = (signed: boolean, profile?: Parameters<typeof createBuildConfig>[6]) =>
        createBuildConfig("mac", "dmg", "1.2.3", signed, false, undefined, profile);
      const { mac } = yield* build(true);
      assert.include((mac as { entitlements: string }).entitlements, FORK_MAC_ENTITLEMENTS);
      assert.notNestedProperty(yield* build(false), "mac.entitlements");
      assert.nestedPropertyVal(
        yield* build(true, {
          entitlementsPath: "/stage/entitlements.mac.plist",
          provisioningProfilePath: "/stage/t3.provisionprofile",
        }),
        "mac.entitlements",
        "/stage/entitlements.mac.plist",
      );
    }).pipe(Effect.provide(noEnv)),
  );

  // Children inherit the app's hardened runtime, so an entitlement upstream adds is needed here too.
  it.effect("keeps every hardened runtime entitlement upstream grants", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ours = yield* fs.readFileString(`${import.meta.dirname}/entitlements.mac.plist`);
      const upstream = renderMacPasskeyEntitlements(
        { appId: "a", teamId: "T", provisioningProfilePath: "", rpDomains: [] } as never,
        { touchIdKeychainAccessGroup: undefined, browserPasskeys: false } as never,
      );
      assert.sameMembers(keysOf(ours), keysOf(upstream));
    }),
  );
});
