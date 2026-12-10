/** One change as gg's GET /api/changes returns it (the fields this panel reads). */
export type Change = {
  branch: string
  title: string | null
  kind: 'mine' | 'review' | 'shipped'
  author: string | null
  worktree: { path: string; name: string; id: number | null; main: boolean } | null
  backend: { label: string; url: string } | null
  dev: { status: 'live' | 'warm' | 'booting' | 'off' }
  pr: {
    number: number
    state: 'open' | 'merged'
    draft: boolean
    review: string | null
    base: string
    mergeable: string | null
    checks: 'pass' | 'fail' | 'pending' | null
    failing: string[]
  } | null
  stages: { dev: boolean; uat: boolean; main: boolean }
  session: { title: string; state: string } | null
  unpushed: number | null
  /** when it was last touched (commit, checkout, or a Claude session in its tree); gg sorts by it */
  edited?: string | null
}

/** One running Vite dev server in this repo's trees, as gg's GET /api/servers returns it. */
export type Server = {
  pid: number
  port: number
  url: string
  path: string
  name: string
  branch: string | null
  detached: boolean
  gg: boolean
  live: boolean
  backend: { label: string; url: string } | null
}

/** The last action that failed, kept until it is dismissed, retried or handed to Claude. */
export type Failure = {
  label: string
  message: string
  /** logs or answers worth showing Claude */
  detail: string | null
  at: number
}

/** What the panel keeps between draws. */
export type Snapshot = {
  repo: string
  repoId: number
  onPort: { port: number; branch: string | null; worktree: { path: string; name: string; id: number | null } | null } | null
  changes: Change[]
  /** this session's folder, lower-cased with forward slashes */
  here: string
  /** what git says this session's folder has checked out, read directly rather than from gg's list */
  checkedOut?: { branch: string | null; sha: string | null; folder: string } | null
  at: number
}

declare module 'claude-code' {
  interface PluginState {
    'gg-panel': {
      snapshot: Snapshot | null
      error: string | null
      busy: string | null
      /** every change in each list, not the first few */
      showAll: boolean
      /** every dev server running in this repo's trees; null until first read */
      servers: Server[] | null
      failure: Failure | null
    }
  }
}
