# git-graph ("gg") — handover

A personal VS-Code-style commit graph viewer, grown into a small worktree cockpit. Built
2026-07-30, used across all of Aryan's local projects (not specific to any one repo).

## What it is

A single Node script, `git-graph.mjs`, with no dependencies beyond Node's built-ins. It serves an
HTML page that draws the commit graph of a local repo, and — because it runs on your machine
rather than in a sandbox — it can also act on that repo: fetch, sync, push, switch branch, install
a worktree's dependencies, and run dev servers.

Everything binds to `127.0.0.1` / `::1` only. The page never sends a path or a command; it sends a
**repo index** from the list this process discovered and, at most, a validated port number. Every
write requires `POST` with the header `x-git-graph: 1`, which forces a CORS preflight the server
never answers, so another site you have open cannot drive it through localhost.

## Install / setup

1. Copy `git-graph.mjs` somewhere stable (e.g. `~/.claude/tools/git-graph.mjs`).
2. Run it from, or pointed at, a git repo:
   ```bash
   node git-graph.mjs                      # current directory
   node git-graph.mjs ../other-repo        # extra repo paths are bare arguments
   node git-graph.mjs --port 8080          # the graph UI itself (default 7345)
   node git-graph.mjs --count 500          # commits to load (default 300)
   node git-graph.mjs --target origin/main # what the sync button aims at (default origin/uat)
   node git-graph.mjs --dev-port 5186      # the shared dev-server port (default 5186)
   node git-graph.mjs --dev-cmd npm        # package manager for dev servers (default pnpm)
   node git-graph.mjs --warm 3             # how many dev servers stay warm (default 3)
   node git-graph.mjs --registry org/repo   # where the Release tab's change registry lives
   node git-graph.mjs --require-approval   # Release tab: gate "ready for UAT" on a second approver
   ```
3. Open `http://127.0.0.1:<port>` (default `http://127.0.0.1:7345`).

To keep the dev-server port without passing `--dev-port` every time, set `"devPort"` in
`~/.claude/git-graph.json`, e.g. `{ "devPort": 5173 }`. The flag still wins for one run. This
matters for OAuth sign-in (Google via Cognito, for one): the provider only sends you back to the
localhost ports it allows, so the shared port has to be one of them.

A shell alias makes it one word. PowerShell (`notepad $PROFILE`):

```powershell
function gg { node "$HOME\.claude\tools\git-graph.mjs" @args }
```

## Live reload

`gg` starts a small supervisor that watches `git-graph.mjs` and keeps the server up to date, so
you never restart it by hand:

- **Only the page changed** (the `const HTML` line): the server re-reads it and open tabs reload.
  Warm dev servers keep running.
- **Server code changed:** the server shuts down cleanly, along with its dev servers, and starts
  again on the new code.
- **The file doesn't parse yet** (`node --check` fails, for example because it is half-written): it
  is ignored until it does.

The page also refreshes itself when the repo you're viewing changes (commits, saves, ref moves),
through a server-sent event from a file watcher; `node_modules`, git objects and logs are ignored.

Write edits to the installed file atomically (a temp file, then rename) so a half-written file is
never picked up. To run a single process with no supervisor, for a test copy for example, pass
`--child` or set `GG_NO_SUPERVISE=1`. The supervisor itself only picks up its own changes on a
manual restart.

## The graph

- Lane assignment follows VS Code's: a lane belongs to the commit expected there, the first parent
  inherits it, extra merge parents claim their own. Rounded quarter-arc joins; merge lines leave
  the node sideways and drop down the parent's lane.
- Node shape encodes parent count — filled dot = ordinary commit, hollow ring = merge, square =
  root, dashed stub = a parent outside the loaded window.
- Hover any commit for author, full timestamp, body, diffstat, click-to-copy hash and an **Open on
  GitHub** link (inferred from `origin`, so it is absent rather than wrong when there is no match).
- Click a commit to trace its ancestry; search and the author toggles **dim** rather than remove
  rows, so the topology never lies. Esc clears.
- A theme button cycles system / light / dark, stamped before first paint so there is no flash.

## Repos, worktrees, branches

- **Repo picker** — every git repo that is a sibling of the launch repo, plus saved paths in
  `~/.claude/git-graph-repos.json`. It rescans on open, with ids that only ever append, so a repo
  cloned after startup appears without a restart and never renumbers the one you are viewing.
- **Add a repo…** opens a folder browser served by the runner (a browser's own picker cannot give
  a real path — `showDirectoryPicker` returns only a folder name).
- **Worktrees** are listed under the repo they belong to, found with `git worktree list
  --porcelain`, because linked worktrees usually live nowhere near their repo and no folder scan
  can find them. Each carries its own branch, working tree, sync and push state.
- **Branch switcher** — the branch chip opens a filterable quick-pick (type, arrows, Enter). A
  branch checked out in another worktree is listed but disabled; a remote-only branch creates a
  local tracking branch. Checkout does *not* pre-refuse a dirty tree: git carries uncommitted
  changes across when they don't collide, and its own message is surfaced when they do.

## Worktree actions and status

Modelled on [Worktrunk](https://github.com/max-sixty/worktrunk) (MIT / Apache-2.0) — its
`wt switch -c`, `wt switch pr:N`, `wt remove`, post-create hooks and `wt list --full` — fitted to
a flow where new work is a `feature/<name>` branch cut from `origin/main` and lands by pull request.

- **Create** — `feature/<name>` from a fresh `origin/main`, with no upstream (its first push
  publishes its own name), in `C:\wt\<name>` on Windows or `<repo parent>/wt/<name>` elsewhere
  (`--wt-root` or `"wtRoot"` in `~/.claude/git-graph.json` moves it). One folder for every tree
  means one antivirus exclusion covers them all. The graph switches to the new tree.
- **Open PR** — `gh pr view N`: if a worktree already holds the PR's branch, go there; otherwise
  check it out in `pr-N` under the same folder. A PR from a fork is fetched as `pull/N/head` into a local `pr-N`.
- **Remove** — two clicks. Never `--force`, so git refuses uncommitted or untracked work. It also
  refuses the main checkout, the folder gg was started in, a running install, and a
  `node_modules` that is a junction or symlink (removing would delete through it). The tree's dev
  server is stopped first; the branch is kept.
- **Setup after create** — by default a create runs the package manager's install and copies
  `.env`, `.env.local` and `amplify_outputs.json` from the main checkout. To choose the steps, add
  a `setup` entry to `~/.claude/git-graph.json`, keyed by the main checkout's folder name (or `*`):

  ```json
  { "setup": { "my-repo": { "copy": [".env", "config/local.json"], "run": ["pnpm install", "pnpm codegen"] } } }
  ```

  `copy` paths are relative and may not climb out with `..`; files that already exist are left
  alone. `run` steps go one after another in the new tree and stop at the first failure, with the
  log on the row. Only your own config file is read — a repo cannot ship commands that gg runs.
  A `pnpm install` step (and the Install button) is skipped when `node_modules/.pnpm/lock.yaml`
  — the copy pnpm writes on every install — is byte-identical to the checked-out
  `pnpm-lock.yaml`, so a tree that already has its packages doesn't pay for a no-op install.
- **Status on every row**, loaded after the list so the panel opens at once, and re-read every
  60s while it is open (**Recheck PRs** forces it):
  - the PR for the branch — number, draft, CI ✓ ✗ …, approved / changes asked, conflicts, or
    "merged → dev"; it links to GitHub and the tooltip names failing checks;
  - ahead / behind its upstream, "not pushed", or "upstream gone" — one `for-each-ref` for all;
  - uncommitted files, via `git --no-optional-locks status`, so it never takes `index.lock` from a
    session committing in that tree (cached two minutes; it is the slow part across 70 trees);
  - **Claude sessions working there** — read off the tail of each transcript in
    `~/.claude/projects` touched in the last six hours, and matched to the deepest tree holding
    the session's working folder: *working*, *needs you?* (a tool call waiting over 90s — often a
    permission prompt), *your turn*, or *idle*. The tooltip lists each session's title.
- **Clean up** — shown when the branch's PR has merged. It deletes the worktree and the local
  branch, but only if every commit on the branch is already in that PR (its head commit, or in
  `origin/<base>`), the tree is clean, and no Claude session there was active in the last ten
  minutes. **Clean up merged (N)** does every eligible tree at once and lists what it kept and
  why. Remote branches are never touched, and there is no merge button: merging stays a reviewed
  pull request.

## Claiming a worktree from the command line

For coding agents (and people) who need a branch checked out somewhere: reuse an idle worktree
instead of adding one. Each new tree is a full dependency install, which can take many minutes.

```bash
gg claim <branch | PR number | dev | uat | main>   # prints the path to work in
gg release [path]                                   # give it back (claims also expire after 8h)
gg trees                                            # every tree, idle or busy and why, and its backend
gg iterate <commit sha>                             # claim the branch of the PR that brought a commit in
```

`--repo <path>`, `--no-install`, `--json` (one result line on stdout) and `--by <label>` apply.

- **Already checked out somewhere?** That tree is returned as it is. If it is in use (a session,
  a dev server, someone's claim), it is only pointed at: nothing is claimed, copied or installed.
- **Otherwise an idle tree is switched**: detached trees first, then trees whose branch is merged
  into `origin/dev` or `origin/main`, then the longest-untouched. Idle means a clean
  `git status`, no node process running in it, no Claude session there in the last hour, and no
  live claim. A detached tree whose commits are on no branch is never switched, since that would
  strand them. The main checkout and an app's own `.claude/worktrees/*` are never handed out.
  `dev` / `uat` / `main` detach at `origin/<name>`; a branch that exists nowhere is cut from
  `origin/main` with no upstream. Git's own refusal to switch is passed on; nothing is forced.
- **Only when nothing is idle** a tree is added in the worktree folder above.
- Install runs only if the lockfile changed (the check above); `.env`, `.env.local` and your
  `setup.<repo>.copy` files are copied in when missing.

Run it as `node git-graph.mjs claim …` or `node gg-claim.mjs claim …`.

### Iterate on a commit

To change something you saw on `dev` or `uat`, start from the change that brought it in, not from
the integration branch. `gg iterate <sha>`, or **Iterate on this** on a commit's hover card, finds
that change and claims its branch:

- a `Merge pull request #N` commit → PR #N; any other commit → the PRs GitHub associates with it,
  skipping release PRs (head `dev`/`uat`/`main`), open ones first, then the latest merged;
- pushed with no PR yet → the one feature branch that has it;
- a merged PR whose branch was deleted → restored from `pull/N/head`;
- only local, or committed straight to an integration branch → an error that says where it is.

A merged PR's branch comes back as it was merged; the next change goes out as a new PR.

### Backend per tree

Each worktree row, `gg trees` and `gg claim` show which backend that tree's dev server talks to,
read as Vite's dev mode reads it (`.env`, `.env.local`, `.env.development`,
`.env.development.local`, later winning). The variable is `VITE_API_URL`, or `"backendVar"` in
`~/.claude/git-graph.json`. The host becomes **prod**, **uat**, **dev**, **local** (localhost)
or **tunnel** (ngrok and the like); anything else shows its host name. Hover for the full URL.

## The page: four tabs

- **Changes** (the default) is one table built from `/api/changes` below: My changes, To review,
  Shipped (last 3 days). Each row: the change and its branch, whether it is **on :5173** (live,
  warm, off), its **backend** (a picker; prod in red), its PR with required checks, dev · uat · main
  dots, and one action: **Preview**, **Merge to dev**, **Iterate** or **Load + preview**. Branches
  with no server, no working session, no open PR and nothing unpushed fold under "+ N quiet".
  Sessions are not repeated here: Claude Code already lists them and says which needs you; a row
  only names its session. **Merge to dev** asks once (the button turns into "Merge #N into dev?"
  for six seconds) before it merges.
- **History** is the commit graph, unchanged.
- **Release** is the release view, unchanged.
- **Worktrees** is the old worktree panel on its own tab: create, open a PR, clean up, install.

`/?view=changes|graph|release|worktrees` opens a tab directly. Below 860px wide the table turns
into one card per row.

## Changes API (the page and the Claude Code panel read the same thing)

gg's Changes tab and a Claude Code panel beside a session both read one endpoint, so they always agree.
Sessions themselves (chat, answering, who needs you) stay in Claude Code; gg only says which session
a branch belongs to.

`GET /api/changes?repo=<id>` answers at once with the last answer gg has, marked `stale: true` when it is
over 20 seconds old, and refreshes behind it; a `changes` event on `/api/events` says when the refresh
landed. `&force=1` waits for a fresh read. The last answer, the stage checks and the required checks are
kept in `~/.claude/git-graph-changes.json`, so a restarted gg paints in seconds instead of a cold read
(about 100s with 50 trees).

```js
{
  repo: "liveintent-panel", slug: "owner/repo", me: "<gh login>", at: 1795505000000,
  prError: null,                       // or why PRs could not be read
  backends: ["prod", "uat", "dev"],    // what /api/backend can switch to
  onPort: { port: 5173, branch: "design/ph-polish", worktree: { path, name, id } } | null,
  changes: [{
    branch: "feature/x",
    title: "PR title" | null,
    kind: "mine" | "review" | "shipped",
    author: "<gh login>" | null,
    worktree: { path, name, id, main } | null,      // id is the repo id the other endpoints take
    backend: { label, url, from, variable } | null, // label: prod | uat | dev | local | tunnel | <host>
    dev: { status: "live" | "warm" | "booting" | "off" },   // live = the one on onPort.port
    pr: { number, title, url, state: "open" | "merged", draft, review, base, mergeable,
          checks: "pass" | "fail" | "pending" | null,      // required checks only (the base's rulesets)
          failing: [names], optionalFailing: [names] } | null,
    stages: { dev: bool, uat: bool, main: bool },   // is the branch tip in origin/dev, origin/uat, origin/main
    session: { title, state: "working" | "blocked" | "waiting" | "idle" } | null,
    unpushed: 3 | null,                             // commits ahead of its upstream; null = no upstream
    mergedAt: "ISO date" | null,
    edited: "ISO date" | null,   // last commit, last checkout (logs/HEAD) or a Claude session in its tree
  }],
  stale: false, refreshing: false, refreshError: null,
}
```

- **mine**: every branch checked out in a worktree (main checkout included), plus my open PRs with no tree.
- **review**: open PRs by others that ask me to review or target `dev`.
- **shipped**: my PRs merged in the last 3 days. A tree whose PR merged earlier than that is left out.
- Order: newest `edited` first.

`GET /api/servers?repo=<id>` lists every Vite dev server running in the repo's trees, whoever started it
(gg's pool, another Claude session's preview, a terminal), read from the process list:
`{ servers: [{ pid, port, url, path, name, branch, detached, gg, live, backend }] }`.

Actions (all `POST` with header `x-git-graph: 1`; errors come back as `409 { error }` in plain words):

| Action | Request | Notes |
| --- | --- | --- |
| Preview | `/api/dev?repo=<worktree.id>` | boots or wakes that tree's server and puts it on the shared port; `&action=stop` stops it |
| Install | `/api/install?repo=<worktree.id>` | skipped when node_modules already matches the lockfile |
| Backend | `/api/backend?repo=<worktree.id>&to=<label>` | rewrites `VITE_API_URL` in that tree's `.env.local` only, then restarts its server if it was running (a warm one stays warm). The main checkout needs `&main=1`. Choices come from the main checkout's `.env` lines, or `backends.<repo>` in `~/.claude/git-graph.json` |
| Load + preview | `/api/claim?repo=<id>&target=<PR number, branch, dev, uat or main>` | claims an idle tree (never one in use), returns `{ path, name, id, install, busy? }`; then Preview it. For `dev`/`uat`/`main` it reuses the tree the same claimant used for that ref last time, which skips surveying every tree (59s to 12s here) |
| Iterate | `/api/iterate?repo=<id>&sha=<commit>` | the PR that brought the commit in, claimed as above |
| Merge to dev | `/api/merge?repo=<id>&number=<PR>` | merge commit; refuses unless the PR is open, not a draft, targets `dev`, has no conflicts and its required checks pass; one merge at a time. Ask the person first |

## Working tree

A collapsible strip above the graph, grouped the way an editor does it: merge conflicts, staged,
changes, untracked — with status letters, per-file `+/-`, and the folder (not the filename)
truncated when a path is long.

It reads the tree by **content**, not by stat: `git diff --name-status` against the index plus
`ls-files --others --exclude-standard --directory`. `git status` reports a file whose mtime moved
but whose bytes are identical, which used to block syncing on changes that did not exist.
`--directory` also matters — without it a stray `node_modules` lists twenty thousand files.

## Acting on the repo

- **Fetch & refresh**, plus a 60s **Auto** toggle. The first load fetches, so the buttons below
  reflect the remote rather than a stale clone.
- **Sync** — fast-forwards when you have no local commits, otherwise rebases onto the target
  (falling back to the branch's own upstream when that ref is absent here). It refuses on a dirty
  tree, a detached HEAD or an unfinished merge, and on conflict it aborts back to the starting
  commit and names the files. Every success reports its undo: `git reset --hard <sha>`.
- **Push** — fast-forward only. When the upstream has commits you don't, it refuses and tells you
  to sync first. **It cannot force-push**: no `--force`, no `--force-with-lease`, no `+refspec`
  anywhere in the file. A branch with no upstream is published with `--set-upstream`.

## Dev servers: switching worktrees without a restart

A Vite process cannot change its root — root, config, module graph and dep cache are fixed when it
boots. So each worktree gets its own dev server on a private port (`--dev-port` + 1, + 2, …) and a
**proxy owns the shared port** and decides which one answers.

The browser therefore never leaves `http://localhost:5186`, which is the point: the session cookie
survives, so you stay logged in across worktrees. Switching to a worktree that is already warm is
a pointer move — measured at ~0.2s against ~14s for a cold boot of a large app.

- Row states: `live :5186` (being served), `warm` (running, one click away), `booting`.
- `--warm N` caps the pool; past that the least recently used server is stopped.
- The proxy injects a small `EventSource` snippet into served HTML, so a tab you already have open
  **reloads itself** into the newly active worktree. It also proxies the HMR websocket upgrade.
- A worktree with no `node_modules` cannot run anything, so the row says **needs install** and
  offers the right package manager instead of a Start button that would die on `'vite' is not
  recognized`. Installing also copies `.env`, `.env.local` and `amplify_outputs.json` from the main
  worktree when they are missing — git does not carry them. It never junctions `node_modules`;
  `git worktree remove` deletes through a junction.

The proxy listens on **both loopback families**. `localhost` resolves to `::1` first, so binding
only `127.0.0.1` leaves the IPv6 loopback free — a stray `vite --host` already listening there
would silently answer the browser instead of the proxy, and the bind would still look successful.
A private `/__gg/ping` self-test on each family reports a conflict rather than pretending to work.

## Checkpoints and focus

- `origin/dev`, `origin/uat` and `origin/main` are a pinned spine: fixed left lanes in fixed hues
  (main green, uat orange, dev blue), a diamond and a ruled row at each tip, and per-row promotion
  dots showing which checkpoints already contain a commit. Toolbar chips jump to each tip and show
  how many commits are not yet in main (counted with `git rev-list`, not the loaded window). Local
  `dev`/`uat` are never used as checkpoints — they go stale.
- Lanes are reserved only for parents inside the loaded window, and history loads in
  `--topo-order`, so long-dead branches no longer run to the bottom of the graph.
- Focus: the commits on HEAD that are not yet in `origin/dev` are drawn at full weight; everything
  else steps back. "You" matches every identity of the current user (git email plus the GitHub
  noreply address from `gh api user`).

## Release tab

A second view beside the graph that answers "what can ship, and what is stuck?" for repos tracked
by a change registry: a GitHub repo holding `changes/.facts.json`, read with `gh api` and cached 25
minutes (**Fetch** forces a reload). CI comes live from `gh pr list`.

Which repo holds the registry is configuration, not code. Set it once, in any of these (first wins):

```bash
node git-graph.mjs --registry your-org/your-registry-repo
```

```bash
export GIT_GRAPH_REGISTRY=your-org/your-registry-repo
```

```json
// ~/.claude/git-graph.json
{ "registry": "your-org/your-registry-repo" }
```

With none set, the Release tab says so and how to fix it; the graph works as before.

- **Verdict + pipeline** — one headline, then counts for local only → in review → ready for UAT →
  in dev → in uat → in main, each with a line saying why a stage is empty.
- **What "ready for UAT" means** — by default, CI passes on the PR's latest commit and it merges
  cleanly into the integration branch. Approvals are shown as an *Approved* tag but do not gate
  anything, because on this team PRs merge without a second reviewer. Start with
  `--require-approval` for the formal gate (an approval from someone other than the author, then
  the `ready-for-uat` label); the verdict, the groups and the gate card all follow that switch.
- **Mine / Team lists** — open PRs grouped by who has to act next: needs you (or blocked by its
  author), still checking (no CI result yet, or the merge isn't computed), ready for UAT. Under
  `--require-approval` the review groups return (waiting on a reviewer, approved but unlabelled,
  you could review). Plus half-ready
  cross-repo changes, what is sitting in dev, and hygiene (PRs off the integration branch,
  never-pushed and gone branches).
- **Click a row** for its gate card: implementation, source readiness, dependencies, stage and
  production, each READY / BLOCKED / UNKNOWN with the reason, and — when the PR conflicts with dev —
  which merged changes touch the same files (from `git merge-tree`). The fix it suggests is to
  stack on that change or wait for it to release, never to merge dev in.
- **Which stage a change is in** comes from git, not the registry. The registry's "reachable" flags
  lag: a release merges each change's feature tip, so a PR's merge commit into dev never reaches uat
  or main, but its head commit does. The runner checks the head against `rev-list` of
  `origin/dev`, `origin/uat` and `origin/main`, cached per branch tip.

A repo the registry does not track says so in the Release tab; the graph works as before.

## Data format

Graph data comes from:

```
git log --all --topo-order -300 --shortstat --pretty=format:"@@@%H|%h|%P|%an|%aI|%D|%s%n%b"
```

The `@@@` marker delimits records so multi-line commit bodies survive. The older
one-line-per-commit format still parses, without bodies or stats.

## Sandboxed (paste) mode

The same page also runs as a published Claude Artifact. An artifact is sandboxed — it cannot shell
out or reach localhost — so there it is paste-driven: run the command above (append `| clip`,
`| pbcopy` or `| xclip`) and use **Read clipboard & draw**. Named pastes are kept in browser
storage, so one pinned tab can hold snapshots of several repos. Everything in *Acting on the repo*
and *Dev servers* is local-mode only and stays hidden there.

## Design language

Spec-sheet look: JetBrains Mono micro-labels, hairlines, token-based colours, no hover glows —
the same aesthetic as the rest of Aryan's internal tooling. Lane colours carry all the hue; the
chrome stays quiet.

## The Claude Code panel (`gg-panel/`)

A mod that shows gg beside a session. Copy the folder to `~/.claude/mods/gg-panel`; `/gg` opens it.

- **Checked out here**: the full branch of the session's folder, read from git itself, or the commit when detached.
- **Latest dev / Latest uat · prod data**: claims a tree at the newest `origin/dev` or `origin/uat`, points it at
  prod, installs only if the lockfile changed, boots it on the shared port, and says done only once Vite answers.
  Each step is named while it runs.
- **Running dev servers**: every server in the repo's trees (`/api/servers`), with Open.
- **My changes** newest edit first, with **Show all** for the rest of every list.
- **When an action fails** the panel keeps the error, gg's answer or the dev server's log tail, and offers
  **Ask Claude to fix**: it sends the session a brief with the failure, the logs and where the code lives.

## Files

| File | Purpose |
|------|---------|
| `git-graph.mjs` | The server, the proxy and the page |
| `gg-panel/` | The Claude Code panel mod (above) |
| `gg-claim.mjs` | `gg claim` / `release` / `trees`, and the worktree-folder and lockfile checks the server uses; keep it next to `git-graph.mjs` |
| `~/.claude/git-graph-repos.json` | Optional saved repo paths for the picker (auto-created) |
