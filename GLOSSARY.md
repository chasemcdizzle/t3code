# Personal fork

A personal fork of T3 Code that adds custom desktop functionality on top of the upstream nightly. This glossary covers only the fork's own vocabulary; upstream terms live in [docs/internals/00_glossary.md](docs/internals/00_glossary.md).

## Language

### Fork

**Upstream**:
The official T3 Code repository that the fork follows.
_Avoid_: Original, official repo, parent

**Fork build**:
A desktop app and server built from the fork, which replaces the official install on a machine and keeps its data.
_Avoid_: Custom build, our version

**Update feed**:
The private place a fork build checks for newer fork builds.
_Avoid_: Mirror, release server

### Sidebar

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
