import { expect, test } from 'claude-code/testing'

import type { Change, Server } from '../types'

// The panel loads itself from gg and git. Answer both from fixtures, let it refresh, then draw the
// pane on each surface it can land on, press "Latest dev" against a gg that refuses, and read it all.
const change = (over: Partial<Change>): Change => ({
  branch: 'feature/x',
  title: null,
  kind: 'mine',
  author: 'me',
  worktree: { path: 'C:/wt-x', name: 'wt-x', id: 7, main: false },
  backend: { label: 'prod', url: 'https://api-prod.example' },
  dev: { status: 'off' },
  pr: null,
  stages: { dev: false, uat: false, main: false },
  session: null,
  unpushed: null,
  edited: '2026-12-12T08:00:00Z',
  ...over,
})
const pr = (over: Partial<NonNullable<Change['pr']>>): NonNullable<Change['pr']> => ({
  number: 1792,
  state: 'open',
  draft: false,
  review: null,
  base: 'dev',
  mergeable: 'MERGEABLE',
  checks: 'pass',
  failing: [],
  ...over,
})

const HERE = 'C:/repo'
const changes = {
  repo: 'liveintent-panel',
  onPort: null,
  changes: [
    change({ branch: 'design/ph-polish', worktree: { path: HERE, name: 'liveintent-panel', id: 0, main: true }, unpushed: 1 }),
    change({ branch: 'feature/zero-credit-one-state', pr: pr({}) }),
    change({ branch: 'feature/play-signals-filters', pr: pr({ number: 1781, checks: 'pending' }) }),
    change({ branch: 'feature/broken', pr: pr({ number: 1700, checks: 'fail' }), backend: { label: 'uat', url: 'https://api-uat.example' } }),
    change({ branch: 'feature/review-me', kind: 'review', author: 'aman', worktree: null, pr: pr({ number: 1588 }) }),
    change({ branch: 'feature/shipped', kind: 'shipped', pr: pr({ state: 'merged' }), stages: { dev: true, uat: true, main: false } }),
  ],
}
const servers: Server[] = [
  { pid: 1, port: 5303, url: 'http://localhost:5303', path: 'C:/wt-a', name: 'wt-a', branch: 'feature/sources-pixel-field', detached: false, gg: false, live: false, backend: { label: 'prod', url: '' } },
  { pid: 2, port: 5381, url: 'http://localhost:5381', path: 'C:/wt-b', name: 'wt-b', branch: null, detached: true, gg: false, live: false, backend: { label: 'dev', url: '' } },
]

const json = (status: number, body: unknown) => ({ value: { status, ok: status < 400, headers: {}, text: JSON.stringify(body) } }) as never
const ran = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: "" } }) as never

for (const surface of ['desktop', 'terminal'] as const)
  test(`the pane draws every section on ${surface}`, { timeoutMs: 20000 }, async ($, on) => {
    on('http.fetch', async (_$, e) => {
      const u = e.url
      if (u.includes('/api/repos')) return json(200, { repos: [{ id: 0, path: HERE }] })
      if (u.includes('/api/changes')) return json(200, changes)
      if (u.includes('/api/servers')) return json(200, { servers })
      if (u.includes('/api/claim')) return json(409, { error: 'every worktree is in use' })
      return json(404, { error: 'not in this test' })
    })
    on('process.run', async (_$, e) => {
      const a = e.argv.join(' ')
      if (a.includes('--show-toplevel')) return ran(HERE + '\n')
      if (a.includes('--show-current')) return ran('design/ph-polish\n')
      if (a.includes('--short')) return ran('abc1234\n')
      return ran('')
    })
    // calls on $ the panel makes that no plugin answers here
    const answer = on as unknown as (event: string, hook: () => Promise<unknown>) => void
    answer('session.cwd', async () => ({ value: HERE }))
    answer('ui.open', async () => ({ value: { isPlaced: true } }))
    answer('ui.toast', async () => ({ value: undefined }))
    answer('clock.now', async () => ({ value: Date.parse('2026-12-12T09:00:00Z') }))
    answer('clock.sleep', async () => ({ value: undefined }))

    await $.command.run({ command: 'gg' } as never) // awaits the panel's refresh
    const ui = await $.ui.mount({ plugin: 'gg-panel', surface, component: 'Pane', requestId: 'gg', props: { title: 'gg', isFocused: true } } as never)
    for (let i = 0; i < 5; i++) await Promise.resolve() // the servers read lands just after
    await ui.redraw()
    let tree = JSON.stringify(await ui.drawn())
    for (const shown of [
      'design/ph-polish',
      '1 unpushed',
      'Dev servers',
      '5303',
      'sources-pixel-field',
      'Latest dev',
      'Your changes',
      'zero-credit-one-state',
      'Merge',
      'To review',
      'Load + preview',
      'Shipped',
    ])
      expect(tree).toContain(shown)
    expect(tree).toContain('uat') // the one tree off prod says so on its row

    await ui.press({ key: 'latest-dev' } as never)
    tree = JSON.stringify(await ui.drawn())
    expect(tree).toContain('" failed"')
    expect(tree).toContain('every worktree is in use')
    expect(tree).toContain('Ask Claude to fix')
  })
