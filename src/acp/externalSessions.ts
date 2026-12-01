// Sessions of other agents that ran outside LocalCode, in a terminal: Claude
// Code keeps each one as JSONL under ~/.claude/projects, Codex under
// ~/.codex/sessions. The desktop app lists the recent ones under each agent
// and can open one as a chat: its transcript becomes ACP updates, and the next
// message resumes it through the agent's adapter where the adapter can.

import { createReadStream, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'fs'
import { homedir } from 'os'
import { basename, join } from 'path'
import { createInterface } from 'readline'
import type { ForeignKind } from '../hub/foreign'
import { userHome } from '../shared/home'
import type { Update } from './agentChats'

export interface ExternalSession {
  agent: ForeignKind
  sessionId: string
  title: string
  cwd: string
  updatedAt: number
  /** Written to in the last few minutes: probably still open. */
  live: boolean
  /** Where it ran: the agent's command line, its desktop app, or an editor. */
  source: 'terminal' | 'desktop' | 'editor'
}

/** Every session the agents still keep is listed; this only stops a broken clock or a huge folder. */
const PER_AGENT = 2000
export const LIVE_MS = 10 * 60_000
/** How much of a file's start and end is read for its title and folder. */
const PEEK = 256 * 1024
const MAX_UPDATES = 4000
const OUTPUT_CAP = 4000
const DIFF_CAP = 20_000
const TITLE_MAX = 80
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(userHome(), '.claude')
const codexDir = () => process.env.CODEX_HOME || join(userHome(), '.codex')

const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '\n…' : s)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
function titleOf(text: string): string {
  const t = oneLine(text)
  if (t.length <= TITLE_MAX) return t
  const cut = t.lastIndexOf(' ', TITLE_MAX)
  return `${t.slice(0, cut > TITLE_MAX / 2 ? cut : TITLE_MAX).trimEnd()}…`
}
const parse = (line: string): any => { try { return JSON.parse(line) } catch { return null } }

/** The first and last PEEK bytes as lines; a line cut at either edge is dropped. */
function peek(path: string, size: number): { head: string[]; tail: string[] } {
  const fd = openSync(path, 'r')
  try {
    const read = (from: number, len: number) => {
      const buf = Buffer.alloc(len)
      const n = readSync(fd, buf, 0, len, from)
      return buf.subarray(0, n).toString('utf8')
    }
    const head = read(0, Math.min(PEEK, size)).split('\n')
    if (size > PEEK) head.pop()
    const tail = size > PEEK ? read(size - PEEK, PEEK).split('\n').slice(1) : head
    return { head, tail }
  } finally {
    closeSync(fd)
  }
}

/** Words the user typed, not the text a tool or the CLI put in their turn. */
const injected = /^\s*<(command-|local-command|system-reminder|task-notification|bash-|user-prompt-submit|environment_context|user_instructions)/
const isPrompt = (t: string) => !!t.trim() && !injected.test(t) && !/^# AGENTS\.md instructions/.test(t)

// ── Claude Code ──────────────────────────────────────────────────────────────

/** The text the user typed in a Claude Code `user` line, or null for meta and tool results. */
function claudeUserText(o: any): string | null {
  if (o?.type !== 'user' || o.isMeta || o.isSidechain) return null
  const c = o.message?.content
  if (typeof c === 'string') return isPrompt(c) ? c : null
  if (!Array.isArray(c)) return null
  const t = c.filter((x: any) => x?.type === 'text').map((x: any) => String(x.text ?? '')).join('\n')
  return isPrompt(t) ? t : null
}

const cache = new Map<string, { mtime: number; size: number; s: ExternalSession | null }>()

/**
 * The Claude desktop app's own records of its Claude Code sessions (title, archived), by the CLI
 * session id they point at. They live in its data folder: Claude-Data/<profile>/claude-code-sessions/
 * <account>/<org>/local_<id>.json under %LOCALAPPDATA% on Windows (and the usual app-data folders elsewhere).
 */
function claudeDesktopTitles(): Map<string, { title: string }> {
  const out = new Map<string, { title: string }>()
  const home = homedir()
  const bases = [process.env.LOCALAPPDATA, process.env.APPDATA, join(home, 'Library', 'Application Support'), join(home, '.config')].filter((b): b is string => !!b)
  const list = (d: string) => { try { return readdirSync(d) } catch { return [] } }
  for (const base of bases) {
    for (const app of list(base).filter((n) => /^claude/i.test(n))) {
      for (const profile of list(join(base, app))) {
        const root = join(base, app, profile, 'claude-code-sessions')
        for (const account of list(root)) {
          for (const org of list(join(root, account))) {
            for (const n of list(join(root, account, org))) {
              if (!/^local_.*\.json$/.test(n)) continue
              const path = join(root, account, org, n)
              const o = desktopRecord(path)
              if (o) out.set(o.cli, { title: o.title })
            }
          }
        }
      }
    }
  }
  return out
}

const desktopCache = new Map<string, { mtime: number; v: { cli: string; title: string } | null }>()
function desktopRecord(path: string): { cli: string; title: string } | null {
  let mtime = 0
  try { mtime = statSync(path).mtimeMs } catch { return null }
  const hit = desktopCache.get(path)
  if (hit && hit.mtime === mtime) return hit.v
  let v: { cli: string; title: string } | null = null
  try {
    const o = JSON.parse(readFileSync(path, 'utf8'))
    const cli = o?.lastAssistantCliSessionId ?? o?.cliSessionId
    if (typeof cli === 'string' && UUID.test(cli) && typeof o?.title === 'string' && o.title.trim()) v = { cli, title: o.title }
  } catch { v = null }
  desktopCache.set(path, { mtime, v })
  return v
}

function claudeSessions(now: number): ExternalSession[] {
  const desktop = claudeDesktopTitles()
  const root = join(claudeDir(), 'projects')
  let dirs: string[]
  try { dirs = readdirSync(root) } catch { return [] }
  const files: Array<{ path: string; mtime: number; size: number }> = []
  for (const d of dirs) {
    let names: string[]
    try { names = readdirSync(join(root, d)) } catch { continue }
    for (const n of names) {
      if (!n.endsWith('.jsonl') || !UUID.test(n.slice(0, -6))) continue
      const path = join(root, d, n)
      try {
        const st = statSync(path)
        if (st.isFile()) files.push({ path, mtime: st.mtimeMs, size: st.size })
      } catch { /* gone meanwhile */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime)
  const out: ExternalSession[] = []
  for (const f of files) {
    if (out.length >= PER_AGENT) break
    const s = summary(f, () => {
      const { head, tail } = peek(f.path, f.size)
      let cwd = '', prompt: string | null = null, title: string | null = null, entry = ''
      for (const l of head) {
        const o = parse(l)
        if (!o) continue
        if (!entry && typeof o.entrypoint === 'string') entry = o.entrypoint
        if (!cwd && typeof o.cwd === 'string' && !o.isSidechain) cwd = o.cwd
        prompt ??= claudeUserText(o)
        if (cwd && prompt) break
      }
      for (const l of tail) {
        const o = parse(l)
        if (o?.type === 'custom-title' && typeof o.customTitle === 'string') title = o.customTitle
        else if (o?.type === 'ai-title' && typeof o.aiTitle === 'string' && title === null) title = o.aiTitle
        else if (o?.type === 'summary' && typeof o.summary === 'string' && title === null) title = o.summary
      }
      if (!cwd || (!prompt && !title)) return null
      const source = /desktop/.test(entry) ? 'desktop' : /vscode|jetbrains|ide/.test(entry) ? 'editor' : 'terminal'
      return { agent: 'claude', sessionId: basename(f.path, '.jsonl'), title: titleOf(title ?? prompt ?? ''), cwd, updatedAt: f.mtime, live: false, source }
    })
    if (!s) continue
    // The desktop app keeps its own title (the one you see there, renamed or not).
    const app = desktop.get(s.sessionId)
    out.push({ ...s, ...(app ? { title: titleOf(app.title), source: 'desktop' as const } : {}), updatedAt: f.mtime, live: now - f.mtime < LIVE_MS })
  }
  return out
}

function summary(f: { path: string; mtime: number; size: number }, make: () => ExternalSession | null): ExternalSession | null {
  const hit = cache.get(f.path)
  if (hit && hit.mtime === f.mtime && hit.size === f.size) return hit.s
  let s: ExternalSession | null = null
  try { s = make() } catch { s = null }
  cache.set(f.path, { mtime: f.mtime, size: f.size, s })
  return s
}

const KIND: Record<string, string> = {
  Read: 'read', NotebookRead: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
  Bash: 'execute', PowerShell: 'execute', Grep: 'search', Glob: 'search', LS: 'search', WebFetch: 'fetch', WebSearch: 'fetch',
  Task: 'think', Agent: 'think', TodoWrite: 'think',
  shell: 'execute', exec_command: 'execute', apply_patch: 'edit', read_file: 'read', web_search: 'fetch',
}

/** A path inside the session's folder as the project sees it (src/app.ts); others as they are. */
export function inFolder(p: string, cwd: string): string {
  if (!cwd) return p
  const norm = (x: string) => x.replace(/\\/g, '/').replace(/\/+$/, '')
  const a = norm(p), base = norm(cwd)
  const win = /^[a-z]:\//i.test(base)
  const same = win ? a.toLowerCase().startsWith(base.toLowerCase() + '/') : a.startsWith(base + '/')
  return same ? a.slice(base.length + 1) : p
}

/** "Read src/app.ts", "Bash npm test": the tool and the one argument that says what it did. */
function toolTitle(name: string, input: any, cwd = ''): string {
  const path = input?.file_path ?? input?.notebook_path ?? input?.path
  const arg = typeof path === 'string' ? inFolder(path, cwd) : input?.command ?? input?.pattern ?? input?.url ?? input?.query ?? input?.description
  const a = Array.isArray(arg) ? arg.join(' ') : typeof arg === 'string' ? arg : ''
  return a ? `${name} ${oneLine(a).slice(0, 160)}` : name
}

function toolContent(name: string, input: any): unknown[] | undefined {
  if ((name === 'Edit' || name === 'MultiEdit') && typeof input?.file_path === 'string') {
    const edits = name === 'Edit' ? [input] : Array.isArray(input.edits) ? input.edits : []
    return edits.slice(0, 5).map((e: any) => ({ type: 'diff', path: input.file_path, oldText: cap(String(e?.old_string ?? ''), DIFF_CAP), newText: cap(String(e?.new_string ?? ''), DIFF_CAP) }))
  }
  if (name === 'Write' && typeof input?.file_path === 'string') {
    return [{ type: 'diff', path: input.file_path, oldText: null, newText: cap(String(input.content ?? ''), DIFF_CAP) }]
  }
  return undefined
}

const resultText = (c: unknown): string => typeof c === 'string' ? c
  : Array.isArray(c) ? c.map((x: any) => (x?.type === 'text' ? String(x.text ?? '') : '')).join('') : ''

const text = (t: string) => ({ type: 'text', text: t })

async function claudeTranscript(path: string, live: boolean, cwd: string): Promise<Update[]> {
  const out: Update[] = []
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    const o = parse(line)
    if (!o || o.isSidechain) continue
    if (o.type === 'user') {
      const typed = claudeUserText(o)
      if (typed !== null) { out.push({ sessionUpdate: 'user_message_chunk', content: text(typed) }); continue }
      const c = o.message?.content
      if (Array.isArray(c)) {
        for (const r of c) {
          if (r?.type !== 'tool_result' || typeof r.tool_use_id !== 'string') continue
          const t = resultText(r.content)
          out.push({
            sessionUpdate: 'tool_call_update', toolCallId: r.tool_use_id, status: r.is_error ? 'failed' : 'completed',
            ...(t ? { content: [{ type: 'content', content: text(cap(t, OUTPUT_CAP)) }] } : {}),
          })
        }
      }
    } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const b of o.message.content) {
        if (b?.type === 'text' && b.text) out.push({ sessionUpdate: 'agent_message_chunk', content: text(String(b.text)) })
        else if (b?.type === 'thinking' && b.thinking) out.push({ sessionUpdate: 'agent_thought_chunk', content: text(String(b.thinking)) })
        else if (b?.type === 'tool_use' && typeof b.id === 'string') {
          const name = String(b.name ?? 'tool')
          const content = toolContent(name, b.input)
          out.push({ sessionUpdate: 'tool_call', toolCallId: b.id, title: toolTitle(name, b.input, cwd), kind: KIND[name] ?? 'other', status: 'in_progress', ...(content ? { content } : {}) })
        }
      }
    }
  }
  return closeOpen(out, live)
}

/**
 * A call whose result never came (the session was stopped) ends as failed, not running forever;
 * in a session still open in a terminal it may just be running.
 */
function closeOpen(out: Update[], live: boolean): Update[] {
  if (live) return out.length > MAX_UPDATES ? out.slice(-MAX_UPDATES) : out
  const done = new Set(out.filter((u) => u.sessionUpdate === 'tool_call_update').map((u) => u.toolCallId))
  for (const u of out) if (u.sessionUpdate === 'tool_call' && !done.has(u.toolCallId)) u.status = 'failed'
  return out.length > MAX_UPDATES ? out.slice(-MAX_UPDATES) : out
}

// ── Codex ────────────────────────────────────────────────────────────────────

function codexFiles(): Array<{ path: string; mtime: number; size: number }> {
  const root = join(codexDir(), 'sessions')
  const out: Array<{ path: string; mtime: number; size: number }> = []
  const walk = (dir: string, depth: number) => {
    let names: string[]
    try { names = readdirSync(dir) } catch { return }
    for (const n of names) {
      const p = join(dir, n)
      if (depth < 3) { walk(p, depth + 1); continue }
      if (!/^rollout-.*\.jsonl$/.test(n)) continue
      try {
        const st = statSync(p)
        if (st.isFile()) out.push({ path: p, mtime: st.mtimeMs, size: st.size })
      } catch { /* gone meanwhile */ }
    }
  }
  walk(root, 0)
  return out.sort((a, b) => b.mtime - a.mtime)
}

/** The text of a Codex `message` item from the user, or null. */
function codexUserText(p: any): string | null {
  if (p?.type !== 'message' || p.role !== 'user' || !Array.isArray(p.content)) return null
  const t = p.content.filter((c: any) => c?.type === 'input_text').map((c: any) => String(c.text ?? '')).join('\n')
  return isPrompt(t) ? t : null
}

function codexSessions(now: number): ExternalSession[] {
  const out: ExternalSession[] = []
  for (const f of codexFiles()) {
    if (out.length >= PER_AGENT) break
    const s = summary(f, () => {
      const { head } = peek(f.path, f.size)
      let id = '', cwd = '', prompt: string | null = null, origin = ''
      for (const l of head) {
        const o = parse(l)
        if (o?.type === 'session_meta') { id = String(o.payload?.id ?? ''); cwd = String(o.payload?.cwd ?? ''); origin = String(o.payload?.originator ?? '') }
        else if (o?.type === 'response_item') prompt ??= codexUserText(o.payload)
        if (id && cwd && prompt) break
      }
      if (!UUID.test(id) || !cwd || !prompt) return null
      const source = /vscode|ide/i.test(origin) ? 'editor' : /desktop|app/i.test(origin) ? 'desktop' : 'terminal'
      return { agent: 'codex', sessionId: id, title: titleOf(prompt), cwd, updatedAt: f.mtime, live: false, source }
    })
    if (s) out.push({ ...s, updatedAt: f.mtime, live: now - f.mtime < LIVE_MS })
  }
  return out
}

async function codexTranscript(path: string, live: boolean, cwd: string): Promise<Update[]> {
  const out: Update[] = []
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    const o = parse(line)
    if (o?.type !== 'response_item') continue
    const p = o.payload ?? {}
    const typed = codexUserText(p)
    if (typed !== null) out.push({ sessionUpdate: 'user_message_chunk', content: text(typed) })
    else if (p.type === 'message' && p.role === 'assistant' && Array.isArray(p.content)) {
      const t = p.content.filter((c: any) => c?.type === 'output_text').map((c: any) => String(c.text ?? '')).join('')
      if (t) out.push({ sessionUpdate: 'agent_message_chunk', content: text(t) })
    } else if (p.type === 'reasoning' && Array.isArray(p.summary)) {
      const t = p.summary.map((s: any) => String(s?.text ?? '')).join('\n')
      if (t) out.push({ sessionUpdate: 'agent_thought_chunk', content: text(t) })
    } else if ((p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') && typeof p.call_id === 'string') {
      const name = String(p.name ?? (p.type === 'local_shell_call' ? 'shell' : 'tool'))
      const input = typeof p.arguments === 'string' ? parse(p.arguments) ?? { command: p.arguments } : p.action ?? p.input ?? {}
      out.push({ sessionUpdate: 'tool_call', toolCallId: p.call_id, title: toolTitle(name, input, cwd), kind: KIND[name] ?? 'other', status: 'in_progress' })
    } else if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && typeof p.call_id === 'string') {
      const raw = typeof p.output === 'string' ? (parse(p.output)?.output ?? p.output) : resultText(p.output)
      const t = String(raw ?? '')
      out.push({ sessionUpdate: 'tool_call_update', toolCallId: p.call_id, status: 'completed', ...(t ? { content: [{ type: 'content', content: text(cap(t, OUTPUT_CAP)) }] } : {}) })
    }
  }
  return closeOpen(out, live)
}

// ── Both ─────────────────────────────────────────────────────────────────────

/** The recent terminal sessions of the agents LocalCode can read, newest first. */
export function listExternalSessions(now = Date.now()): ExternalSession[] {
  return [...claudeSessions(now), ...codexSessions(now)].sort((a, b) => b.updatedAt - a.updatedAt)
}

/** The session file, found only among the listed agents' own folders. */
function fileOf(agent: ForeignKind, sessionId: string): string | null {
  if (!UUID.test(sessionId)) return null
  if (agent === 'claude') {
    const root = join(claudeDir(), 'projects')
    let dirs: string[]
    try { dirs = readdirSync(root) } catch { return null }
    for (const d of dirs) {
      const p = join(root, d, `${sessionId}.jsonl`)
      try { if (statSync(p).isFile()) return p } catch { /* not in this project */ }
    }
    return null
  }
  if (agent === 'codex') {
    for (const f of codexFiles()) if (f.path.endsWith(`${sessionId}.jsonl`)) return f.path
    for (const f of codexFiles()) {
      const o = parse(peek(f.path, f.size).head[0] ?? '')
      if (o?.type === 'session_meta' && o.payload?.id === sessionId) return f.path
    }
  }
  return null
}

/** The session and its transcript as ACP updates; null when it is not there. */
export async function readExternalSession(agent: ForeignKind, sessionId: string): Promise<{ session: ExternalSession; updates: Update[] } | null> {
  const session = listExternalSessions().find((s) => s.agent === agent && s.sessionId === sessionId)
  const path = fileOf(agent, sessionId)
  if (!session || !path) return null
  const updates = agent === 'claude' ? await claudeTranscript(path, session.live, session.cwd) : await codexTranscript(path, session.live, session.cwd)
  return { session, updates }
}
