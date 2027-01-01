# Contributing to DSH Purge Session

Thanks for taking the time to improve this plugin. This document is the contract
for a change: how to build it, what the repository's identity invariants are, how
to verify a change, and how to write the commit message the maintainers expect.

- [Getting set up](#getting-set-up)
- [Project layout](#project-layout)
- [Identity invariants](#identity-invariants)
- [Making a change](#making-a-change)
- [Verification](#verification)
- [Commit message standard](#commit-message-standard)
- [Pull requests](#pull-requests)

## Getting set up

The plugin is plain TypeScript compiled with `tsc`. There is no bundler and no
framework: the Host half is ES modules for Node, and the browser half is a
classic script for the Web GUI.

```sh
git clone https://github.com/dinhdev666/dsh-purge-session.git
cd dsh-purge-session
pnpm install
pnpm run build        # tsc -p tsconfig.json -> dist/
pnpm run typecheck    # tsc -p tsconfig.json --noEmit
pnpm test             # builds dist/ then runs node --test on the committed suite
```

There is deliberately **no `prepare` script**. pnpm refuses to install a
git-hosted dependency that declares any build script unless the user has added
it to `allowBuilds`, and the Plugin Manager reports that refusal as an install
error — so a `prepare` here would break `dsh plugin add <repo url>`. The
committed `dist/` is what makes an install build-free; run `pnpm run build`
yourself before committing a `src/` change.

Requirements:

- Node.js **20.10 or newer** (Node 24 is what the plugin is developed against);
- pnpm 10 or newer, or npm — the repository has no pnpm-specific workspace
  features.

## Project layout

| Path | What it is |
|---|---|
| [`src/index.ts`](src/index.ts) | Host half entry point: the `apply`/`inject` object and the public API re-exports. |
| [`src/host/`](src/host) | Host half by concern: `paths.ts` (the on-disk contract), `services.ts` (the Cordis service lookups), `lineage.ts` (the descendant walk), `logs.ts` (the durable log), `checkpoints.ts` (the derived projection checkpoint), `sweep.ts` (the orphaned-checkpoint repair), `wait.ts` (the bounded waits and timeout environment settings), `errors.ts` (what a failure is, and the shared warning line), `report.ts` (what an operation answers), `purge.ts` (the deletion itself), `routes.ts` (the two exact `/api` routes), `tools.ts` (the four agent tools). |
| [`src/client.ts`](src/client.ts) | Browser half: the Session context-menu action, the confirmation dialog, and the nine dictionaries. One file by necessity — the host concatenates it into a single classic script. |
| [`src/dsh.d.ts`](src/dsh.d.ts) | Ambient types for the Host services and the browser module-loader surface. |
| `dist/` | **Generated.** The shipped artifacts. Never edit these by hand. |
| [`test/`](test) | The committed `node:test` suite: host fixtures, routes/tools, a fake-browser client harness and build-invariant checks. |
| [`.github/workflows/`](.github/workflows) | GitHub Actions CI: typecheck, build with a `dist/` drift check, and the full suite on Linux, macOS and Windows. |
| [`locale/`](locale) | Plugin Manager metadata (`meta.title`, `meta.description`), one file per language. |
| [`cordis.patch.yml`](cordis.patch.yml) | The Loader patch that composes the bundle into a profile. |
| [`tools/`](tools) | Development helpers: `asar-node.ps1` reads Harness sources out of the installed ASAR, `render-svg.py` rasterizes `icon.svg`, `dsh-session-wording.json` is the session terminology dumped from the shipped `ui-workspace` dictionary. |
| [`AGENTS.md`](AGENTS.md) | The working agreements: non-obvious constraints and the reasoning behind each design decision. Read it before changing the deletion order. |

## Identity invariants

These four facts are coupled. Change one without the others and something breaks;
do not "tidy" them.

1. **The package name is `@dinhdev666/dsh-purge-session`**, and the bundle entry
   name in `cordis.patch.yml` must be **exactly the same string**. The entry
   name is the specifier the Loader resolves inside the profile and the key the
   Plugin Manager addresses the row by; a mismatch makes the row unaddressable.
   `test/build.test.mjs` asserts the equality.
2. **`version` is `1.0.0`.** That is the first stable line; a change that alters
   the package name, the entry points, or the on-disk contract the Host relies on
   is a major bump.
3. **Every `locale/*.json` has `meta.title: "DSH Purge Session"`** — the
   plugin's own name, identical in all nine languages, so the Plugin Manager
   shows one recognizable brand. Only `meta.description` and the UI strings in
   `src/client.ts` are translated.
4. **`description` and `keywords` are also the GitHub listing.** The description
   is the repository's description (≤350 characters) and each keyword is meant to
   be usable verbatim as a GitHub topic: lower-case, hyphenated, ≤50 characters,
   ≤20 of them.

## Making a change

1. Read [`AGENTS.md`](AGENTS.md). It documents the traps — the export shape, the
   package/entry-name coupling, the two id spellings, the dispose-time writes
   that make the deletion order load-bearing, the dialog's theme tokens — that
   are expensive to rediscover.
2. Change `src/`, never `dist/`.
3. Run `pnpm run build`.
4. Run the verification below.
5. Keep the change focused: one logical change per commit.

### `dist/` is committed on purpose

The plugin is installed straight from the repository URL, and a `prepare` script
would make pnpm refuse the install. Committing `dist/` is what makes
`plugin_manager install_bundle` work with no build step and no approval prompt.
**Rebuild and commit `dist/` in the same commit as any `src/` change.**

[`.gitattributes`](.gitattributes) pins every text file to LF, which `tsc`
already emits. With a CRLF checkout (the default on Windows with
`core.autocrlf=true`) a rebuild would otherwise rewrite every line of `dist/` and
produce a spurious whole-file diff. Do not fight it — leave the attribute alone,
and if `git status` shows a `dist/` diff you did not ask for, check the line
endings before committing.

### Deletion changes are risky

A purge touches the user's real data. If you change the deletion order, the id
handling, or the projection-cache path, extend the host tests first and make them
fail, then fix the code. `AGENTS.md` explains which step exists for which reason.

## Verification

The repository has no browser control, so visual checks are manual. Everything
else is automated by the committed suite and by GitHub Actions.

```sh
pnpm run typecheck
pnpm test            # pnpm run build && node --test
```

`pnpm test` builds `dist/` first and then runs the tests against the **compiled**
artifacts, so a stale build is caught rather than hidden. The suite uses only
Node's built-in test runner and temporary `DSH_HOME` fixtures; it never touches
your real profile.

| File | What it proves |
|---|---|
| `test/build.test.mjs` | Package/API/identity invariants: object-shaped ESM default export, classic-script client, manifest identity/scripts/keywords, `dist/` module shapes, nine locale files with one brand title. |
| `test/paths.test.mjs`, `test/wait.test.mjs`, `test/logs.test.mjs`, `test/checkpoints.test.mjs`, `test/lineage.test.mjs`, `test/sweep.test.mjs` | Path encoding, timeout defaults/overrides/validation, log sweeps/retries, checkpoint row+file removal, family resolution deepest-first with cycle/depth guards, and the orphan sweep's age/live/log/grouping/fail-closed guards. |
| `test/purge.test.mjs`, `test/routes-tools.test.mjs` | The delete chain end to end against disposable `DSH_HOME` fixtures: terminal close, flush/detach order and failures, bounded header reads, late dispose-time writes, workspace/archive/pin cleanup and restoration on failure, cascade re-walking, fork/bystander preservation, routes, `preview_purge`, `purge_session`, `purge_sessions`, `sweep_orphaned_checkpoints`. |
| `test/client.test.mjs` (+ `test/browser-harness.mjs`) | The compiled browser half under a fake module table, minimal React hooks and fake DOM: menu contribution, dialog anatomy/focus/scroll lock, preview/confirm routes, request timeouts, nine dictionaries, partial/network/blank errors, single-submit guard, Escape/Cancel/backdrop. |

The CI workflow in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs
`pnpm install --frozen-lockfile`, `pnpm run typecheck`, `pnpm run build`,
`git diff --exit-code -- dist` and `pnpm test` on `ubuntu-latest` (Node 20 and
22), `macos-latest` (Node 22) and `windows-latest` (Node 22). A `dist/` change
without a matching `src/` rebuild fails the workflow.

If you install the plugin into a profile, reload it (disable and re-enable the
row in the Plugin Manager) before testing — the bundle is a link to the working
copy, so the files change but a running module does not.

## Commit message standard

This repository follows **[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/)**.
Every commit subject must match:

```
<type>(<scope>): <subject>

[optional body]

[optional footer(s)]
```

### Type

Use one of these; anything else is rejected by review.

| Type | Use it for |
|---|---|
| `feat` | A new user-visible capability (a new menu action, tool, or option). |
| `fix` | A bug fix — anything that made a delete incomplete, a row reappear, or a dialog misbehave. |
| `refactor` | A change that neither fixes a bug nor adds a feature. |
| `perf` | A change that only improves speed or reduces work. |
| `docs` | Documentation only (`README.md`, `AGENTS.md`, `CONTRIBUTING.md`, comments). |
| `build` | The build system or dependencies (`package.json`, `tsconfig.json`, `dist/`). |
| `ci` | Continuous-integration configuration. |
| `test` | Adding or fixing tests outside a `fix`. |
| `chore` | Maintenance that fits none of the above. |
| `style` | Formatting only, with no change in behaviour. |

### Scope

The scope names the part of the plugin that changed. Use one of:

| Scope | Area |
|---|---|
| `host` | `src/index.ts` and `src/host/` — the purge route, the tools, and the deletion itself. |
| `client` | `src/client.ts` — the menu action and the confirmation dialog. |
| `i18n` | `src/client.ts` dictionaries and `locale/*.json`. |
| `build` | `tsconfig.json`, `package.json` scripts, `dist/` layout. |
| `docs` | Documentation files. |
| `repo` | Repository metadata (licence, contributing guide, package identity, topics). |
| `release` | A version bump and its changelog. |

Omit the scope only when the change genuinely spans the whole project.

### Subject

- Imperative mood, as if the commit completes the sentence “If applied, this
  commit will …”: **add**, **fix**, **remove** — not *added* or *adds*.
- Lower-case first letter; no trailing period.
- At most 72 characters for the whole subject line, including the type and scope.
- Say what changed, not which file changed: `fix(host): drop the cached
  checkpoint through its domain`, not `fix(host): edit index.ts`.

### Body and footers

- Wrap the body at 72 columns.
- Explain **why**, not just what. The diff already shows what changed; the body
  is where the trap and its evidence belong.
- A breaking change carries a `BREAKING CHANGE:` footer or a `!` after the type
  (`feat(host)!: …`), and the body must state what callers must do.
- Reference issues with `Closes #12` or `Refs #12` in a footer.

### Examples

```
feat(host): sweep orphaned projection checkpoints
fix(host): detach the live entry before removing its log
fix(i18n): say "Xóa phiên", not "Xóa phiên chat"
docs: record why the dispose-time writes drive the delete order
build: compile the plugin from TypeScript into dist/
docs(repo): add the MIT licence and this contributing guide
```

A multi-line example:

```
fix(host): re-sweep the log after the store's dispose drain

The JSONL backend drains its buffered events on `session/disposed`
through the still-open write handle, which re-creates the session
directory this purge removed a moment earlier. Give the drain one
bounded settle and sweep again, then drop the projection checkpoint a
second time because the cache writes its row on the same edge.

Closes #2
```

## Pull requests

1. Fork, branch from `main`, and name the branch after the change
   (`fix/host-detach-live-entry`, `feat/i18n-all-locales`).
2. Keep `dist/` in sync with `src/` in the same commit.
3. Run the verification above and paste the failing-then-passing evidence for a
   deletion change.
4. Fill in what changed, why, and how you verified it.
5. Do not force-push over a review; add follow-up commits.

The maintainers merge with the same standard, so a pull request whose commits
already follow it can be merged without rewriting history.
