# 0002. Use a private feed for personally signed builds

**Superseded on 2026-12-15 by [0003](0003-official-nightly.md).**

The proposed design kept the official app identity and paired personally signed desktop and server builds on a private feed. Retaining the bundle identifier did not give a fork the upstream signature or passkey provisioning profile. The design required separate release hosting, signing and update configuration.

The installed fork could request a version absent from official releases. A local feed rehearsal showed how matching artifacts could be served, but it did not establish a production update channel. No private distribution is required under the current decision.
