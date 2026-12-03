import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { createBuildConfig } from "../build-desktop-artifact.ts";
import { hasMacPasskeyProfile } from "./mac-signing.ts";

const noEnv = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));

it.layer(NodeServices.layer)("fork mac signing", (it) => {
  it("treats a blank provisioning profile as not configured", () => {
    assert.isFalse(hasMacPasskeyProfile({}));
    assert.isFalse(hasMacPasskeyProfile({ T3CODE_MACOS_PROVISIONING_PROFILE: "  " }));
    assert.isTrue(
      hasMacPasskeyProfile({ T3CODE_MACOS_PROVISIONING_PROFILE: "t3.provisionprofile" }),
    );
  });

  it.effect("signs a macOS build with entitlements alone when there is no profile", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig("mac", "dmg", "1.2.3", true, false, undefined, {
        entitlementsPath: "/stage/entitlements.mac.plist",
      });

      assert.nestedPropertyVal(config, "mac.entitlements", "/stage/entitlements.mac.plist");
      assert.notNestedProperty(config, "mac.provisioningProfile");
      assert.nestedProperty(config, "mac.sign");
    }).pipe(Effect.provide(noEnv)),
  );

  it.effect("still passes the provisioning profile through when one is configured", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig("mac", "dmg", "1.2.3", true, false, undefined, {
        entitlementsPath: "/stage/entitlements.mac.plist",
        provisioningProfilePath: "/stage/t3.provisionprofile",
      });

      assert.nestedPropertyVal(config, "mac.provisioningProfile", "/stage/t3.provisionprofile");
    }).pipe(Effect.provide(noEnv)),
  );
});
