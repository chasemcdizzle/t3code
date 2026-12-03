# Fork builds keep the official app identity and update from a private feed

A fork build replaces the official install on a machine: same app name, same bundle id, same `~/.t3` data and background service. That keeps all threads and settings and means the fork carries no rename patches, but upstream's trademark policy forbids distributing a build that still carries the T3 Code name and icons. So fork builds are never published. They are built locally, signed with a personal Developer ID, and served from a private update feed on the tailnet, which each machine is pointed at through upstream's managed-policy `feedUrl`. The source is public; the binaries are not.

## Consequences

- Sharing a ready-made build with anyone else needs a rename, new icons and a public download location first.
- A fork build has no official feed inside it. Without the policy file, updating turns off instead of falling back to official builds.
- Passkeys in the in-app browser do not work, because they need upstream's provisioning profile.
