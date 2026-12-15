# 0001. Rebase personal patches onto Nightly tags

**Superseded on 2026-12-15 by [0003](0003-official-nightly.md).**

The original plan kept a short patch stack on the fork branch and mirrored upstream on main. Rebasing onto published tags made patches easy to compare against released code. It also required repeated conflict resolution and rewriting shared history.

We retired this release process. Preserve the existing branches and use separate branches for future experiments. A Nightly release alone is no reason to rebase or force-push.
