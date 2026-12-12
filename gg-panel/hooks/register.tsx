import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Change, Failure, Server, Snapshot } from '../types'

/**
 * gg beside the chat. Reads gg's own server (git-graph.mjs, http://127.0.0.1:7345):
 * GET /api/repos to find this session's repo, GET /api/changes for the list, and the
 * POST actions gg documents (/api/dev, /api/claim, /api/backend, /api/merge).
 * The wide view stays gg's page; this is the narrow one, and uses the same words.
 */
// The live gg (git-graph.mjs's default port).
const CANDIDATES = ['http://127.0.0.1:7345']
let GG = CANDIDATES[0] as string
const PANE = 'gg'
const EVERY_MS = 15000
const MINE_SHOWN = 8
const REVIEW_SHOWN = 6

const snapshot = atom({ plugin: 'gg-panel', key: 'snapshot' } as const, null)
const error = atom({ plugin: 'gg-panel', key: 'error' } as const, null)
const busy = atom({ plugin: 'gg-panel', key: 'busy' } as const, null)
const showAll = atom({ plugin: 'gg-panel', key: 'showAll' } as const, false)
const servers = atom({ plugin: 'gg-panel', key: 'servers' } as const, null)
const failure = atom({ plugin: 'gg-panel', key: 'failure' } as const, null)

// What failed during the action running now: a refused POST, or an error with logs attached.
let failNow: { message: string; detail: string | null } | null = null
class GgFailure extends Error {
  constructor(
    message: string,
    readonly detail: string | null,
  ) {
    super(message)
  }
}

/** "3m ago" from an ISO time; empty when there is none */
function ago(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + '/')
const short = (branch: string) => branch.replace(/^(feature|feat|fix|design|claude)\//, '')

type Dollar = EngineInterface

async function getJson($: Dollar, url: string): Promise<unknown> {
  const res = await $.http.fetch(url)
  if (!res.ok) throw new Error(`gg answered ${res.status}`)
  return JSON.parse(res.text)
}

async function post($: Dollar, path: string): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const send = () => $.http.fetch(GG + path, { method: 'POST', headers: { 'x-git-graph': '1' } })
  let res
  try {
    res = await send()
  } catch (e) {
    // $.http.fetch gives up at 30 s, but gg keeps going and finishes the claim. Asking again lands on
    // gg's quick path (this claimant's own tree for that target), so it answers well inside the limit.
    // Only a claim is safe to repeat.
    if (!path.startsWith('/api/claim') || !/aborted|timed? ?out/i.test(String(e))) throw e
    res = await send()
  }
  let body: Record<string, unknown> = {}
  try {
    body = JSON.parse(res.text)
  } catch {
    // an empty or non-JSON answer
  }
  return { ok: res.ok, body }
}

/** The gg repo id whose folder holds this session's folder (the longest match). */
async function repoIdFor($: Dollar, here: string, base: string): Promise<number | null> {
  const list = (await getJson($, base + '/api/repos')) as { repos?: { id: number; path: string }[] }
  let best: { id: number; len: number } | null = null
  for (const r of list.repos ?? []) {
    const p = norm(r.path)
    if (inside(here, p) && (!best || p.length > best.len)) best = { id: r.id, len: p.length }
  }
  return best ? best.id : null
}

type ChangesAnswer = { repo: string; onPort: Snapshot['onPort']; changes: Change[] }

// The repo id gg gave this folder, kept so a refresh asks for changes alone; ids are
// stable for the life of a gg process, and a failed read looks it up again.
let knownId: number | null = null
// The refresh running now; a timer tick or a press during it joins it instead of piling up.
let refreshing: Promise<void> | null = null

function refresh($: Dollar, force = false): Promise<void> {
  if (!refreshing) refreshing = refreshOnce($, force).finally(() => (refreshing = null))
  return refreshing
}

/** The branch (or detached commit) checked out in this session's folder, straight from git. */
async function checkedOutIn($: Dollar, cwd: string): Promise<Snapshot['checkedOut']> {
  try {
    const top = await $.process.run(['git', '-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: 5000 })
    if (top.exitCode !== 0) return null
    const folder = top.stdout.trim().split('/').pop() ?? ''
    const b = await $.process.run(['git', '-C', cwd, 'branch', '--show-current'], { timeoutMs: 5000 })
    const branch = b.exitCode === 0 ? b.stdout.trim() || null : null
    const h = await $.process.run(['git', '-C', cwd, 'rev-parse', '--short', 'HEAD'], { timeoutMs: 5000 })
    return { branch, sha: h.exitCode === 0 ? h.stdout.trim() || null : null, folder }
  } catch {
    return null
  }
}

async function refreshOnce($: Dollar, force: boolean): Promise<void> {
  try {
    const cwd = await $.session.cwd()
    const checkedOut = await checkedOutIn($, cwd)
    const here = norm(cwd)
    let id: number | null = null
    let d: ChangesAnswer | null = null
    let reached = false
    if (knownId !== null) {
      try {
        d = (await getJson($, `${GG}/api/changes?repo=${knownId}${force ? '&force=1' : ''}`)) as ChangesAnswer
        id = knownId
      } catch {
        knownId = null // gg restarted or moved: look the repo up again below
      }
    }
    for (const base of d ? [] : [GG, ...CANDIDATES.filter(c => c !== GG)]) {
      try {
        const candidateId = await repoIdFor($, here, base)
        reached = true
        if (candidateId === null) continue
        d = (await getJson($, `${base}/api/changes?repo=${candidateId}${force ? '&force=1' : ''}`)) as ChangesAnswer
        id = candidateId
        GG = base
        break
      } catch {
        // not running there, or an older gg without /api/changes
      }
    }
    if (!d || id === null) {
      await update($, error, () => (reached ? OLD_GG : NOT_RUNNING))
      return
    }
    knownId = id
    void loadServers($, id)
    const next: Snapshot = { repo: d.repo, repoId: id, onPort: d.onPort, changes: d.changes ?? [], here, checkedOut, at: await $.clock.now() }
    await update($, snapshot, () => next)
    await update($, error, () => null)
  } catch (e) {
    await update($, error, () => NOT_RUNNING)
  }
}

/** Every dev server in this repo's trees; gg reads the process list, so other sessions' count too. */
let serversLoading = false
async function loadServers($: Dollar, id: number): Promise<void> {
  if (serversLoading) return
  serversLoading = true
  try {
    const d = (await getJson($, `${GG}/api/servers?repo=${id}`)) as { servers?: Server[] }
    await update($, servers, () => d.servers ?? [])
  } catch {
    // an older gg without /api/servers: leave the section out
  } finally {
    serversLoading = false
  }
}

/** Waits for gg's dev server in tree `id` to answer, or throws with its log when it dies. */
async function waitForDev($: Dollar, id: number, say: (what: string) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < 60; i++) {
    await $.clock.sleep(2000)
    let row: { current?: boolean; dev?: { status: string; log?: string[] } | null } | undefined
    try {
      const d = (await getJson($, `${GG}/api/worktrees?repo=${id}`)) as { rows: (typeof row)[] }
      row = d.rows.find(r => r?.current)
    } catch {
      continue // gg busy; ask again
    }
    const dev = row?.dev
    if (dev?.status === 'running') return
    if (!dev || dev.status === 'exited')
      throw new GgFailure("the dev server stopped before it answered", (dev?.log ?? []).slice(-15).join('\n') || null)
    await say(`waiting for Vite (${(i + 1) * 2}s)`)
  }
  throw new GgFailure('the dev server did not answer within 2 minutes', null)
}

const NOT_RUNNING = "gg isn't running."
const OLD_GG = "This gg has no changes list yet, or doesn't know this folder. Install the redesigned gg."
const START_COMMAND = 'node ~/.claude/tools/git-graph.mjs'

/** Opens a file or URL with Windows' own handler, without waiting on it. */
const shellOpen = ($: Dollar, command: string) =>
  $.process.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', command], { timeoutMs: 15000 })

/** Starts gg as its own process (it outlives this pane and its reloads), then waits for it to answer. */
async function startGg($: Dollar): Promise<string> {
  const r = await shellOpen(
    $,
    "Start-Process -FilePath node -ArgumentList (Join-Path $HOME '.claude/tools/git-graph.mjs') -WindowStyle Hidden",
  )
  if (r.exitCode !== 0) return `Couldn't start gg: ${r.stderr.trim() || `exit ${r.exitCode}`}`
  for (let i = 0; i < 15; i++) {
    await $.clock.sleep(1000)
    await refresh($)
    if (!(await read($, error))) return 'gg is running'
  }
  return `gg started but isn't answering yet. Try again in a moment, or run ${START_COMMAND} in a terminal to see why.`
}

/** Run one action, show what happened, and read the list again. */
// `recheck` makes gg re-read every tree and PR (about a minute on this machine), so only
// actions that change something ask for it; Start and Try again take gg's cached read.
async function act($: Dollar, label: string, run: () => Promise<string | null>, recheck = true): Promise<void> {
  if (await read($, busy)) return
  await update($, busy, () => label)
  failNow = null
  try {
    const said = await run()
    if (said) $.ui.toast(said)
    // a refused POST comes back as a sentence, not a throw; failed() noted it
    const f = failNow as { message: string; detail: string | null } | null
    const at = await $.clock.now()
    await update($, failure, () => (f ? { label, message: f.message, detail: f.detail, at } : null))
  } catch (e) {
    const message = String((e as Error).message || e)
    const detail = e instanceof GgFailure ? e.detail : null
    $.ui.toast(`gg: ${label} failed: ${message}`)
    const at = await $.clock.now()
    await update($, failure, (): Failure => ({ label, message, detail, at }))
  } finally {
    await update($, busy, () => null)
    await refresh($, recheck)
  }
}

const failed = (r: { ok: boolean; body: Record<string, unknown> }) => {
  if (r.ok) return null
  const message = String(r.body.error ?? 'gg refused it')
  failNow = { message, detail: JSON.stringify(r.body) }
  return message
}

/** What Claude needs to debug a failed panel action without asking. */
function debugBrief(f: Failure, s: Snapshot | null): string {
  return [
    `The gg panel's "${f.label}" action failed: ${f.message}`,
    '',
    f.detail ? 'What gg said, or the log tail:\n```\n' + f.detail + '\n```' : 'gg sent no detail.',
    '',
    `Session folder: ${s?.here ?? '?'} (repo ${s?.repo ?? '?'}, gg repo id ${s?.repoId ?? '?'}, checked out ${s?.checkedOut?.branch ?? s?.checkedOut?.sha ?? '?'}).`,
    'Where the code lives:',
    '- the panel: ~/.claude/mods/gg-panel/hooks/register.tsx (POSTs to gg at http://127.0.0.1:7345 with x-git-graph: 1)',
    '- gg server: ~/.claude/tools/git-graph.mjs (routes /api/claim, /api/backend, /api/dev, /api/install, /api/worktrees, /api/servers)',
    '- worktree claims: ~/.claude/tools/gg-claim.mjs (claimTree)',
    '',
    'Reproduce the failing call with curl against gg, find the cause, fix it in the source, and tell me what was wrong.',
    'gg restarts itself when git-graph.mjs changes, which stops the dev servers it runs; say so before editing it if any are running.',
  ].join('\n')
}

function thisChange(s: Snapshot): Change | null {
  let best: Change | null = null
  let len = -1
  for (const c of s.changes) {
    const p = c.worktree ? norm(c.worktree.path) : null
    if (p && inside(s.here, p) && p.length > len) {
      best = c
      len = p.length
    }
  }
  return best
}

const isOnPort = (s: Snapshot, c: Change) =>
  !!(s.onPort?.worktree && c.worktree && norm(s.onPort.worktree.path) === norm(c.worktree.path))

/** Mine, most relevant first: on the port, warm, with a session, with an open PR, unpushed. */
function rankMine(s: Snapshot, mine: Change[]): Change[] {
  const score = (c: Change) =>
    (isOnPort(s, c) ? 32 : 0) +
    (c.dev.status === 'warm' || c.dev.status === 'booting' ? 16 : 0) +
    (c.session ? 8 : 0) +
    (c.pr?.state === 'open' ? 4 : 0) +
    ((c.unpushed ?? 0) > 0 ? 2 : 0)
  return [...mine].sort((a, b) => score(b) - score(a))
}

const canMerge = (c: Change) =>
  !!c.pr && c.pr.state === 'open' && !c.pr.draft && c.pr.base === 'dev' && c.pr.checks === 'pass' && c.pr.mergeable !== 'CONFLICTING'

function prWords(c: Change): string {
  if (!c.pr) return (c.unpushed ?? 0) > 0 ? `no PR · ${c.unpushed} unpushed` : 'no PR'
  if (c.pr.state === 'merged') return `#${c.pr.number} merged`
  const checks = c.pr.checks === 'pass' ? ' ✓' : c.pr.checks === 'fail' ? ' ✗' : c.pr.checks === 'pending' ? ' …' : ''
  const review = c.pr.review === 'APPROVED' ? ' approved' : ''
  return `#${c.pr.number}${c.pr.draft ? ' draft' : ''}${checks}${review}`
}

const stageWords = (c: Change) =>
  `dev ${c.stages.dev ? '●' : '○'} uat ${c.stages.uat ? '●' : '○'} main ${c.stages.main ? '●' : '○'}`

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'gg', description: 'Open gg beside the chat' })
    void refresh($)
    $.clock.every(EVERY_MS, () => void refresh($))
    void $.ui.open({ id: PANE, title: 'gg' })
    return next(e)
  })

  on('command.run', { command: 'gg' }, async $ => {
    await refresh($)
    await $.ui.open({ id: PANE, title: 'gg' })
    return { text: 'gg opened beside the chat.' }
  })

  /* ---- the one line above the message box: this session's change ---- */
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, snapshot)
    const c = s ? thisChange(s) : null
    if (!s || !c || e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box gap={1}>
        <Text dimColor>gg</Text>
        <Text>{c.branch}</Text>
        {c.backend && <Text color={c.backend.label === 'prod' ? 'error' : undefined}>{c.backend.label}</Text>}
        {isOnPort(s, c) && <Text color="suggestion">● on :{s.onPort?.port}</Text>}
        <Text dimColor>{prWords(c)}</Text>
      </Box>
    )
  })

  /* ---- the pane ---- */
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const s = await read($, snapshot)
    const err = await read($, error)
    const working = await read($, busy)
    const failed_ = await read($, failure)
    const running = await read($, servers)

    if (!s)
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>gg</Text>
          <Text dimColor>{working ? `${working}…` : (err ?? 'Reading gg…')}</Text>
          {err === NOT_RUNNING && !working && (
            <Box gap={1} flexWrap="wrap">
              <Button key="start" label="Start gg" onPress={() => act($, 'Starting gg', () => startGg($), false)} />
              <Button key="retry" label="Try again" onPress={() => act($, 'Checking', async () => null, false)} />
              <Button
                key="copy"
                label="Copy command"
                onPress={async () => {
                  const r = await $.ui.copy({ text: START_COMMAND, surface: e.surface })
                  $.ui.toast(r.isCopied ? 'Copied' : `Couldn't copy: ${START_COMMAND}`)
                }}
              />
            </Box>
          )}
          {err === OLD_GG && !working && (
            <Box gap={1} flexWrap="wrap">
              <Button
                key="page"
                label="Open gg's page"
                onPress={() => act($, 'Opening', async () => (await shellOpen($, `Start-Process '${GG}'`), null), false)}
              />
              <Button key="retry" label="Try again" onPress={() => act($, 'Checking', async () => null, false)} />
            </Box>
          )}
        </Box>
      )

    // gg sends them newest edit first; older gg without `edited` falls back to the old ranking
    const mineAll = s.changes.filter(c => c.kind === 'mine')
    const mine = mineAll.some(c => c.edited) ? mineAll : rankMine(s, mineAll)
    const review = s.changes.filter(c => c.kind === 'review')
    const shipped = s.changes.filter(c => c.kind === 'shipped')
    const self = thisChange(s)
    const all = !!(await read($, showAll))
    const shownMine = all ? mine : mine.slice(0, MINE_SHOWN)
    if (self && !shownMine.includes(self)) shownMine.unshift(self)
    const hidden = mine.length - shownMine.length + Math.max(0, review.length - REVIEW_SHOWN) + Math.max(0, shipped.length - 3)
    const toggleAll = () => update($, showAll, v => !v)

    const preview = (c: Change) =>
      act($, 'preview', async () => {
        if (!c.worktree || c.worktree.id === null) return `${c.branch} has no worktree gg knows`
        const r = await post($, `/api/dev?repo=${c.worktree.id}`)
        return failed(r) ?? `${short(c.branch)} is on :${s.onPort?.port ?? 'the dev port'} now`
      })

    const load = (c: Change) =>
      act($, 'load', async () => {
        const target = c.pr ? String(c.pr.number) : c.branch
        const claimed = await post($, `/api/claim?repo=${s.repoId}&target=${encodeURIComponent(target)}`)
        const no = failed(claimed)
        if (no) return no
        if (claimed.body.busy) return `${c.branch} is checked out in ${claimed.body.name}, which is in use`
        const id = claimed.body.id
        if (typeof id !== 'number') return `loaded into ${claimed.body.name}; open gg to preview it`
        if (String(claimed.body.install ?? '').startsWith('needed')) {
          const inst = await post($, `/api/install?repo=${id}`)
          return failed(inst) ?? `loaded into ${claimed.body.name}; installing first, then press Preview`
        }
        const dev = await post($, `/api/dev?repo=${id}`)
        return failed(dev) ?? `${short(c.branch)} loaded into ${claimed.body.name} and on the dev port`
      })

    const merge = (c: Change) =>
      act($, 'merge', async () => {
        if (!c.pr) return null
        const yes = await $.ui.ask(`Merge PR #${c.pr.number} (${short(c.branch)}) into dev?`, ['Merge', 'Cancel'])
        if (yes !== 'Merge') return null
        const r = await post($, `/api/merge?repo=${s.repoId}&number=${c.pr.number}`)
        return failed(r) ?? `PR #${c.pr.number} merged into dev`
      })

    const setBackend = (c: Change, to: string) =>
      act($, 'backend', async () => {
        if (!c.worktree || c.worktree.id === null) return null
        let extra = ''
        if (c.worktree.main) {
          const yes = await $.ui.ask(`Point the main checkout at ${to}? This edits its .env.local.`, ['Yes', 'Cancel'])
          if (yes !== 'Yes') return null
          extra = '&main=1'
        }
        const r = await post($, `/api/backend?repo=${c.worktree.id}&to=${to}${extra}`)
        return failed(r) ?? `${short(c.branch)} now talks to ${to}`
      })

    // the newest origin/dev or origin/uat, in an idle tree, talking to prod, on the dev port
    const latest = (ref: 'dev' | 'uat') =>
      act($, `latest ${ref}`, async () => {
        // each step says what it is doing; the first press can take a minute while gg picks a tree
        const step = (what: string) => update($, busy, () => `latest ${ref}: ${what}`)
        $.ui.toast(`Getting the latest ${ref} onto :${s.onPort?.port ?? 'the dev port'}…`)
        await step('fetching and switching a worktree')
        const claimed = await post($, `/api/claim?repo=${s.repoId}&target=${ref}`)
        const no = failed(claimed)
        if (no) return no
        if (claimed.body.busy) return `latest ${ref} is in ${claimed.body.name}, which is in use; open gg to preview it there`
        const id = claimed.body.id
        if (typeof id !== 'number') return `latest ${ref} is in ${claimed.body.name}; open gg to preview it`
        await step(`pointing ${claimed.body.name} at prod`)
        const be = await post($, `/api/backend?repo=${id}&to=prod`)
        const beNo = failed(be)
        if (beNo) return `latest ${ref} is in ${claimed.body.name}, but its backend didn't switch: ${beNo}`
        if (String(claimed.body.install ?? '').startsWith('needed')) {
          const inst = await post($, `/api/install?repo=${id}`)
          return failed(inst) ?? `latest ${ref} is in ${claimed.body.name} on prod data; installing first, then press Preview`
        }
        await step('starting the dev server')
        const dev = await post($, `/api/dev?repo=${id}`)
        const devNo = failed(dev)
        if (devNo) return devNo
        // "starting" is not "up": say done only once Vite answers, and bring its log back if it dies
        await waitForDev($, id, step)
        return `latest ${ref} on prod data is live on :${s.onPort?.port ?? 'the dev port'} (${claimed.body.name})`
      })


    /* ---- look: B · status cards. Colour is state: a change's dot says what it needs ---- */

    type Tone = 'success' | 'warning' | 'error' | 'suggestion' | 'merged' | 'subtle'
    const toneOf = (c: Change): Tone => {
      if (isOnPort(s, c)) return 'suggestion'
      if (c.pr?.state === 'merged') return 'merged'
      if (c.pr?.state === 'open') {
        if (c.pr.checks === 'fail' || c.pr.mergeable === 'CONFLICTING') return 'error'
        if (c.pr.checks === 'pending') return 'warning'
        if (c.pr.checks === 'pass') return 'success'
      }
      return 'subtle'
    }
    const dot = (tone: Tone, key: string) => (
      <Text key={key} color={tone}>
        {tone === 'subtle' ? '○' : '●'}
      </Text>
    )
    const label = (text: string) => (
      <Text size="caption" weight="medium" dimColor>
        {text}
      </Text>
    )
    const chip = (key: string, text: string, color?: string) => (
      <Box key={key} borderStyle="round" borderDimColor paddingX={1}>
        <Text size="caption" color={color}>
          {text}
        </Text>
      </Box>
    )
    // prod is the normal case here, so only a tree on something else says so
    const otherBackend = (c: Change) => (c.backend && c.backend.label !== 'prod' ? c.backend.label : null)
    const stages = (c: Change) => (
      <Text size="caption" mono dimColor>
        dev{c.stages.dev ? '●' : '○'} uat{c.stages.uat ? '●' : '○'} main{c.stages.main ? '●' : '○'}
      </Text>
    )

    const row = (c: Change, isSelf: boolean) => (
      <Box flexDirection="column" key={'row-' + c.branch} paddingY={0}>
        <Box gap={1} justifyContent="space-between" alignItems="center">
          <Box gap={1} alignItems="center" flexShrink={1}>
            {dot(toneOf(c), 'dot-' + c.branch)}
            <Text weight={isSelf ? 'semibold' : 'regular'} wrap="truncate-end">
              {short(c.branch)}
            </Text>
            {isSelf && chip('here-' + c.branch, 'here')}
          </Box>
          <Box gap={1} alignItems="center">
            {otherBackend(c) && <Text size="caption" color="warning">{otherBackend(c)}</Text>}
            {isOnPort(s, c) ? (
              <Text size="caption" color="suggestion">
                on :{s.onPort?.port}
              </Text>
            ) : canMerge(c) ? (
              <Button key={'merge-' + c.branch} label="Merge" variant="primary" onPress={() => merge(c)} />
            ) : c.worktree && c.worktree.id !== null ? (
              <Button key={'preview-' + c.branch} label="Preview" onPress={() => preview(c)} />
            ) : null}
          </Box>
        </Box>
        <Box gap={1} justifyContent="space-between" paddingLeft={2}>
          <Text size="caption" dimColor wrap="truncate-end">
            {prWords(c)}
            {c.edited ? ` · ${ago(c.edited, s.at)}` : ''}
            {!isSelf && c.session ? ` · ${c.session.title}` : ''}
          </Text>
          {stages(c)}
        </Box>
        {/* Merge took Preview's place; keep Preview reachable for a mergeable tree */}
        {canMerge(c) && !isOnPort(s, c) && c.worktree && c.worktree.id !== null && (
          <Box paddingLeft={2}>
            <Button key={'preview2-' + c.branch} label="Preview" plain onPress={() => preview(c)} />
          </Box>
        )}
      </Box>
    )

    const card = (key: string, children: unknown[]) => (
      <Box key={key} flexDirection="column" gap={1} borderStyle="round" borderDimColor paddingX={1} paddingY={1}>
        {children as never}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        <Box justifyContent="space-between" alignItems="center">
          <Text size="heading" weight="semibold">
            gg · {s.repo}
          </Text>
          {err ? (
            <Text size="caption" color="error">
              ● gg not answering
            </Text>
          ) : (
            <Text size="caption" color={working ? 'suggestion' : 'success'}>
              {working ? '⟳ working' : '● live'}
            </Text>
          )}
        </Box>

        {/* what is happening right now, in full */}
        {working && (
          <Text size="caption" color="suggestion">
            {working}…
          </Text>
        )}

        {/* the last action that failed, with a way to hand it to Claude */}
        {failed_ && !working && (
          <Box flexDirection="column" gap={1} borderStyle="round" borderColor="error" paddingX={1} paddingY={1}>
            <Text color="error" weight="semibold">
              ✗ {failed_.label} failed
            </Text>
            <Text size="footnote">{failed_.message}</Text>
            <Box gap={1} flexWrap="wrap">
              <Button
                key="debug"
                label="Ask Claude to fix"
                variant="primary"
                onPress={async () => {
                  await update($, failure, () => null)
                  await $.prompt.submit({ text: debugBrief(failed_, s) })
                }}
              />
              <Button
                key="copy-failure"
                label="Copy details"
                onPress={async () => {
                  const r = await $.ui.copy({ text: debugBrief(failed_, s), surface: e.surface })
                  $.ui.toast(r.isCopied ? 'Copied' : "Couldn't copy")
                }}
              />
              <Button key="dismiss" label="Dismiss" plain onPress={() => update($, failure, () => null)} />
            </Box>
          </Box>
        )}

        {/* card 1: what this session's folder has checked out */}
        {card('here', [
          label(`Checked out here · ${s.checkedOut?.folder ?? self?.worktree?.name ?? '?'}`),
          <Text key="here-branch" mono weight="semibold" color={s.checkedOut && !s.checkedOut.branch ? 'warning' : undefined}>
            {s.checkedOut
              ? (s.checkedOut.branch ?? `no branch · detached at ${s.checkedOut.sha ?? '?'}`)
              : (self?.branch ?? 'not a git folder')}
          </Text>,
          <Box key="here-chips" gap={1} flexWrap="wrap" alignItems="center">
            {self?.backend && chip('be', self.backend.label, self.backend.label === 'prod' ? 'error' : 'success')}
            {self && chip('pr', self.pr ? prWords(self) : 'no PR')}
            {self && (self.unpushed ?? 0) > 0 && chip('up', `${self.unpushed} unpushed`, 'warning')}
            {self && stages(self)}
          </Box>,
          self && self.worktree ? (
            <Box key="here-backend" gap={1} alignItems="center" flexWrap="wrap">
              <Text size="caption" dimColor>
                Switch backend
              </Text>
              {['prod', 'uat', 'dev']
                .filter(to => self.backend?.label !== to)
                .map(to => (
                  <Button key={'be-' + to} label={to} plain onPress={() => setBackend(self, to)} />
                ))}
            </Box>
          ) : null,
        ])}

        {/* card 2: what is running, and the quick way to put dev or uat on prod data */}
        {card('servers', [
          <Box key="srv-head" justifyContent="space-between" alignItems="center">
            {label(`Dev servers · ${running ? `${running.length} running` : 'reading…'}`)}
            <Text size="caption" dimColor>
              :{s.onPort?.port ?? '—'} {s.onPort ? (short(s.onPort.branch ?? '') || s.onPort.worktree?.name) : 'free'}
            </Text>
          </Box>,
          ...(running ?? []).map(sv => (
            <Box key={'srv-' + sv.pid} justifyContent="space-between" alignItems="center" gap={1}>
              <Box gap={1} alignItems="center" flexShrink={1}>
                <Text color={sv.live ? 'suggestion' : 'success'}>●</Text>
                <Text mono tabular weight="medium">
                  {sv.port}
                </Text>
                <Text wrap="truncate-end">{sv.branch ? short(sv.branch) : `${sv.name} (detached)`}</Text>
                {sv.backend && sv.backend.label !== 'prod' && (
                  <Text size="caption" color="warning">
                    {sv.backend.label}
                  </Text>
                )}
              </Box>
              <Button
                key={'open-' + sv.pid}
                label="Open"
                plain
                onPress={() => act($, 'open', async () => (await shellOpen($, `Start-Process '${sv.url}'`), null), false)}
              />
            </Box>
          )),
          running && running.length === 0 ? (
            <Text key="srv-none" size="caption" dimColor>
              Nothing running in this repo's worktrees.
            </Text>
          ) : null,
          <Box key="srv-latest" gap={1} alignItems="center" flexWrap="wrap">
            <Button key="latest-dev" label="Latest dev" onPress={() => latest('dev')} />
            <Button key="latest-uat" label="Latest uat" onPress={() => latest('uat')} />
            <Text size="caption" dimColor>
              on prod data, on :{s.onPort?.port ?? 5173}
            </Text>
          </Box>,
        ])}

        {/* your changes, newest edit first */}
        <Box justifyContent="space-between" alignItems="center">
          {label(`Your changes · ${mine.length}`)}
          {(hidden > 0 || all) && (
            <Button key="show-all" label={all ? 'Show fewer' : `Show all · ${hidden} more`} plain onPress={toggleAll} />
          )}
        </Box>
        <Box flexDirection="column" gap={1}>
          {shownMine.map(c => row(c, c === self))}
        </Box>
        {!all && mine.length > shownMine.length && (
          <Button key="show-all-mine" label={`Show ${mine.length - shownMine.length} more`} plain onPress={toggleAll} />
        )}

        {label(`To review · ${review.length}`)}
        {review.length === 0 && (
          <Text size="caption" dimColor>
            Nothing waiting on you.
          </Text>
        )}
        <Box flexDirection="column" gap={1}>
          {(all ? review : review.slice(0, REVIEW_SHOWN)).map(c => (
            <Box flexDirection="column" key={'rev-' + c.branch}>
              <Box gap={1} justifyContent="space-between" alignItems="center">
                <Box gap={1} alignItems="center" flexShrink={1}>
                  {dot(toneOf(c), 'rdot-' + c.branch)}
                  <Text wrap="truncate-end">{short(c.branch)}</Text>
                </Box>
                {isOnPort(s, c) ? (
                  <Text size="caption" color="suggestion">
                    on :{s.onPort?.port}
                  </Text>
                ) : (
                  <Button key={'load-' + c.branch} label="Load + preview" onPress={() => load(c)} />
                )}
              </Box>
              <Box paddingLeft={2}>
                <Text size="caption" dimColor>
                  {c.author ?? '?'} · {prWords(c)}
                </Text>
              </Box>
            </Box>
          ))}
        </Box>

        {shipped.length > 0 && label(`Shipped · ${shipped.length}`)}
        <Box flexDirection="column">
          {(all ? shipped : shipped.slice(0, 3)).map(c => (
            <Box key={'ship-' + c.branch} justifyContent="space-between" gap={1}>
              <Box gap={1} alignItems="center" flexShrink={1}>
                <Text color="merged">●</Text>
                <Text size="footnote" dimColor wrap="truncate-end">
                  {short(c.branch)}
                </Text>
              </Box>
              {stages(c)}
            </Box>
          ))}
        </Box>
      </Box>
    )
  })
}
