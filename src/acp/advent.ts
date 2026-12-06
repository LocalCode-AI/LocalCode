// The advent calendar of the desktop app: the gifts that change a setting, installed by the agent,
// and "your year in code" read from your own commits.
//
//   _localcode/advent/install {gift, confirmed: true, from?, dbPath?}  installs one built-in gift
//   _localcode/advent/year    {folders, year?}                         your commits of a year
//
// The client only names a gift; what it writes is defined here, so no caller can slip a command
// of its own into a hook or a server. The client shows what a gift changes and asks first, as with
// MCP templates. Nothing is replaced: entries you already have stay as they are.

import { execFile } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { ConfigManager } from '../config/ConfigManager'
import { setUserRules, userRules, validateRules } from '../security/permissionRules'
import { RPC, type RpcPeer } from './rpc'

const bad = (message: string) => ({ code: RPC.INVALID_PARAMS, message })
const cm = () => ConfigManager.getInstance()

export const ADVENT_GIFTS = ['permissions-safe', 'hook-format', 'mcp-github', 'mcp-sqlite', 'threads-two', 'ollama-coder'] as const
export type AdventGift = (typeof ADVENT_GIFTS)[number]

/** Door 4: tests and lint without asking, edits always ask, no push, no rm -rf, no .env. */
export const SAFE_RULES = {
  allow: ['read', 'run_tests', 'shell(npm test)', 'shell(npm run lint:*)', 'shell(npm run build)', 'shell(git status)', 'shell(git diff:*)', 'shell(git log:*)'],
  ask: ['edit', 'shell(npm install:*)'],
  deny: ['shell(git push:*)', 'shell(rm -rf:*)', 'read(.env)', 'read(.env.*)'],
}
/** Door 8: the project's own Prettier after each edit; --no-install never downloads one. */
export const FORMAT_HOOK = { match: 'edit', run: 'npx --no-install prettier --write {file}' }
/** Door 11: GitHub's own MCP server, the token from the environment. */
export const GITHUB_SERVER = { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' } }
/** Door 1: what the coding model gets on top of the one it starts from. */
export const CODER_PARAMETERS = { num_ctx: 32768, temperature: 0.2, top_p: 0.9, repeat_penalty: 1.05 }
export const CODER_NAME = 'localcode-coder'

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/

type Installed = { done: string }

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** Adds rules to the user's own, each kind kept, nothing removed. A rule already elsewhere stays where it is. */
function addRules(extra: { allow?: string[]; ask?: string[]; deny?: string[] }): number {
  const cur = userRules()
  const have = new Set([...(cur.allow ?? []), ...(cur.ask ?? []), ...(cur.deny ?? [])])
  let added = 0
  const next = { allow: [...(cur.allow ?? [])], ask: [...(cur.ask ?? [])], deny: [...(cur.deny ?? [])] }
  for (const kind of ['deny', 'ask', 'allow'] as const) {
    for (const r of extra[kind] ?? []) if (!have.has(r)) { next[kind].push(r); have.add(r); added++ }
  }
  const ok = validateRules(next)
  if ('error' in ok) throw bad(ok.error)
  setUserRules(ok)
  return added
}

function addServer(name: string, entry: Record<string, unknown>): void {
  const mine = record(cm().get().mcpServers)
  if (Object.prototype.hasOwnProperty.call(mine, name)) throw bad(`You already have an MCP server called ${name}. Settings, Integrations, MCP servers shows it.`)
  cm().set({ mcpServers: { ...mine, [name]: entry } })
}

export async function installGift(gift: AdventGift, p: { from?: unknown; dbPath?: unknown }, fetcher: typeof fetch = fetch): Promise<Installed> {
  switch (gift) {
    case 'permissions-safe': {
      const n = addRules(SAFE_RULES)
      return { done: n ? `Added ${n} permission rules. Settings, Agent, Permission rules lists them.` : 'You have all of these rules already.' }
    }
    case 'hook-format': {
      const c = cm().get() as { hooks?: unknown }
      const hooks = record(c.hooks)
      const post = Array.isArray(hooks.postToolUse) ? (hooks.postToolUse as unknown[]) : []
      if (post.some((h) => record(h).run === FORMAT_HOOK.run)) return { done: 'This hook is set up already.' }
      cm().set({ hooks: { ...hooks, postToolUse: [...post, { ...FORMAT_HOOK }] } } as never)
      return { done: 'From the next edit on, each file the agent changes is formatted with your project’s Prettier.' }
    }
    case 'mcp-github': {
      addServer('github', { ...GITHUB_SERVER, headers: { ...GITHUB_SERVER.headers } })
      const token = typeof process.env.GITHUB_TOKEN === 'string' && process.env.GITHUB_TOKEN !== ''
      return { done: token ? 'GitHub is added. Start a new chat to use it.' : 'GitHub is added. It needs GITHUB_TOKEN in your environment before it can connect; then restart LocalCode.' }
    }
    case 'mcp-sqlite': {
      const db = typeof p.dbPath === 'string' ? p.dbPath : ''
      if (!db || !path.isAbsolute(db)) throw bad('Pick the database file.')
      let st: fs.Stats
      try { st = fs.statSync(db) } catch { throw bad(`${path.basename(db)} is not there.`) }
      if (!st.isFile()) throw bad(`${path.basename(db)} is not a file.`)
      addServer('sqlite', { command: 'uvx', args: ['mcp-server-sqlite', '--db-path', db] })
      addRules({ deny: ['mcp__sqlite__write_query', 'mcp__sqlite__create_table'] })
      return { done: `${path.basename(db)} is added, read only. It needs uv (uvx); start a new chat to use it.` }
    }
    case 'threads-two': {
      cm().set({ threads: { ...(cm().get().threads ?? {}), parallel: 2 } })
      return { done: 'Two threads now run at once. Set OLLAMA_NUM_PARALLEL=2 for Ollama too, then restart it.' }
    }
    case 'ollama-coder': {
      const llm = cm().get().llm
      if (llm.provider !== 'ollama') throw bad('This needs Ollama as your server. Settings, Model and server switches it.')
      const from = typeof p.from === 'string' ? p.from.trim() : ''
      if (!MODEL_NAME.test(from)) throw bad('Pick the model to start from.')
      const base = (llm.baseURL || 'http://localhost:11434').replace(/\/+$/, '')
      let res: Response
      try {
        res = await fetcher(`${base}/api/create`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: CODER_NAME, from, parameters: CODER_PARAMETERS, stream: false }),
          signal: AbortSignal.timeout(120_000),
        })
      } catch {
        throw bad(`Ollama is not reachable at ${base}.`)
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        const why = (() => { try { return String(JSON.parse(text).error || '') } catch { return '' } })()
        throw bad(why ? `Ollama said: ${why.slice(0, 200)}` : `Ollama answered ${res.status}. An older Ollama may not know this; update it, or use the Modelfile.`)
      }
      return { done: `${CODER_NAME} is ready. Pick it in the model menu.` }
    }
  }
}

/* ── Your year in code ──────────────────────────────────────────────────── */

export interface YearView {
  year: number
  commits: number
  days: number
  streak: number
  added: number
  removed: number
  files: number
  /** Commits per day, "YYYY-MM-DD". */
  perDay: Record<string, number>
  /** 0 to 11, the month with the most commits. */
  month: number
  /** 0 (Sunday) to 6. */
  weekday: number
  /** Projects with commits of yours in that year. */
  projects: string[]
}

const run = (cwd: string, args: string[], timeout = 15_000): Promise<string> =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, out) => resolve(err ? '' : String(out)))
  })

/** Reads one log of `@hash date` lines, each followed by its --shortstat line. */
export function readLog(text: string, year: number, seen: Set<string>, into: { perDay: Map<string, number>; added: number; removed: number; files: number }): number {
  let commits = 0
  let counting = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const head = /^@([0-9a-f]{7,64}) (\d{4}-\d{2}-\d{2})$/.exec(line)
    if (head) {
      counting = !seen.has(head[1]) && head[2].startsWith(`${year}-`)
      if (counting) { seen.add(head[1]); commits++; into.perDay.set(head[2], (into.perDay.get(head[2]) ?? 0) + 1) }
      continue
    }
    if (!counting) continue
    const f = /(\d+) files? changed/.exec(line)
    if (!f) continue
    into.files += Number(f[1])
    into.added += Number(/(\d+) insertions?\(\+\)/.exec(line)?.[1] ?? 0)
    into.removed += Number(/(\d+) deletions?\(-\)/.exec(line)?.[1] ?? 0)
  }
  return commits
}

export function summarise(year: number, perDay: Map<string, number>, t: { added: number; removed: number; files: number }, projects: string[]): YearView {
  const dates = [...perDay.keys()].sort()
  let streak = dates.length ? 1 : 0, runLen = 1
  for (let i = 1; i < dates.length; i++) {
    const gap = Math.round((Date.parse(`${dates[i]}T12:00:00Z`) - Date.parse(`${dates[i - 1]}T12:00:00Z`)) / 86_400_000)
    runLen = gap === 1 ? runLen + 1 : 1
    streak = Math.max(streak, runLen)
  }
  const byMonth = Array(12).fill(0), byDay = Array(7).fill(0)
  let commits = 0
  for (const [d, n] of perDay) {
    commits += n
    const at = new Date(`${d}T12:00:00Z`)
    byMonth[at.getUTCMonth()] += n
    byDay[at.getUTCDay()] += n
  }
  return {
    year, commits, days: perDay.size, streak, added: t.added, removed: t.removed, files: t.files,
    perDay: Object.fromEntries(dates.map((d) => [d, perDay.get(d)!])),
    month: byMonth.indexOf(Math.max(...byMonth)), weekday: byDay.indexOf(Math.max(...byDay)), projects,
  }
}

/** Your commits of `year` in the given folders: each folder's repository once, a commit once (worktrees share them). */
export async function yearInCode(folders: string[], year: number): Promise<YearView> {
  const roots = new Map<string, string>()
  for (const f of folders) {
    if (!path.isAbsolute(f)) continue
    try { if (!fs.statSync(f).isDirectory()) continue } catch { continue }
    const top = (await run(f, ['rev-parse', '--show-toplevel'], 5000)).trim()
    if (top && !roots.has(path.normalize(top).toLowerCase())) roots.set(path.normalize(top).toLowerCase(), top)
  }
  const seen = new Set<string>()
  const totals = { perDay: new Map<string, number>(), added: 0, removed: 0, files: 0 }
  const projects: string[] = []
  for (const top of roots.values()) {
    const email = (await run(top, ['config', 'user.email'], 5000)).trim()
    if (!email) continue
    const log = await run(top, [
      'log', '--all', `--since=${year}-01-01T00:00:00`, `--until=${year + 1}-01-01T00:00:00`, `--author=${email}`,
      '--date=short', '--pretty=format:@%H %ad', '--shortstat', '--no-color',
    ])
    if (readLog(log, year, seen, totals)) projects.push(path.basename(top))
  }
  return summarise(year, totals.perDay, totals, projects)
}

export function registerAdvent(peer: RpcPeer): void {
  peer.onRequest('_localcode/advent/install', async (p: any) => {
    if (!ADVENT_GIFTS.includes(p?.gift)) throw bad('Unknown gift.')
    // The client showed what changes and asked; a call without that changes nothing.
    if (p?.confirmed !== true) throw bad('confirmed must be true: show what the gift changes and ask first')
    return installGift(p.gift, p)
  })

  peer.onRequest('_localcode/advent/year', async (p: any) => {
    const folders = Array.isArray(p?.folders) ? p.folders.filter((f: unknown): f is string => typeof f === 'string').slice(0, 200) : []
    const year = Number.isInteger(p?.year) && p.year >= 2000 && p.year <= 2100 ? p.year : new Date().getFullYear()
    return yearInCode(folders, year)
  })
}
