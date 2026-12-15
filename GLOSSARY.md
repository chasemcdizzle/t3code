# Personal fork

This repository preserves experiments. Installed copies use [official Nightly](docs/adr/0003-official-nightly.md) as the target on every machine. See the [upstream glossary](docs/internals/00_glossary.md) for product terms.

## Language

### Releases

**Upstream**

The [T3 Code project](https://github.com/pingdotgg/t3code) that ships the official desktop and server.

**Fork build**

A historical or experimental build from this repository. Its version can exist only in the fork.

**Update feed**

The release source used by the updater. Use the official Nightly source. The private feed was an experiment.

### Sidebar proposals

These terms describe ideas. Their presence here does not indicate that a build shipped them.

**Project group**:
The same repository across machines and checkouts, shown as one entry. A project is one machine's folder; a project group is what the user thinks of as "a project".
_Avoid_: Project (when the merged entry is meant)

**Project filter**:
The set of project groups the sidebar is currently limited to. Empty means all.
_Avoid_: Project scope, selected project, active project

**Project row**:
The always-visible strip of project groups under the sidebar's top row, which shows and changes the project filter.
_Avoid_: Chip bar, project tabs, projects list

**Pinned project**:
A project group the user has marked to always come first.
_Avoid_: Favorite, starred

**Recency**:
How recently the user last sent a message in a project group. Agent activity and merely opening a thread do not count.
_Avoid_: Last activity, last updated
