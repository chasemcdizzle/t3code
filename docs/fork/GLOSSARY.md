# Fork glossary

See the [upstream glossary](../internals/00_glossary.md) for product terms.

### Releases

**Upstream**

The [T3 Code project](https://github.com/pingdotgg/t3code) that ships the official desktop and server.

**Base**

The upstream Nightly a fork build starts from. Its tag is the fork version without the last three digits.

**Hook**

One to three marked lines in an upstream file that call a fork file. See [the rules](FORK_ENGINEERING.md#rules).

**Update feed**

The GitHub releases an installed build updates from. It is fixed when the build is made.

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
