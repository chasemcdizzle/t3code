# The fork is a patch stack rebased onto upstream nightly tags

Upstream lands hundreds of commits a day and does not take feature PRs, so the fork's changes will live downstream indefinitely. We keep them as a short stack of commits on the `fork` branch and rebase that stack onto each upstream nightly tag, while `main` stays an untouched mirror of upstream. The `fork` branch is therefore force-pushed on every sync; anyone following it resets to it instead of pulling.

## Considered options

- **Merging upstream into the fork branch.** No force-pushes, but the fork's changes get buried in merge history and every past conflict resolution stays in the graph. Rejected because the fork's value is being able to read exactly what differs from upstream.
- **Tracking upstream `main` instead of nightly tags.** Rejected because nightly tags are the commits upstream itself ships and tests, and staying on one keeps the database compatible with the official Nightly build if the fork is ever abandoned.
