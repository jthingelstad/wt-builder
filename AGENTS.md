# AGENTS.md

`CLAUDE.md` is a symlink to this file — Claude Code and Codex read the same
instructions. Do not fork them.

## What this is

WT Builder is the authoring application for *The Weekly Thing*. One editor, one
live issue, nine years of a Shortcuts workflow being retired into it.

It also makes *Another Thing*, the podcast: a second product in the same
service since 2026-10-11, with its own documents, screens and send leg
(`docs/decisions.md`, "Another Thing is a second product"). An outline, a
card to record from, and a send to another.thingelstad.com. It shares the
shell (log, revisions, time spent, send guards, the GitHub client) and
nothing else: podcast code never touches an issue.

**It publishes The Weekly Thing.** WT350 (2026-09-20) and WT351 (2026-09-26)
were built and sent end to end here — website, Buttondown, podcast, and archive —
and it is still being built while it is used: Jamie edits a live issue while an
agent watches and fixes (see *Live sessions* below). Not prototyping. There is
no prototype: it was deleted once the design was implemented, because it used a
superseded data model and kept being mistaken for the specification.

## Read these, in this order

1. **`docs/interface-spec.md`** — **the interface authority.** Every screen,
   every token, and the alternatives that were tried and rejected. If you are
   about to write client code, read this first. It is the shortest path, not a
   detour.
2. **`docs/status.md`** — what is actually built, what is half-built, and what
   has never been run against a real service.
3. `docs/item-model.md` — the canonical issue and item shape.
4. `docs/rendering-contracts.md` — what each edition must contain.
5. `docs/decisions.md` — the decisions that are invisible in the code.
6. `fixtures/representative-issue.json` — the fixture everything renders from.

## Stack

TypeScript throughout. Preact + Vite client, a thin Node service — every
credential is server-side — and SQLite via `better-sqlite3`. Each issue is
**one JSON document per row** with a few derived columns, not a normalized item
schema: the issue is a tree, and normalizing it means reassembling it on every
read. `schema_version` on the document carries migrations.

| Path | What it is |
|---|---|
| `src/shared/` | Types, dates, renderers. Runs on both sides. |
| `src/shared/render/plan.ts` | Ordering, window filtering, channel filtering, Journal grouping — planned once so the editions cannot drift. |
| `src/server/` | The service. Holds every credential; nothing here reaches the browser. |
| `src/server/archive-trigger.ts` | The prepared archive cutover: nudge by default, bus only after Jamie verifies a real workflow and arrival receipt. An archive command needs acknowledgement; reader-facing sends keep optional announcements. |
| `src/client/` | Preact. Talks only to `/api`. |
| `src/server/podcast/`, `src/client/podcast/`, `src/shared/podcast/` | Another Thing: routes, mastering, transcription, verify; the episode pages and the card; the contract with another.thingelstad.com. |
| `fixtures/expected/` | What the three editions must render to. The tests hold them. |

```sh
npm install
npm test
npm run typecheck
npm run dev       # service on :4317, client on :5317
npm run build     # typecheck + vite build into dist/
npm run test:e2e  # browser tests, WebKit (Safari) + Chromium, offline
```

Both suites run offline. vitest sets `WT_BUILDER_OFFLINE=1` itself
(`vite.config.ts`), so `npm test` never reads `.env`, even on otto where
`npm run deploy` runs it; a test that needs a service stubs `fetch`.
Offline also refuses the live `data/wt-builder.db`: a test (or an offline
server) must set `WT_BUILDER_DB` to a throwaway path, or it will not start.

The browser tests (`tests/e2e/`) run the real server with
`WT_BUILDER_OFFLINE=1` — no `.env`, no credentials, AWS pointed at nothing —
against a throwaway database seeded from the representative issue, and they
build the client into `tmp/e2e/dist` and serve it from there
(`WT_BUILDER_DIST`), never into the `dist/` the live service serves. Anything
typed, dragged, or clicked is asserted by what the server saved. Jamie edits
in Safari, so WebKit is the first project; a contenteditable change is not
done until it passes there. Never test by typing into the live service.
CI runs both suites: the browser suite as its own job after the unit tests,
on Chromium and WebKit.
`WT_BUILDER_E2E_PORT` chooses an unused test port in a second worktree;
the default is 4399. Never stop another checkout's server to run the suite.

### Dependency audit

CI's last step in the `test` job is `npm run audit:ci` (`scripts/audit.ts`),
and it fails the build. Until 2026-12-24 it was `npm audit` under
`continue-on-error`, which failed quietly on every run. Now:

- Any advisory `npm audit` reports, at any severity, fails unless
  `scripts/audit-exceptions.json` names it.
- Fix first: bump the dependency, or pin the fixed version of a transitive
  one in `overrides` in `package.json`. `npm audit fix --force` is not the
  fix: on 2026-12-24 it offered to downgrade `@preact/preset-vite` to 2.9.4.
- An exception is the last resort, when no fixed version exists or it breaks
  the build. Each one is an object with `ghsa` (the GHSA id), `package`,
  `reason` (why it is tolerated here) and `removeWhen` (the fixed version that
  lets it go). It covers that id in that package only. Keep the list short.
  The list is empty today.
- The step also fails on an exception that matches nothing any more (the fix
  shipped: delete the line), on a malformed exception, and when the registry
  gives no report in three tries (re-run the job).

The three `overrides` are that kind of fix: `domutils` 4.1.2, `css-select`
7.0.0 and `css-what` 8.1.0, the same pins Jamie's other repos carry. They
reach the build only through `@preact/preset-vite` → `vite-prerender-plugin`
→ `node-html-parser` 6 → `css-select` 5 (dev dependencies; the app does not
prerender), and they close six domutils advisories (GHSA-42h4-gpjh-8xhf,
high, fixed in 4.1.0) and three css-what ones (GHSA-4x64-245j-54h4, fixed in
8.1.0). Remove them when `vite-prerender-plugin` depends on
`node-html-parser` 9.0.20 or later, which asks for `css-select` ^7 itself:
delete the block, `npm install`, and `npm run audit:ci` says whether it held.
To try the script against a saved report:
`npm run audit:ci -- --report fixtures/npm-audit-2026-12-24.json` (exits 1).

The renderers are the part with a real specification. Change one and `npm test`
says immediately whether the editions still match `fixtures/expected/`. If a
change is *meant* to alter an edition, update the expected file in the same
commit and say why in the message.

## Running it for real

The service binds loopback and is reached over the tailnet at
**https://otto.tail09aaf9.ts.net:10001/**.

```sh
npm run deploy                                      # test, build, then restart
tail -f ~/Library/Logs/wt-builder/wt-builder.log    # logs (stdout)
tail -f ~/Library/Logs/wt-builder/wt-builder.err    # errors, [edge] refusals, [process] (stderr)
npm run watch -- wt352                              # an issue, live
```

`npm run deploy` is the only way to restart after a change: `npm test`, then
`npm run build` (typecheck + `dist/`), and only if both pass
`scripts/restart-service.ts`, which runs
`launchctl kickstart -k gui/$(id -u)/com.thingelstad.wt-builder` and waits up to
30 seconds for a new PID listening on a TCP port. A bare kickstart puts untested
code in front of Jamie, and its 0 proves nothing: on 2026-11-03 it returned 0
with the job stuck in `spawn failed` (exit 78). When the deploy fails at this
step the service is down; the script prints what launchd reports and the repair,
and repairs nothing itself.

**Live sessions.** When Jamie builds an issue with an agent watching, arm
`npm run watch` first (under a monitor): it prints one line per event, sync
change, status change, send or verify leg, and service log line for that one
issue. Fix what breaks as it happens, one commit per fix, and `npm run deploy`
each time. Test in `npm run test:e2e`, never by typing into the live
service.

Server code does not hot-reload under launchd. After changing anything in
`src/server/`, `npm run deploy` — otherwise the client has the new interface and
the old data, which looks exactly like a rendering bug.

**MCP.** `/mcp` is a read-only MCP server over the same issues
(`src/server/mcp.ts`, `docs/service-contracts.md`): an agent reads the pills,
the text, and the editions, and suggests in its own conversation. Claude Code
has it at user scope as `wt-builder` (`claude mcp add --scope user --transport
http wt-builder http://127.0.0.1:4317/mcp`). A tool reads only through
`readRoute`, which runs GET routes read-only; keep it that way until writes
have their own plan (`docs/mcp-plan.md`, *Later*). Every call is an `[mcp]`
line in the service log, so `npm run watch` shows an agent reading the issue.
Bump `MCP_VERSION` when a tool changes.

**Riding along.** The MCP is how an agent follows Jamie's writing; the watcher
is for catching WT Builder bugs. Hold the `cursor` and poll `get_status
since=<cursor>` (the `ride_along` prompt sets out the loop); if the watcher is
the wake-up signal, arm it with `| grep --line-buffered -v '\[mcp\]'` or every
MCP read wakes the agent. Read an item once `changes` marks it `settled`, never
the unsettled `focus` (a half-sentence reads as "cut off"). The MCP
renders the editions, not the editor's lenses, so "the render looks right" says
nothing about what Jamie sees. Say a pill unblocked only from
`changes.pills`; counting from events goes wrong. Findings and the wishlist from the
first ride-along: `docs/mcp-ride-along-wt352.md`.

> **Never serve this through Funnel or on a Funnel-enabled port.** Tailscale
> terminates identity in front of the process. There is no authentication layer
> inside the app and it holds write credentials for Pinboard, Micro.blog,
> Buttondown, GitHub, and S3.

## How changes land

Two ways, by size (Jamie, 2026-10-11).

- **Small: straight to `main`.** A fix found while an issue is being built, a
  copy change, a correction to one module, anything a live session needs now.
  One commit per fix, `npm run deploy`, push. This is the default, and the
  fastest path stays open for it.
- **Bigger: a branch, a pull request, a Codex review.** A new surface, a
  database migration, a send leg, a change to a contract, anything across
  several modules. Work on a branch named for the change, in a worktree
  (`git worktree add ../wt-builder-<branch> -b <branch>`), because the live
  service runs from this checkout: switching it to a branch would put the
  branch in front of Jamie at the next restart, and would take `main` away
  from a live fix meanwhile. Push, and open a pull request whose body says
  what changed, how it was tested, and what has never run for real. Ask for
  a review with a comment reading `@codex review`. Read each finding against
  the code: fix a real one in a commit on the branch, and answer every
  comment with what happened to it, a wrong one included. Merge by rebase
  once CI is green, `gh pr merge <n> --rebase --delete-branch` (the one
  convention across Jamie's repositories since 2026-11-28; the repository
  allows nothing else), so keep the branch's commits few and each worth
  reading. Then `npm run deploy` from `main` here.

Commit messages are the same either way: a subject that says what is true
now, and a body that says why, in prose.

## Things that will bite

- **Micro.blog reads through Micropub `q=source`**, which returns the exact
  Markdown the post is stored as. That is what write-back needs. The blog's JSON
  Feed returns *rendered* content and cannot be handed back. `/posts/all` is the
  **timeline** — everyone Jamie follows — and must never be swept into an issue.
- **Pinboard selection is the window, nothing else.** Not a tag (the
  `weekly-thing` tag is not in use on the account) and not the unread queue:
  read/unread is Jamie's own flag, and the builder neither selects on it nor
  writes it (2026-09-20). Holding a link out is the "no", and `_exclude` records it.
- **Pinboard's `posts/add` replaces the whole record.** Anything not sent is
  reset to its default, which silently publishes a private bookmark. Write-back
  captures `source_flags` at sweep time and hands them back untouched. This has
  already happened once.
- **The window is Friday 00:00 CT to Friday 00:00 CT**, half-open, compared as
  instants and not as date strings. A Thursday-11pm-Central bookmark is stored
  as Friday 04:00 UTC, and comparing dates alone pushes it into the next issue.
- **The issue window filters the editions.** `included` is derived from channels
  *and* the window, on read. Never store it.
- **A handler that awaits the network must not save the copy it read.** Do
  the slow work, then apply its *result* to a fresh read (`savedFresh` in
  `src/server/index.ts`; the sweep is split into `fetchForSweep` +
  `applySweep` for this). A re-scan on page open once took ~10 s and wrote
  its stale copy over two Currently lines Jamie typed meanwhile. Every save
  keeps the version it replaces in `revisions`; `npm run revisions -- wt350
  [item-id]` shows what an item said over time.
- **`.env` must never be committed.** This repo is public.
- **Another's URLs are held by subscribers.** An episode's permalink and
  GUID come from its date's **UTC** day (a 7 PM Central date is the next
  day's URL), its audio from the same UTC year, and Another's own
  minimal frontmatter parser reads what the send writes. Never change the
  shape; `tests/podcast-contract.test.ts` parses what is emitted with a copy
  of that parser, and `tests/podcast-parser-drift.test.ts` holds the copy to
  the sibling checkout. Once an episode is sent its number, slug and date
  are frozen.
- **Mastering needs ffmpeg and ffprobe on PATH** (Homebrew, on otto). The
  masters wait in `data/another-audio/` (`WT_BUILDER_EPISODE_AUDIO`) until
  the send. **The episode mp3 is never committed** (since 2026-10-26): the
  send puts it in the another-site stack's audio bucket
  (`WT_BUILDER_ANOTHER_AUDIO_BUCKET`, default
  `another-site-audiobucket-fjuvh89lopyc`) at `uploads/YYYY/another-thing-N.mp3`,
  reads it back, and only then commits the page, whose `audioBytes` and
  `audioSeconds` are that object's size and the master's measured running
  time. The site's deploy refuses a feed whose enclosure is not in the
  bucket at that length. The bucket write uses the AWS key in `.env`, as the
  CDN does; nothing deletes from the bucket. Episode sends use
  `ANOTHER_GITHUB_PAT_TOKEN` (Contents: write on another.thingelstad.com),
  falling back to `GITHUB_PAT_TOKEN`.

## Guardrails

- Markdown is an output, never the source of truth while an issue is being
  edited.
- Items, not sections, are the editorial unit. Not every item appears in every
  edition, and the interface must never imply otherwise.
- Thingy-authored content is always visibly attributed. Thingy's words must
  never appear to be Jamie's.
- Echoes renders last, is a section of `echo` items (never one glued body),
  and is spoken in Thingy's voice. Photo speaks its caption, place, and date,
  and is shown as chapter art — never described. Briefly reverses in audio:
  title, then description.
- Publishing is called **sending**, and it runs per destination. Nothing WT
  Builder sends becomes authoritative where it lands; the archive does that,
  afterwards.
- Generation offers candidates and never writes. Every word in the issue is
  Jamie's because he chose it.
- No undo, no locking, no merge. The conflict model is compare-and-set
  write-back and Jamie's choice, Keep mine or Take theirs — see
  `docs/decisions.md` before adding to any of it. (Review's Apply has an
  Undo for its own one fix, and nothing more: decisions.md, 2026-10-04.)
- Never parse pre-Builder issue Markdown into items.
- Never add secrets, raw Shortcut payloads, or production reader data.
- **Leave the Shortcuts workflow intact.** WT Builder is how issues are
  published now (WT350 onward), and the Shortcuts workflow is no longer used to
  send one; it stays as it is, a fallback, until Jamie decides to retire it.
  Retiring it is his call, never an agent's.

## Decisions

`docs/decisions.md` holds only the decisions that are **invisible in the code** —
absences, and boundaries that span repositories. Everything else belongs in a
comment next to the thing it constrains, which is where it will actually be read.

When you change a contract, update its document and its fixture in the same
commit. **A route or a send leg is a contract too**: severing, adding, or
gating one updates `docs/status.md` in the same commit — the send dispatch
was once severed for a day while three documents said it worked.
