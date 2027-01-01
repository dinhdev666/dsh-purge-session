# AGENTS.md — working agreements for `@dinhdev666/dsh-purge-session`

This file is the working agreement for anyone — human or agent — changing this
repository. It records the constraints that are **not** obvious from the code,
and the ones that were learned the hard way. Read it before changing the
deletion order, the bundle identity, or the dialog.

## What this project is

A DeepSeek Harness plugin that permanently deletes one session **and every
subagent session it started**. The Harness ships **Archive** (a reversible hide
that keeps the log on disk) but no permanent delete, so this bundle implements
the deletion itself.

- Published at <https://github.com/dinhdev666/dsh-purge-session>, MIT licence,
  © 2026 Phạm Văn Định.
- Plugin Manager title: **DSH Purge Session** (the same string in every locale).
- Current release: **1.0.0**.

| Path | What it is |
|---|---|
| [`src/index.ts`](src/index.ts) | Host half entry point: the `apply`/`inject` object the Loader unwraps, and the re-exports of the public API. |
| [`src/host/`](src/host) | The Host half, split by concern: `paths.ts` (the on-disk contract), `services.ts` (the Cordis service lookups), `lineage.ts` (the descendant walk), `logs.ts` (the durable log: candidate scan, removal and re-sweeps), `checkpoints.ts` (the derived projection checkpoint and its domain-level removal), `sweep.ts` (the orphaned-checkpoint repair), `wait.ts` (the bounded waits and `DSH_PURGE_*` timeout settings), `errors.ts` (what a failure is, and the shared warning line), `report.ts` (what an operation answers), `purge.ts` (the deletion itself), `routes.ts` (the two exact `/api` routes), `tools.ts` (the four agent tools: `preview_purge`, `purge_session`, `purge_sessions`, `sweep_orphaned_checkpoints`). |
| [`src/client.ts`](src/client.ts) | Browser half: the Session context-menu action, the confirmation dialog, and the nine dictionaries. One file by necessity — see "TypeScript is the source". |
| [`src/dsh.d.ts`](src/dsh.d.ts) | Ambient types for the Harness services and the browser module table, because `@deepseek-ai/*` cannot be imported (see below). |
| `dist/*.js` | The compiled artifacts a profile loads. **Committed on purpose** and never edited by hand. |
| [`locale/*.json`](locale) | Plugin Manager metadata (`meta.title`, `meta.description`) for all nine languages. |
| `cordis.patch.yml` | The Loader patch that composes the bundle into a profile. |
| [`tools/`](tools) | `asar-node.ps1` (read Harness sources out of the installed ASAR), `render-svg.py` (SVG rasterizer), `dsh-session-wording.json` (the session terminology dumped from the shipped `ui-workspace` dictionary). |
| [`test/`](test) | Committed `node:test` suite and fake-browser harness; `pnpm test` builds `dist/` and runs it. |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | CI on Linux, macOS and Windows (Node 20 on Linux, Node 22 everywhere): install, typecheck, build, `dist/` drift check, full test suite. |

## The four identity invariants

These are coupled. Change one without the others and something breaks; do not
"tidy" them.

1. **The package name and the bundle entry name are the same string.**
   `package.json` declares `@dinhdev666/dsh-purge-session`, and
   `cordis.patch.yml` inserts the entry with that exact `name`. The entry name is
   the specifier the Loader resolves inside the profile *and* the key the Plugin
   Manager addresses the row by, so a mismatch is not cosmetic: the row becomes
   unaddressable (`{"code":"unaddressable"}` on disable/enable) because the
   profile has no module under the other name. `test/build.test.mjs` asserts the
   equality.
2. **`version` is `1.0.0`.** That is the plugin's first stable line; a change
   that alters the package name, the entry points or the on-disk contract the
   Host relies on is a major bump.
3. **Every `locale/*.json` carries `meta.title: "DSH Purge Session"`.** The
   Plugin Manager shows one brand in every language. Only `meta.description`
   and the UI strings in the client dictionaries are translated.
4. **`description` and `keywords` double as the GitHub listing.** The description
   is the repository description (≤350 characters, one sentence ending with a
   period, naming the Host and the operation) and is the same string in both
   places — `gh repo edit --description` must be given the `package.json` value
   verbatim. Each keyword must be usable verbatim as a GitHub topic:
   lower-case, hyphenated, ≤50 characters, at most 20 of them, no duplicates.
   Do not put prose in `keywords`.

The client module `id` in `src/client.ts` (`__ModuleLoader__.load({ id })`) is
opaque to the browser, but it is kept equal to the package name so one string
identifies the plugin everywhere.

## TypeScript is the source, `dist/` is the artifact

The project is written in TypeScript and compiled with the stock `tsc`. There is
no bundler, and the two halves have different output shapes, both of which are
load-bearing:

| Source | Output | Shape |
|---|---|---|
| `src/index.ts` | `dist/index.js` | ESM for Node, with the object default export |
| `src/host/*.ts` | `dist/host/*.js` | ESM for Node, imported by `dist/index.js` through relative specifiers |
| `src/client.ts` | `dist/client.js` | a **classic script**, with no `import`/`export` |

The Host half is split across `src/host/` for maintainability, and that split is
invisible to the host: `dist/index.js` is still the one entry point the Loader
resolves, and its relative imports (`./host/purge.js`) are ordinary ESM. The
client half cannot be split at all — it is concatenated into one classic script,
so anything it needs lives in that one file.

`tsconfig.json` sets `rootDir: src`, `outDir: dist`, `module: ESNext` and
`moduleDetection: auto`. That last option is what makes the client half safe:
`src/client.ts` has no top-level import or export, so TypeScript classifies it
as a script and emits it as one. That matters because
`@deepseek-ai/dsh-client-modules` serves every plugin client bundle as a single
concatenated script (`buildComboScript`) — a top-level `import` in
`dist/client.js` would not be a module boundary, it would be a syntax error in
the middle of the combined bundle. `test/build.test.mjs` asserts both shapes.

`types: ["node"]` is deliberately narrow, so `@types/react` is pulled in only by
`src/client.ts`'s explicit `import('react')` type reference rather than
globally. Because `lib` carries both `DOM` and the Node types, the Node and DOM
`setTimeout` declarations disagree on the handle type; `bounded()` holds its
deadline handle as `unknown` for that reason.

**`dist/` is committed because the plugin is installed from the repository URL,
and the package declares no lifecycle script on purpose.** pnpm refuses to
install a git-hosted dependency that has *any* build script unless the user
allowlisted it (`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`), and the Plugin Manager
surfaces that refusal as an install error. That gate is protocol-independent —
it applies to every install spec in "Installing from the URL" below. Verified:
with a `prepare` script the install fails inside a clean project; without it, the
same command installs the package and both entry points resolve. So there is no
`prepare`, no `postinstall`, and no `publishOnly` — the only scripts are `build`,
`typecheck` and `test`, which a user or contributor runs explicitly. `test` is
not a lifecycle hook: it runs `pnpm run build && node --test` only when invoked.

`.gitattributes` pins text to LF in both the repository and the working tree.
`tsc` always emits LF, so without that pin a CRLF checkout
(`core.autocrlf=true`, the Windows default) would make every rebuild rewrite
every line of `dist/` — a spurious whole-file diff. Rebuild and commit `dist/`
in the same commit as any `src/` change.

## The constraint that shapes everything

**A profile-installed bundle cannot resolve `@deepseek-ai/*`.**

The profile's `node_modules` holds only the profile's own bundles; the Harness
packages live in the ASAR installation and are not resolvable from the profile
project. Verified:

```powershell
node -e "console.log(require.resolve('@deepseek-ai/dsh-typert-protocol'))"
# -> MODULE_NOT_FOUND, resolved from the profile package.json scope
```

Consequences, all of which are load-bearing:

1. **The Host half imports nothing from Harness.** Every service is reached
   through the Cordis context the plugin is handed:
   `ctx.get('sessions')`, `ctx.get('workspaceRegistry')`,
   `ctx.get('sessionPersistence')`, `ctx.get('connection')`, `ctx.get('tools')`.
   Every access is optional by construction, so a profile that does not mount a
   service loses that one step instead of failing the load.
2. **The browser half may only use the browser's seeded module table** —
   `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `zod`,
   `@deepseek-ai/cordis`, `@deepseek-ai/dsh-client-store`,
   `@deepseek-ai/dsh-client-ui-slots`, `@deepseek-ai/dsh-client-ui-primitives`,
   `@deepseek-ai/dsh-client-ui-dockkit`. `react` and
   `@deepseek-ai/dsh-client-store` are seeded, so no `dsh.client.external`
   declaration is needed for them. A local `import` of a sibling file is **not**
   available: the client half is one concatenated script, so anything it needs
   lives in that one file.
3. **The Typert Remote path is not available.** A browser contribution must
   carry STRICT zod codecs, and `createTypertRemoteInfo` from
   `@deepseek-ai/dsh-typert-protocol` is not in the seed table. The plugin uses
   an **exact Fetch route** instead — the same shape
   `@deepseek-ai/dsh-deepseek-chat-import` uses for its upload route. Exact
   routes are owner-only: the shared `/api` handler answers 403 for every
   principal that is not the owner, which is why an unauthenticated probe of the
   route answers **401** and that is the proof the route is registered.

## Export shape (a real trap)

The Host half exports an **object**, not a bare function:

```ts
export const inject = ['connection', 'tools']
export function apply(ctx: DshContext): void { /* ... */ }
export default { inject, apply }
```

`export default apply` alone is **wrong**. The Loader's `unwrapExports` takes a
module's `default` export first, so the plugin collapses to a bare function and
the sibling `inject` export is discarded — `plugin.inject` is read from the
plugin OBJECT (`cordis/src/registry.ts`), so the declared service dependencies
would be silently lost. This was a real bug here; the fix is the object form, and
`test/build.test.mjs` asserts it.

## The menu action must use `ctx.contextMenus.register`

Do **not** contribute the menu row as a React element in the legacy
`sidebar.workspaces.session.menu.item` slot. A raw `<button>` inherits the
page's font size and has no icon slot, so it renders visibly larger than every
built-in item and without a glyph.

Contribute through `ctx.contextMenus.register({ target: 'session', ... })`
instead. The shared menu then renders it with the host's own `MenuItemButton`:
13px / 20px line-height, 6px gap, 34px min-height, the icon slot, and the
danger treatment. The built-in Session actions are registered exactly this way
in `@deepseek-ai/dsh-client-ui-workspace/src/client/index.ts`.

The icon reuses the host's own key: `icon: { key: 'workspace.delete' }`. That
key is already registered by ui-workspace with the trash glyph
(`IconTrashOutlineRegular`), and a keyed slot resolves by key
(`dsh-client-ui-renderer/src/client/scoped-slots.tsx`), so the glyph matches the
host's other delete affordances with no new registration.

## The confirmation dialog belongs in `shell.overlay`

Not inside the menu row. Two independent reasons, both verified in the shipped
code:

1. The shared menu surface is `position: relative; isolation: isolate` in the
   shipped frontend CSS, so it forms a stacking context — a `position: fixed`
   backdrop rendered inside it cannot escape it.
2. The menu unmounts its rows when it closes, so a dialog inside a row would be
   destroyed before the user could answer.

The shipped owner says the same thing in a comment
(`dsh-client-ui-workspace/src/client/index.ts`): "The surfaces the actions
raise live in the frame-wide layer: they must outlive the row menu the action
sat in."

The row and the dialog share state through a `defineStore` handle from
`@deepseek-ai/dsh-client-store`: the menu action raises the request through an
injected callback, the overlay entry reads it with `useStore`.

The dialog is hand-written markup because `@deepseek-ai/dsh-client-ui-primitives`
cannot be resolved by a profile bundle. It must therefore *reproduce* the host's
own modal, not merely look close. The anatomy and metrics below were measured in
the shipped stylesheet modules (`_1ytzq_`/`_1cz0t_`/`_1ulci_`), which are the
reference for any restyle. The asset file names are content-hashed and change
between Harness releases; locate them under the installed
`@deepseek-ai/dsh-web-frontend/dist/assets/` and package `*.module.css` files:

| Part | Host value |
|---|---|
| Stage | `position: fixed`, flex centre, `padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px` |
| Mask | `inset: var(--dsh-frame-chrome-top, 0px) 0 0`, `backdrop-filter: var(--dsw-mask-blur)`, fill `var(--dsw-alias-bg-mask-1)` |
| Surface | `background: var(--dsw-alias-bg-layer-2)`, `border: 0`, `border-radius: var(--dsw-radius-panel)`, `box-shadow: var(--dsw-elevation-prominent)`, `padding: 0 0 24px` |
| Width | `min(380px, 100%)`; a confirmation dialog `min(440px, 100%)`, `gap: 20px` |
| Header | `padding: 22px 14px 12px 24px`; title 16px/24px, weight 500; close button 28×28 |
| Description | `padding: 0 24px`; 14px/22px; `var(--dsw-alias-label-secondary)` |
| Body | `margin-top: 20px`, `padding: 0 24px` |
| Footer | `gap: 8px`, `justify-content: flex-end`, `padding: 0 24px` |
| Button | height 36px, `padding: 0 14px`, `min-width: 72px`, `border-radius: var(--dsw-radius-md)`, 14px/22px |
| Outline button | `box-shadow: inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3))`; disabled `opacity: .4` |

The destructive button follows `dsh-client-ui-workspace/src/client/rows/WorkspaceDialogs.tsx`:
an **outline** button that is error-coloured only while enabled
(`:not(:disabled) { color: var(--dsw-alias-state-error-primary) }`).

### A session with no title yet (a real trap)

The context-menu target carries the row's **raw** title:
`getTriggerProps({ kind: 'session', value: { sessionId: node.id, displayTitle: row.title } })`
in `dsh-client-ui-workspace/src/client/rows/Rows.tsx`. That is not the row's
label — the row paints `node.title || t('session.untitled')` (`displayTitle()` in
the same file). So an untitled session reaches this dialog with `displayTitle`
`undefined` or `''`, and `t('confirm.description', { title })` then rendered a
bare `“”`. Falling back to the session id (what ui-workspace's own archive
confirmation does: `…?.displayTitle ?? sessionId`) only moves the problem: it
puts a UUID inside the quotes, which names nothing the user can find in the
sidebar.

The dialog therefore has two description keys. A blank or whitespace-only title
selects `confirm.descriptionUntitled` — the same warning with no name to quote —
and the dialog adds a dimmed `confirm.id` line with the id in the code font,
ellipsised with an ellipsis, so the dialog still says *which* session is about to
go. A titled session shows the quoted name and no id line. Do not "simplify" this
by substituting the id into `{title}`; the id belongs in its own line, not in the
sentence.

Two more content rules the same review settled:

- `confirm.subagents.one` / `.other` replace the old `{count} … session(s)`. The
  host splits plurals the same way (`sessions.count.one/.other`), so one nested
  session never reads as "1 subagent session(s)". The chosen key is decided at
  render time from the count the preview answered.
- A Host answer with no `error` string must not surface an English placeholder.
  `error.unknown` is the translated sentence; the inline error shows it alone and
  the notice shows it alone, while a real host reason keeps the
  `notice.failed` `{message}` wrapper. `notice.partial.one` / `.other` list at
  most three surviving ids before `…`, because the count is the message.

### Every theme token you name must exist (a real trap)

The first version of this dialog used `--dsw-alias-bg-overlay` as its surface.
**That token does not exist** in the shipped stylesheet — the set has no
`bg-overlay` at all. An undefined `var()` in `background` is simply invalid, so
the dialog fell back to the browser's default white panel: correct-looking in
light theme, a white slab in dark theme. That is the "dialog theme is not in
sync with the DeepSeek Harness UI" report.

The surface token is `--dsw-alias-bg-layer-2`. Do not guess a token name: token
definitions live across the installed `@deepseek-ai/*` packages — the content-
hashed `dsh-web-frontend/dist/assets/*.css` shell, per-package
`src/client/*.module.css` files (for example `dsh-client-ui-primitives`), and a
few runtime values such as `--dsh-hairline-width`, which
`dsh-client-ui-theme/src/client/styles.ts` publishes from JavaScript. Grep the
installed packages for `--ds…:` definitions and confirm runtime tokens in the
theme source before naming a new one. In the 0.2.2-rc.5 install the frontend
asset was `index-B-Ft6Qw2.css` and the `--dsh-hairline-width` token was absent
from CSS because the theme script publishes it.

`test/client.test.mjs` guards the two known traps in the injected stylesheet:
the surface must use `--dsw-alias-bg-layer-2` and the removed
`--dsw-alias-bg-overlay` must not reappear. A new token still needs the manual
check against the installed assets.

### macOS: the desktop window is not a document

`-webkit-app-region` matters. On the desktop build the host makes the title bar
a drag region, so the overlay root sets `-webkit-app-region: no-drag` (the host's
own overlay does the equivalent under `html[data-platform='darwin']`) — without
it the dialog's buttons can drag the window instead of receiving the click.

### A `defineStore` handle has no actions (a real trap)

`defineStore(definition)` returns a **handle** — `{ spec, create }` — not live
state. The mutation functions exist only on the instance `create()` returns:

```js
const handle = createPurgeRequestStore()   // { spec, create }
const instance = handle.create()           // { actions, getSnapshot, subscribe, store, ... }
instance.actions.request({ sessionId })    // the only way to mutate
```

The slot registration takes the HANDLE and calls `create()` itself, so the menu
action must not reach for `handle.actions`. That is `undefined`, and the
resulting `TypeError` is thrown inside the menu registry's `select()`, which
catches everything and shows only the generic `contextMenu.failed` notice
("Could not complete the action. Try again."). The confirmation dialog never
opens, and nothing else is logged — this was a shipped bug in this plugin.

Share ONE instance by passing `{ ...handle, create: () => instance }`, exactly
as `dsh-client-ui-context-menu/src/client/index.ts` does for its menu store.
Never pass the bare handle to both the writer and the slot: the overlay would
mount its own second, permanently empty instance.

## Deletion must be complete

A purge removes every durable trace of the session:

| Trace | How |
|---|---|
| Durable log | every `<home>/sessions/<projectKey>/<id>/` directory found by scanning the projects, for every id spelling, re-swept after the dispose-time drain |
| Live memory entry | `ctx.sessions.flush(session)` then `ctx.sessions.detachEntered(entry)` — the store's own teardown path |
| Live agent entry | `ctx.agents.detachEntered(entry)` — the agent registry is keyed by session id and outlives the Session store entry |
| Workspace accounting | `workspace.detachSession(id)` on each accounting workspace |
| Archived set | `workspaceRegistry.unarchiveSession(id)` |
| Pinned set | `workspaceRegistry.unpinSession(id)` |
| Projection checkpoint | `ctx.sessionProjectionCache.table.delete(id)` — the owning domain — with a directory scan as the file fallback |
| Running work | `ctx.parallel('workspace/session-stop', { sessionId })`, plus `agent.cancel({ kind: 'disposed' })` and a bounded `whenIdle()` |
| Terminals | `ctx.get('terminals').list(agent)` then `terminals.kill(agent, snapshot.sessionId, 'session deleted')` (the shipped snapshot field is `sessionId`), before the agent entry goes |
| Every open window | the store's `session/disposed` edge, which `dsh-api-session-controller` turns into `api-session/removed`; a session with no live entry is announced directly |
| Subagent sessions | every descendant the session started, each purged with the full table above, deepest first |

### A session is the root of a tree (the cascade)

A subagent session is a session in its own right: it has its own log directory,
its own agent entry, its own terminals and its own projection checkpoint. The
Harness stops a subtree when work stops — `dsh-subagent/src/archive-admission.ts`
answers `workspace/session-stop` by cancelling every running descendant with
`cancel({ kind: 'parent' })` — but **nothing in the shipped tree deletes the
descendant sessions**. A purge that only removed the root left every child log on
disk, which is exactly the "I deleted the session but its agents are still
there" report.

So the purge stops the root's work first, then resolves the subtree and deletes
it **deepest-first**, each descendant getting the same nine steps. Three sources
are unioned, because each one alone is incomplete:

| Source | Why it is needed |
|---|---|
| Durable headers with `origin: 'subagent'` + `parentSession` | the only source that survives a restart and knows the real parent |
| `ctx.get('subagents').listDescendants(root)` | the live catalog, including children whose header is not readable yet |
| `ctx.get('sessionQuery').listSessions()` and the live Session store | sessions the Host still holds that no header explains |

Rules, all verified against the shipped code and the reference projects:

- **A child is `origin === 'subagent' && parentSession !== undefined`.** A fork
  records `parentSession` too, but keeps `isSeeded: true` and its own origin, so
  the `origin` check is what keeps a fork alive. This is the same rule
  `dsh-api-session-controller/src/client/sessions/lineage.ts` (`flattenLineage`)
  applies, and the same one the reference delete plugins use.
- **The walk is transitive and cycle-guarded.** `seen` is a `Set`, a child that
  points back at its parent terminates the walk instead of looping, and depth is
  capped at 32 so a hand-edited header cannot hang a delete.
- **Deepest-first.** A parent is never removed while a child still points at it,
  which keeps the lineage resolvable for anything reading it mid-purge.
- **A descendant that cannot be removed is reported, not swallowed.** It lands in
  `report.descendants` with `ok: false` and its error, the Host logs a warning,
  and the client's success notice becomes the `notice.partial.one/.other`
  variant naming the count. The root is still gone; the failure is visible.
- **An orphan is a child whose parent directory is already gone.** It is still
  found (the header names the parent id) and still deleted with the parent id.
  What is *not* deleted is a session nothing points at: with no reachable parent
  there is no root to purge it from, and guessing would delete sessions the user
  never asked about.
- **No opt-out.** A cascade is the only correct default; a flag would let a user
  believe a delete was complete when it was not.

The dialog asks the Host first: `POST /api/dsh-purge-session/preview?sessionId=…`
answers `{ ok, total, descendants: [{ id, depth }], exists, directories,
checkpoint, live, agent, workspaces, archived, pinned }`, and the confirmation
adds one line — "N subagent sessions started by this session will be deleted
with it. This cannot be undone." (`confirm.subagents.one/.other`) — only when
`total > 0`. The preview is an improvement, never a precondition: if the route is
missing or fails, the dialog simply shows no extra line and the purge still runs.
The root-trace fields are read-only: the preview never deletes, detaches or
mutates anything.

### The order is the whole fix

The shipped services write to disk **after** a session leaves the store. Two
independent `session/disposed` listeners do it
(`dsh-session-persistence-jsonl`'s `install()`, which drains buffered live
events through the still-open write handle, and
`dsh-session-projection-cache`'s `installWritePath()`, which writes a durable
checkpoint and then marks the session clean). So removing files before detaching
the session leaves both artifacts behind, and while the session stays resident
`dsh-session-query`'s `listSessions()` keeps merging it into the Session list —
which is the "it comes back after a reload" report.

The purge therefore runs, in this order. Before step 1 it stops the root's work
across every candidate id spelling (so a running root cannot spawn a child the
walk misses), resolves the subtree, then stops any newly discovered descendant
and re-walks until the family is stable; the descendants are purged
deepest-first, each one running the same nine steps, and the root runs them
last. `purgeOne` receives `alreadyStopped` from that pass so each session is
stopped once rather than again inside its own purge:

1. cancel the turn of every matching agent id spelling and await all of them
   idle (bounded, 15 s by default);
2. `archiveSession(id, { stopActivity: true })` **and** a direct
   `workspace/session-stop` dispatch — the archive call is the documented way to
   reach the waterfall, but an already-archived id short-circuits it before
   dispatching, and the waterfall is what removes the session's scheduled tasks.
   The archive/pin membership is snapshotted before this call and restored right
   after it, so a later failure cannot leave the session archived or unpinned;
3. close the agent's terminals, while the agent entry is still resolvable;
4. detach the live agent-registry entry;
5. flush, then detach the live entry;
6. drop the projection-cache row through its domain;
7. remove the log directories (repeating the sweep, because step 4's drain can
   re-create one);
8. for a detached live entry, keep re-checking for a bounded grace window
   (`drainGraceMs()`, in `drainSettleMs()` steps; defaults 1000 ms / 250 ms): sleep one settle, run
   `deleteSessionLog` again (which itself requires a clean pass), and drop the
   checkpoint again — the dispose-time log drain and cache write are not awaited
   by the store, so a slow disk can land them after the first sweep;
9. detach the workspace accounting, clear the archive/pin sets, and drop the
   registry's private header index. `unarchiveSession` and `unpinSession`
   failures are collected and reject the purge instead of being swallowed;

Step 8 is why the checkpoint is deleted more than once: the first pass clears
what was there, later passes clear what the dispose wrote. Doing step 9 last is
the other half of the "Ungrouped" fix — a failed removal must not leave a
half-deleted session detached from its group.

Failures in the removal itself are fatal, not warnings: a failed live detach,
agent-registry detach, checkpoint row/file removal, log removal, workspace
detach, or archive/pin cleanup makes the operation reject (after trying every
candidate) so the route or tool reports failure instead of a partial delete as
success. A session with no trace at all is still the only case that raises
`SESSION_NOT_FOUND`.

### The id has two spellings

DSH mints top-level sessions as `session-<uuid>` and subagent sessions as a
bare UUID. Older profiles and path-building plugins wrote either form, so every
lookup — the live store, the log scan, the checkpoint — tries both, and the
resolved header's own `id` is added to the candidate set.

### Every wait is bounded, and its timer is referenced

`bounded(work, ms)` races the work against a deadline so a stuck driver or a
wedged writer cannot hang a delete. That deadline timer must **not** be
`unref`'d: a purge can be the only work the process has in flight, and an
unref'd timer lets the event loop drain and the process exit in the middle of a
deletion that had already decided to proceed (observed as Node's "unsettled
top-level await" warning). `sleep()`'s timer is referenced for the same reason.

The waits are configurable per process through `DSH_PURGE_IDLE_TIMEOUT_MS`,
`DSH_PURGE_DRAIN_SETTLE_MS`, `DSH_PURGE_DRAIN_GRACE_MS` and
`DSH_PURGE_HEADER_TIMEOUT_MS` (finite, non-negative milliseconds; invalid values
fall back to the defaults). `readHeader` also bounds `persistence.open` and
`handle.close`, and attaches a late-close handler when an open resolves after
the timeout so a slow handle is not leaked. A grace of `0` disables the late
drain loop.

### Orphaned checkpoints are a separate, opt-in repair

A checkpoint whose session no longer exists is residue from an earlier
incomplete purge, and it still holds a copy of the conversation. It cannot be
removed automatically with confidence, because a checkpoint can legitimately
exist before its log directory does. `sweepOrphanedCheckpoints` is therefore a
separate exported operation behind the `sweep_orphaned_checkpoints` tool, and it
guards itself three ways: a live store entry is kept, a checkpoint newer than
24 hours is kept, and only an id with no log directory in any project is
removed. `dryRun` defaults to true. Both DSH id spellings and the transitional
`--<id>--` checkpoint name are treated as aliases of one identity, an invalid
`minAgeMs` is rejected, and a failed sessions-root or persistence listing stops
the sweep instead of deleting on an incomplete witness. Files for the same
canonical session id (for example the current `<id>.json` and the transitional
`--<id>--.json`) are grouped: the id is reported and removed once, only when
every row and file in the group was deleted successfully.

The projection checkpoint is a derived fold shortcut, so a leftover row is
inert — but it holds a copy of the folded conversation text, the title and the
turn outline, so a complete purge deletes it. The cache service exposes no
delete, so the row is dropped through the domain the service owns
(`ctx.get('sessionProjectionCache').table.delete(id)`), which is the only way
the in-memory table and the file go together; deleting the file alone leaves the
row resident and the next checkpoint re-publishes it. The file path is kept as a
fallback: `<home>/storages/session_projcache/sessions/<encodeSegment(id)>.json`,
the `per-record` layout of `dsh-storage-json` (`<root>/<table>/<key>.json`,
confirmed against `dsh-session-projection-cache`'s `defineDomain({ name:
'session_projcache', layout: 'per-record', tables: { sessions: ... } })`).

The log path is derived exactly as the shipped JSONL backend derives it
(`dsh-session-persistence-jsonl/src/format.ts`): `projectKey(cwd)` for the
project directory and `encodeSegment(id)` for the session directory. **Both
functions are duplicated in `src/host/paths.ts` on purpose** — the backend's
package cannot be imported. If the backend's encoding ever changes, this copy
must change with it.

### Find the directories by scanning, not by trusting the header

Deriving one path from the stored header is not enough: a session directory is
named after the `cwd` its log recorded, and that recorded `cwd` can differ from
the project directory the directory actually sits in (a session that moved, a
project key that changed). An `rm(dir, { force: true })` on the wrong path
succeeds silently, and the purge reports success while the log survives.

So the purge scans `<home>/sessions/*` and removes every `<project>/<id>`
directory it finds, plus the header-derived candidate. `stat` guards each
candidate (`force` also tolerates an absent path, which is why a bare `rm` cannot
tell anyone whether it removed anything). Anything left unremovable is an error,
not a success.

### "Already gone" is success, not failure

`SessionPersistence` has no delete API (it has create/open/stat/list) and the
`list()/stat()` pair rescans the filesystem, so removing the directory really
removes the session for every reader. But a second purge of the same id must not
become an error the user cannot get out of: when the log, the live entries, the
terminals, the accounting rows, the registry sets/indexes and the checkpoint are
all already absent, the route answers `200 { ok: true, alreadyAbsent: true }`
and still announces the removal, so the window drops a stale row. The route
emits `api-session/removed` in its `SessionNotFoundError` branch, and a root
that was already absent while only descendants were removed is announced from
`purgeSession`'s `alreadyAbsent` branch too. Only a truly unknown id is a
`SESSION_NOT_FOUND`. The orphan sweep also fails closed: an
unreadable sessions root or a failing persistence listing stops it before it
deletes anything.

### The Session list is disk ∪ memory — detach the entry, then announce

`@deepseek-ai/dsh-session-query`'s `listSessions` merges the persisted headers
with `ctx.sessions.list()` (the sessions the host still holds resident). That is
why the browser's list could keep showing a purged session, re-grouped under
"Chưa nhóm" by the accounting detach, and why a second attempt then failed on an
already-deleted log — the "it only moves the session to Ungrouped" report.

Removing the files is not enough on its own, and neither is assuming the store
has no unload path: the runtime `SessionStore` behind `ctx.sessions`
(`@deepseek-ai/dsh-session-store`) exposes `detachEntered(entry)` as a
TypeScript-private method that survives on the compiled prototype. It deletes
the entry, drops the module-private attachment, and emits `session/disposed`.
`dsh-session-manager-new` and `dsh-plugin-session-delete` both call it, and so
does this purge. The entered record is read from `ctx.sessions.store.get(id)`;
`store` is likewise a compiled private field (the public interface exposes only
`get`/`list`/`flush`). There is no `attachments` table on the service.

The removal is then announced through the shipped notification path, not a
client refresh:

1. The store's `session/disposed` edge reaches
   `dsh-api-session-controller`, which emits `api-session/removed` (a forwarded
   Remote event, declared in `dsh-api-remotes/src/remote-events.ts`).
2. The client's Session manager applies it: `handleSessionRemoved` →
   `recordMutation({ kind: 'remove' })`, so the row goes.

A session with no live entry (an already-purged id, or one this Host never had
resident) has nothing to dispose, so the purge emits `api-session/removed`
itself.

**Do not follow that with `sessions.refresh()`.** A pull re-reads the union
above and puts the row of a resident session straight back — the same symptom,
recreated by the fix.

## Language

The installed Harness ships **eight** locales — `zh`, `en`, `ja`, `es`, `fr`,
`de`, `ru`, `pt` (every shipped package's `locale/` directory carries exactly
that set) — and this profile adds `vi` through the third-party
`@dinhdev666/dsh-vi-pack` bundle. The plugin therefore ships **all nine**
dictionaries in `src/client.ts`, registers all nine under its namespace
`dshPurgeSession`, and ships `locale/<code>.json` metadata for the same nine.

Two different things are localized, and one deliberately is not:

- **`meta.title` is the brand and is identical in all nine files:**
  `DSH Purge Session`. The Plugin Manager must show one recognizable name.
- **`meta.description` and the UI strings are translated.** The wording follows
  the Harness's own terms for the same operations, so the menu reads as part of
  the product. The reference is the shipped `dsh-client-ui-workspace`
  dictionary, dumped to `tools/dsh-session-wording.json`:

| | Session | Archive session | Unarchive session | Confirm | Cancel |
|---|---|---|---|---|---|
| zh | 会话 | 归档会话 | 取消归档 | — | 取消 |
| en | session | Archive session | Unarchive session | — | Cancel |
| ja | セッション | セッションをアーカイブ | セッションのアーカイブを解除 | — | キャンセル |
| es | sesión | Sesión de archivo | Desarchivar sesión | — | Cancelar |
| fr | session | Séance d'archivage | Session de désarchivage | — | Annuler |
| de | Sitzung | Archivsitzung | Sitzung dearchivieren | — | Abbrechen |
| ru | сеанс | Архив сеанса | Разархивировать сеанс | — | Отмена |
| pt | sessão | Sessão de arquivamento | Desarquivar sessão | — | Cancelar |
| vi | phiên | Lưu trữ phiên | Bỏ lưu trữ phiên | Xác nhận xóa | Hủy |

Two rules the copy follows, in every language:

- **Session, never "conversation".** That is the Harness's term in every locale,
  and Vietnamese in particular says **phiên**, never *phiên chat*.
- **Deletion is irreversible in the copy**; it is not an archive. The dialog says
  what is deleted, not merely "Delete".

The `{title}` and `{message}` placeholders are kept exactly as the host's own
confirm dialogs use them, so a translator can move them freely.

### Re-dumping the reference table

`tools/dsh-session-wording.json` is a snapshot. After a Harness upgrade, refresh
it from the installed `dsh-client-ui-workspace` bundle, which declares its
dictionaries as `const <code>={` blocks right before
`ctx.locale.register(NS,{zh,en,ja,es,fr,de,ru,pt})`:

```js
const text = readFileSync(asarPathTo('@deepseek-ai/dsh-client-ui-workspace/lib/client.js'), 'utf8')
const codes = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']
for (const code of codes) {
  const at = text.indexOf('const ' + code + '={')
  // Take the balanced `{...}` literal from `at`, evaluate it, and keep the keys
  // this plugin's copy mirrors (menu.archiveSession, archive.confirm.*, ...).
}
```

Reading the ASAR from PowerShell needs `tools/asar-node.ps1`; the file itself is
not readable by a `node` from `PATH`.

## Icon conventions

The Plugin Manager draws the surrounding tile, so the SVG must not draw a
background. All shipped plugin icons share one root element:

```xml
<svg width="36" height="36" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
```

The house style is a gradient body plus a white stroked mark on top:

- gradient body — `#7AC2FF`/`#67C7FE`/`#86B8F5` → `#4A65E8`/`#3F77D8`/`#5269E1`,
  often with `fill-opacity="0.85"`;
- white mark — `#FFFFFF`, `stroke-width` 1.25–2.4, `stroke-linecap="round"`;
- cyan accent — `#45D9E7`/`#51CFDB`;
- no `<text>`, `<script>`, `<style>`, `<image>`, or `foreignObject`; gradient
  ids are unique and plugin-scoped.

`icon.svg` is a gradient trash can with three white ribs and a flat cyan
lid/handle. It deliberately does not reuse the old chat-bubble-plus-X motif: an
X reads as **Close**, and copying `@deepseek-ai/dsh-deepseek-chat-import`'s
bubble made two plugin rows look like the same feature. The trash-can subject
names permanent deletion, while the blue gradient, rounded 2.5-unit strokes and
transparent canvas keep it beside the shipped set. Judge an icon change at the
Plugin Manager's real sizes — 36 px inside a 48 px card and 30 px inside a 40 px
row — on both themes, then render it:

```powershell
python tools/render-svg.py icon.svg icon-preview.png
```

`tools/render-svg.py` is a small SVG-to-PNG rasterizer written for this
project, because the Harness ships no SVG rasterizer and the machine has no
`rsvg-convert`/`inkscape`/ImageMagick. Read the PNG before committing an icon.

## Platforms: Windows, macOS and Linux

Nothing in either half is Windows-specific, and this was checked rather than
assumed:

- **Home resolution** mirrors `@deepseek-ai/dsh-home-paths` exactly:
  `DSH_HOME` when set (a leading `~` or `~/` expanded against the OS home),
  otherwise `join(homedir(), '.dsh')`. Do **not** re-derive it from
  `process.env.HOME ?? process.env.USERPROFILE`: that is not what the Harness
  uses, and on macOS `DSH_HOME=~/somewhere` would resolve against the *current
  working directory* instead of the home directory — silently purging nothing.
- **Paths** come from `node:path` (`join`/`resolve`) and the duplicated
  `projectKey`/`encodeSegment` are pure string functions, so
  `/Users/me/dev/app` encodes exactly as the backend encodes it.
- **The lease never blocks the delete.** `dsh-session-persistence-jsonl`'s
  `lease.ts` holds a POSIX `flock` on `session.lock` (Windows: a named
  semaphore) — "never a file lock or handle, so readers, searches, and directory
  removal proceed freely while the lock is held". On macOS the lock file lives
  *inside* the session directory that the purge removes.
- **No OS restriction and one build step**: `package.json` has `type: module`,
  plain `exports`, no `os`/`cpu` fields, and no bundler — one `tsc` run produces
  both artifacts, so macOS, Linux and Windows build identically. The compiled
  artifacts ship in the repository, so installing from the URL needs no build at
  all.
- The browser half is platform-independent, except for the one desktop-window
  rule noted above (`-webkit-app-region: no-drag`).

## Reading the Harness sources

The Harness is installed inside an ASAR archive. Native `ls`/`cat`/`grep` and a
Node from `PATH` **cannot** read it. Use the file-read tool with absolute ASAR
paths, or the ASAR-aware helper:

```powershell
$js = @'
const fs = require("node:fs");
const path = require("node:path");
const nm = path.resolve(process.env.DSH_INSTALL_DIR, "..");
// ... read under nm
process.exit(0);
'@
& ".\tools\asar-node.ps1" -Script $js
```

Always end the script with `process.exit(0);` — the Electron host does not
close on its own and the call will hang.

Useful paths:

- Services and their exact methods: `cordis_inspect_query` with
  `Service.listService`.
- Live slots: `cordis_inspect_query` with `Slots.listSubTree`.
- Live tools: `cordis_inspect_query` with `Tool.listTools`.
- The installed packages: `<install dir>\node_modules\@deepseek-ai\<pkg>\src\`.
- The built browser bundle and CSS:
  `<install dir>\node_modules\@deepseek-ai\dsh-web-frontend\dist\assets\`.

## Verification

Before calling a change done:

1. `pnpm run build`, and keep `dist/` in the same commit as `src/`.
2. `plugin_manager install_bundle` the workspace directory, then toggle the row
   off and on (`set_plugin`) so a changed module is actually reloaded — the
   bundle is a link to this directory, so the file changes but a running module
   does not. A successful toggle also proves the entry name still resolves.
3. Confirm the route is registered by probing it; an unauthenticated probe
   answers **401**, which is the owner gate doing its job.
4. Exercise the deletion against a **disposable fixture**: write a real session
   log under `<home>/sessions/<projectKey>/<id>/session.v4.jsonl.zstd` (zstd
   frame, header line `{"type":"session","version":4,...}`), add the id to a
   workspace's `sessionIds`, purge it, and check that the log directory, the
   workspace entry, the archived and pinned sets, and the projection checkpoint
   are all gone. Repeat with a child session whose header carries
   `origin: "subagent"` and `parentSession`, and check the child's directory is
   gone too while a seeded fork's survives.
5. Confirm no other session was touched: compare the session-log directory
   count and every workspace's `sessionIds` count before and after.

Rendered appearance in the browser is **not** verified by these steps — this
project has no browser control. Say so rather than claiming a visual check.

### The committed test suite and CI

`pnpm test` runs `pnpm run build && node --test`. The files under `test/` load
the **compiled** artifacts and drive real temporary directories under a
throwaway `DSH_HOME`; nothing touches a user profile. They replace the old
out-of-repo `%TEMP%\dshpurge-verify\` harnesses, which are not available here.

- `test/build.test.mjs` checks the shipped shapes, the identity invariants and
  the language coverage: `dist/index.js` is ESM with the object default export,
  `dist/client.js` is a classic script with no module syntax, the manifest's
  name/version/author/licence/repository/description/keywords are correct, the
  bundle entry name equals the package name, no install-time lifecycle script
  exists, and `locale/` covers exactly the nine languages with the brand title
  and no "phiên chat".
- `test/paths.test.mjs`, `wait.test.mjs`, `logs.test.mjs`,
  `checkpoints.test.mjs`, `lineage.test.mjs` and `sweep.test.mjs` cover the
  encoding vectors, timeout defaults/overrides/validation, log sweeps/retries
  and failure reasons, checkpoint rows + files and failure propagation, the
  descendant walk (forks excluded, cycles/depth capped), and the orphan sweep's
  age/live/log/legacy-alias/grouping/fail-closed guards.
- `test/purge.test.mjs`, `routes-tools.test.mjs` and `helpers.mjs` import
  `dist/index.js` and the host modules, then exercise the whole delete chain:
  terminal close (including the real `sessionId` snapshot field and `kill`
  returning `false`), flush/detach order and hard failure, the store-delete
  fallback, checkpoint/workspace failures, late dispose-time log and checkpoint
  writes, the cascade leaving forks/bystanders intact, stop-session across id
  spellings, stopping the root before the walk, bounded header reads, archive/pin
  restoration on failure, routes, and the four tools.
- `test/client.test.mjs` plus `browser-harness.mjs` load `dist/client.js`
  through `window.__ModuleLoader__.load` with a minimal React hooks renderer,
  fake DOM and `defineStore`, then drive the menu action, preview, confirm,
  partial/network/blank failures, double-click guard, Escape/Cancel/backdrop,
  focus restoration, scroll lock, busy focus trap, request timeouts,
  `aria-busy`, all nine dictionaries and the CSS token traps.

CI lives in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) and runs
`pnpm install --frozen-lockfile`, `pnpm run typecheck`, `pnpm run build`,
`git diff --exit-code -- dist` and `pnpm test` on `ubuntu-latest`,
`macos-latest` and `windows-latest` (Node 20 on `ubuntu-latest` plus Node 22 on
all three). Keep `dist/` rebuilt in every commit that changes `src/`, or the
drift check fails.

### A real-home smoke check, still without touching a user session

The committed suite stubs the framework. To exercise the real `DSH_HOME` — the
actual `storages` layout, the actual encoding — without deleting anything the
user owns, write a disposable fixture under a project key nothing else uses in
a temporary home and purge it with a bare context:

```js
const mod = await import('file:///D:/DevSpace/dsh-purge-session/dist/index.js')
const report = await mod.purgeSession({ logger: { warn: console.log }, get: () => undefined }, 'session-purge-selftest-0001')
```

Create `<home>/sessions/--D-DevSpace-purge-selftest--/<id>/session.v4.jsonl.zstd`
and `<home>/storages/session_projcache/sessions/<id>.json` first, then assert
both are gone, that `report.checkpointRemoved` is true, that
`api-session/removed` was emitted, and that a second purge reports
`SESSION_NOT_FOUND` (which the route turns into `alreadyAbsent: true`). Run the
same script against `sweepOrphanedCheckpoints` with `dryRun: true` to see what
the sweep would remove from the real home before it removes anything.

Delete the temporary fixture home after a run. The repository's own tests do
not require a real profile; `pnpm test` is the acceptance gate.

### Installing from the URL

The published artifact is the acceptance test for the install path:

```sh
mkdir /tmp/installtest && cd /tmp/installtest
pnpm init
pnpm add https://github.com/dinhdev666/dsh-purge-session
```

It must resolve to `@dinhdev666/dsh-purge-session@1.0.0` with `dist/index.js`,
`dist/client.js`, nine `locale/*.json` files, `LICENSE` and
`CONTRIBUTING.md` — with no build-script approval prompt, because the package
declares no lifecycle script.

The repository is public, so HTTPS needs no credentials. The Plugin Manager's own
spec classifier accepts every form below: `@deepseek-ai/dsh-plugin-manager`'s
`install-spec` recognises a shorthand (`/^(?:github|gitlab|bitbucket|gist):/i`),
a git URL (`/^git(?:\+[a-z]+)?:\/\/|^git@[^:]+:/i`) and a hosted repository URL
(`/^https?:\/\/[^/]+\/[^/]+\/[^/#]+(?:\.git)?(?:#.*)?$/i`) — the last is what a
plain `https://github.com/<owner>/<repo>` is. Each spec was then verified to
install the same package with pnpm. Keep the README table and this list in step:

| Spec | Note |
|---|---|
| `https://github.com/dinhdev666/dsh-purge-session` | Shortest; no `.git` suffix needed |
| `https://github.com/dinhdev666/dsh-purge-session.git` | With the suffix `git clone` prints |
| `git+https://github.com/dinhdev666/dsh-purge-session.git` | Explicit git-over-HTTPS |
| `github:dinhdev666/dsh-purge-session` | The DSH shorthand; the form the Plugin Manager field takes |
| `dinhdev666/dsh-purge-session` | Bare GitHub shorthand pnpm also resolves |
| `git+ssh://git@github.com/dinhdev666/dsh-purge-session.git` | For a private fork or an SSH-authenticated machine |
| ~~`git@github.com:dinhdev666/dsh-purge-session.git`~~ | **Rejected:** scp-style is valid for `git clone` but pnpm answers `ERR_PNPM_UNSUPPORTED_PROTOCOL` |

## Release

The published version is the `version` field and nothing else; there is no
version string in either artifact. To cut a release:

1. bump `version` (`major` for the identity invariants above, `minor` for a new
   user-visible capability, `patch` for a fix),
2. rebuild `dist/` with `pnpm run build`,
3. run `pnpm run typecheck` and `pnpm test` (CI runs the same on three OSes),
4. commit with a `release` scope, for example:

```
release: 1.0.1
```

A `release` commit contains only the version bump and the rebuilt artifacts, so
it can be tagged directly. Anything a user must act on — a rename, a moved entry
point, a changed file layout — belongs in the commit body and, if it needs
explaining, in `README.md`.

Changelog entries live in the release commit body rather than in a separate
file: the commit history is the changelog, and a second list would only drift
from it.
