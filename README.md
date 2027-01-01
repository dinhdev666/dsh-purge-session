# DSH Purge Session

Permanently delete one session in **DeepSeek Harness** — the durable log, the
workspace accounting, the live in-memory entries, the archive/pin sets and the
projection cache. One sidebar action and four agent tools, written in TypeScript,
shipped in nine UI languages under the MIT licence.

| | |
|---|---|
| **Package** | `@dinhdev666/dsh-purge-session` |
| **Version** | 1.0.0 |
| **Repository** | <https://github.com/dinhdev666/dsh-purge-session> |
| **DeepSeek Harness** | 0.2.x (`0.2.2-rc.5` verified) |
| **Author** | Phạm Văn Định |
| **Licence** | [MIT](LICENSE) © 2026 Phạm Văn Định |

## Why this exists

DeepSeek Harness ships **Archive** for a session — a reversible hide that keeps
the log on disk — but no permanent delete. The log, the workspace accounting and
the derived projection cache stay behind, and a session the Host still holds in
memory can reappear after a page reload. This plugin implements the deletion
that Archive does not.

## What it deletes

A purge is all-or-nothing in intent: every durable and in-memory trace goes.

| Trace | Where it lives |
|---|---|
| Durable log | `<home>/sessions/<projectKey>/<id>/` |
| Workspace accounting | the workspace's `sessionIds` slot |
| Archived / pinned sets | `workspaceRegistry` global sets |
| Live Session store entry | in-process, so a reload cannot resurrect the row |
| Live agent registry entry | in-process, keyed by session id |
| Projection checkpoint | `<home>/storages/session_projcache/sessions/<id>.json` |
| Running work | the turn, its subagents, its background jobs, its schedules |
| Open terminals | every PTY the session's agent owns |
| Subagent sessions | every session the deleted one started, at any depth, with all of the above applied to each |

Every attached window then drops the row through the Host's own
`api-session/removed` event — the same notification the Harness emits for its
own removals. Deleting a session that is already gone is **not** an error: the
action still succeeds and still clears the row.

## What it does not do

- It does not delete files in the session's working directory.
- It does not delete the workspace itself.
- It does not delete the session's attachments — they are content-addressed
  objects shared with other sessions.
- It does not delete a **forked** session. A fork records where it branched from
  but is a conversation of its own, so the `parentSession` link alone never
  makes a session a child: only `origin: "subagent"` does, the same rule the
  Harness's own lineage view applies.
- It does not sweep up subagent sessions whose parent chain is no longer
  recorded anywhere. A child whose parent directory is already gone *is* taken
  with it when you purge that parent id; a child nothing points at is invisible
  to every lookup, so it is left for you to delete by id.

## Install

### From GitHub (recommended)

```sh
dsh plugin --profile desktop add https://github.com/dinhdev666/dsh-purge-session
```

or, in the Plugin Manager, install the bundle from:

```
github:dinhdev666/dsh-purge-session
```

The repository is public, so the HTTPS form needs no credentials and no SSH key.
These spellings are equivalent and were all verified against this repository:

| Spec | Notes |
|---|---|
| `https://github.com/dinhdev666/dsh-purge-session` | Shortest; no `.git` suffix needed |
| `https://github.com/dinhdev666/dsh-purge-session.git` | Same, with the suffix Git prints |
| `git+https://github.com/dinhdev666/dsh-purge-session.git` | The explicit git-over-HTTPS form |
| `github:dinhdev666/dsh-purge-session` | The DSH shorthand; also what the Plugin Manager field takes |
| `dinhdev666/dsh-purge-session` | The bare GitHub shorthand pnpm also resolves |
| `git+ssh://git@github.com/dinhdev666/dsh-purge-session.git` | Use this for a private fork, or when your machine is already authenticated over SSH |

Do **not** write the scp-style address `git@github.com:dinhdev666/dsh-purge-session.git`
— that is valid for `git clone`, but pnpm rejects it as an unsupported protocol
(`ERR_PNPM_UNSUPPORTED_PROTOCOL`). Use the `git+ssh://` form instead.

Nothing is built at install time. The repository ships its compiled `dist/` and
the package declares **no** lifecycle script, so pnpm never asks you to approve
build scripts for it.

### From a local checkout

```sh
git clone https://github.com/dinhdev666/dsh-purge-session.git
dsh plugin --profile desktop add /absolute/path/to/dsh-purge-session
```

After changing `src/`, run `pnpm install && pnpm run build`, then reload the
plugin row in the Plugin Manager.

### After installing

Reload the page (Ctrl/Cmd-R). The Host half is live as soon as the row is
enabled; the sidebar action and its dialog come from the browser bundle, which a
page load picks up.

## Use

### Sidebar

Right-click a session in the left sidebar and choose **Delete session** (in
Vietnamese: **Xóa phiên**). A confirmation dialog names the session and warns
that the action is permanent. A session that has not been titled yet has no name
to show, so the dialog states the same warning without one and prints the session
id underneath — the same identifier the Session menu offers to copy — instead of
quoting an empty name. When the session started subagent sessions, the dialog
also says how many of them go with it. Confirm to delete; Cancel or Escape to
back out. A click on the backdrop does *not* dismiss the dialog, because the
action cannot be undone.

A session with running work is stopped first, and its pending writes are drained
*before* the log is unlinked, so a late flush cannot re-create what the purge
just removed. The same applies to every subagent session in the subtree, which
is deleted deepest-first so a parent is never removed while a child still points
at it.

### Agent tools

| Tool | What it does |
|---|---|
| `preview_purge` | Reports the session's remaining traces and which subagent sessions a purge would delete, with each id and its depth, without touching anything. |
| `purge_session` | Deletes one session by id, together with the subagent sessions it started. The same operation as the sidebar action. |
| `purge_sessions` | Deletes up to 100 sessions in one call, each independently, reporting per-session results and continuing when one id fails. |
| `sweep_orphaned_checkpoints` | Reports — and with `dryRun: false`, removes — projection checkpoints whose session no longer exists. This repairs residue left by an earlier incomplete purge. |

`preview_purge` runs the same family walk as `purge_session` and is read-only:
use it to inspect a cascade before asking for the irreversible delete. Its
report also names the root session's existing log directories, checkpoint file,
live store/agent entries, accounting workspaces, and archive/pin membership.

`sweep_orphaned_checkpoints` inspects before it removes: `dryRun` defaults to
`true`, a checkpoint whose session is still live is kept, a checkpoint newer than
24 hours is kept, and only an id with no log directory in any project is
removed. The live guard and log witness understand both session-id spellings and
the transitional `--<id>--` checkpoint name; an invalid `minAgeMs` is rejected,
and an unreadable log store or persistence listing stops the sweep rather than
guessing. A checkpoint holds a copy of the folded conversation, so an orphan is
worth cleaning — but only deliberately.

### Timeout settings

The Host's waits are bounded by defaults that can be overridden per process
through environment variables. Values are milliseconds and must be finite and
non-negative; a blank or invalid value falls back to the default.

| Variable | Default | What it bounds |
|---|---|---|
| `DSH_PURGE_IDLE_TIMEOUT_MS` | `15000` | Waiting for a cancelled turn to go idle, stopping activity, flushing, and closing terminals. |
| `DSH_PURGE_DRAIN_SETTLE_MS` | `250` | One settle delay between log sweeps while a dispose-time drain may still land. |
| `DSH_PURGE_DRAIN_GRACE_MS` | `1000` | Total grace window for late dispose-time log and checkpoint writes after detaching a live session. Set to `0` to disable the grace loop. |
| `DSH_PURGE_HEADER_TIMEOUT_MS` | idle timeout | Reading and closing a durable session header during purge and preview. |

## Languages

The plugin follows the Harness's active locale and ships **all nine** languages
this installation supports: the Harness's own eight — `zh`, `en`, `ja`, `es`,
`fr`, `de`, `ru`, `pt` — plus `vi`, supplied by the community Vietnamese pack.

The Plugin Manager title is the plugin's own name, **DSH Purge Session**, in
every language; only the description and the session-operation strings are
localized. That wording follows the Harness's own terms, verified against the
shipped `@deepseek-ai/dsh-client-ui-workspace` dictionary — a session is 会话 /
session / セッション / sesión / session / Sitzung / сеанс / sessão / **phiên**,
and archiving it is 归档会话 / Archive session / … / Lưu trữ phiên. Vietnamese
never says “phiên chat”.

## How it works, in one paragraph

The Harness writes to disk *after* a session leaves its store: the JSONL
persistence backend drains buffered events on the `session/disposed` edge
(re-creating the log directory the purge just deleted) and the projection cache
writes a durable checkpoint on the same edge (re-creating a copy of the
conversation). So the purge stops the session's work (restoring the prior
archive/pin membership if the stop succeeded but the purge later fails), closes
its terminals, detaches the live agent-registry entry, flushes and detaches the
Session store entry, drops the cached checkpoint through the storage domain that
owns it, removes the log, and gives the dispose-time drain a bounded grace
window in which it sweeps again. Only then does it detach the workspace
accounting, clear archive/pin state and drop the registry header index — so a failed
removal cannot leave a half-deleted session stranded under “Ungrouped”. A
failure to clear the archive or pin sets is reported as a purge failure rather
than silently ignored.

A session is the root of a tree, not a row. Before any of that, the purge stops
the root's work, then walks the subtree the session started — from the durable
`origin: "subagent"` lineage, from the subagent catalog, and from the sessions
the Host still holds — and deletes it deepest-first, each descendant getting the
same complete treatment. The dialog shows the count first, the report names each
descendant, and a descendant that cannot be removed is reported rather than
silently skipped. A failure to detach the live entries or to remove the root's
checkpoint, log or workspace accounting fails the request visibly instead of
reporting a partial delete as complete.

The full reasoning, including the traps that shaped it, is in
[AGENTS.md](AGENTS.md).

## Project layout

```
src/index.ts       Host half entry point: the apply/inject object and the public API
src/host/          Host half by concern: paths, services, lineage, logs, checkpoints,
                   sweep, wait, errors, report, purge, routes, tools
src/client.ts      Browser half: Session menu action, confirmation dialog, 9 dictionaries
src/dsh.d.ts       Ambient types for the Harness services and the browser module table
dist/              Compiled artifacts a profile loads (committed on purpose)
test/              Committed node:test suite: host fixtures, routes/tools, fake-browser client, build invariants
.github/workflows/ CI: typecheck, build + dist diff, full test suite on Linux, macOS and Windows
locale/*.json      Plugin Manager metadata, one file per language
cordis.patch.yml   The Loader patch that composes the bundle into a profile
tools/             Development helpers (ASAR reader, SVG rasterizer, wording table)
```

## Requirements

- DeepSeek Harness 0.2.x. The plugin reads everything through the Cordis context
  (`ctx.get(...)`), so a missing service degrades that one step instead of
  failing the load.
- Node 20.10+ to build and run the tests from source, and pnpm 10+ or npm. The
  bundled `dist/` needs neither at install time.

## Verification

```sh
pnpm run typecheck
pnpm test            # builds dist/ then runs node --test
```

The committed suite covers the shipped artifact shapes and metadata, path
encoding, configurable timeouts, the durable log and checkpoint removal,
lineage, the orphan sweep, the delete chain against disposable `DSH_HOME`
fixtures, the routes and four agent tools, and the compiled browser half under a
fake module table with a minimal React/DOM harness. Details are in
[CONTRIBUTING.md](CONTRIBUTING.md). GitHub Actions runs the same checks on
Linux, macOS and Windows, plus Node 20 on Linux to verify the declared minimum.
Rendered appearance in a real browser is still checked manually — the harness
exercises behaviour, not pixels.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the build, the commit-message
standard (Conventional Commits) and the verification the maintainers expect.

## Licence

[MIT](LICENSE) © 2026 Phạm Văn Định
