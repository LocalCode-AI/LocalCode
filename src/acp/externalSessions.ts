// Sessions of other agents that ran outside LocalCode, in a terminal: Claude
// Code keeps each one as JSONL under ~/.claude/projects, Codex under
// ~/.codex/sessions, Gemini CLI under ~/.gemini/tmp/<project>/chats and
// opencode in its SQLite database (or, before that, JSON files) under
// ~/.local/share/opencode. The desktop app lists the recent ones under each
// agent and can open one as a chat: its transcript becomes ACP updates, and the
// next message resumes it through the agent's adapter where the adapter can.
// All of it is only ever read, never written.

import { createReadStream, existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'fs'
import { createRequire } from 'module'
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
const geminiDir = () => join(process.env.GEMINI_CLI_HOME || userHome(), '.gemini')
/** opencode keeps its data in the XDG data folder, ~/.local/share on every system. */
const opencodeDir = () => join(process.env.XDG_DATA_HOME || join(userHome(), '.local', 'share'), 'opencode')
const OPENCODE_ID = /^ses_[A-Za-z0-9]{8,64}$/
const OPENCODE_MSG = /^msg_[A-Za-z0-9]{8,64}$/
/** A Gemini session file larger than this is not read whole. */
const GEMINI_MAX = 64 * 1024 * 1024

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
  // Gemini CLI
  read_many_files: 'read', write_file: 'edit', replace: 'edit', run_shell_command: 'execute', glob: 'search',
  search_file_content: 'search', grep_search: 'search', list_directory: 'search', web_fetch: 'fetch',
  google_web_search: 'fetch', save_memory: 'think', write_todos: 'think',
  // opencode
  read: 'read', edit: 'edit', multiedit: 'edit', write: 'edit', patch: 'edit', bash: 'execute', grep: 'search',
  list: 'search', codesearch: 'search', webfetch: 'fetch', websearch: 'fetch', task: 'think', todowrite: 'think', todoread: 'think',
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
  const path = input?.file_path ?? input?.filePath ?? input?.absolute_path ?? input?.notebook_path ?? input?.dir_path ?? input?.path
  const arg = typeof path === 'string' ? inFolder(path, cwd) : input?.command ?? input?.pattern ?? input?.url ?? input?.query ?? input?.description
  const a = Array.isArray(arg) ? arg.join(' ') : typeof arg === 'string' ? arg : ''
  return a ? `${name} ${oneLine(a).slice(0, 160)}` : name
}

/** Tools that replace text in a file (Claude, Gemini's replace, opencode's edit) and that write one whole. */
const EDITS = new Set(['Edit', 'MultiEdit', 'replace', 'edit', 'multiedit'])
const WRITES = new Set(['Write', 'write_file', 'write'])

function toolContent(name: string, input: any): unknown[] | undefined {
  const file = input?.file_path ?? input?.filePath
  if (typeof file !== 'string') return undefined
  if (EDITS.has(name)) {
    const edits = name === 'MultiEdit' || name === 'multiedit' ? (Array.isArray(input.edits) ? input.edits : []) : [input]
    return edits.slice(0, 5).map((e: any) => ({
      type: 'diff', path: file,
      oldText: cap(String(e?.old_string ?? e?.oldString ?? ''), DIFF_CAP), newText: cap(String(e?.new_string ?? e?.newString ?? ''), DIFF_CAP),
    }))
  }
  if (WRITES.has(name)) return [{ type: 'diff', path: file, oldText: null, newText: cap(String(input.content ?? ''), DIFF_CAP) }]
  return undefined
}

const resultText = (c: unknown): string => typeof c === 'string' ? c
  : Array.isArray(c) ? c.map((x: any) => (x?.type === 'text' ? String(x.text ?? '') : '')).join('') : ''

const text = (t: string) => ({ type: 'text', text: t })

/** Steps of one subagent's own transcript at most, so a long one does not crowd out the chat. */
const SUBAGENT_STEPS = 200

async function claudeTranscript(path: string, cwd: string): Promise<Update[]> {
  return withSubagents(await claudeSteps(path, cwd, false), path, cwd)
}

/**
 * Claude Code keeps each subagent's transcript next to the session (`<session>/subagents`), with a
 * `.meta.json` naming the call that started it and its type. Its steps go under that call, marked
 * as LocalCode marks its own subagents' steps, so the app draws them as a branch.
 */
async function withSubagents(out: Update[], path: string, cwd: string): Promise<Update[]> {
  const dir = join(path.replace(/\.jsonl$/i, ''), 'subagents')
  let names: string[]
  try { names = readdirSync(dir) } catch { return out }
  const calls = new Map<string, Update>()
  for (const u of out) if (u.sessionUpdate === 'tool_call' && typeof u.toolCallId === 'string') calls.set(u.toolCallId, u)
  const branches = new Map<string, Update[]>()
  for (const n of names) {
    if (!/^agent-[\w-]+\.meta\.json$/.test(n)) continue
    let meta: any
    try { meta = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { continue }
    const call = typeof meta?.toolUseId === 'string' ? meta.toolUseId : ''
    const head = calls.get(call)
    if (!head) continue
    // eslint-disable-next-line no-control-regex
    const type = String(meta.agentType ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || 'subagent'
    head._meta = { localcode: { subagent: type } }
    let steps: Update[]
    try { steps = await claudeSteps(join(dir, n.replace(/\.meta\.json$/, '.jsonl')), cwd, true) } catch { continue }
    const own = steps.filter((u) => u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update').slice(-SUBAGENT_STEPS)
    branches.set(call, own.map((u) => ({ ...u, _meta: { localcode: { parent: call, subagent: type } } })))
  }
  if (!branches.size) return out
  const merged: Update[] = []
  for (const u of out) {
    merged.push(u)
    const b = u.sessionUpdate === 'tool_call' && typeof u.toolCallId === 'string' ? branches.get(u.toolCallId) : undefined
    if (b) merged.push(...b)
  }
  return merged
}

/** One Claude Code transcript as updates: the session's own lines, or (`sidechain`) a subagent's. */
async function claudeSteps(path: string, cwd: string, sidechain: boolean): Promise<Update[]> {
  const out: Update[] = []
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    const o = parse(line)
    if (!o || Boolean(o.isSidechain) !== sidechain) continue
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
  return out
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

async function codexTranscript(path: string, cwd: string): Promise<Update[]> {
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
  return out
}

// ── Gemini CLI ───────────────────────────────────────────────────────────────

interface GeminiRecord { sessionId?: unknown; summary?: unknown; directories?: unknown; kind?: unknown; messages: any[] }
type GeminiFile = { path: string; mtime: number; size: number; cwd: string }

/**
 * A Gemini CLI session file as the CLI itself reads it back: one JSON object (older versions), or
 * JSONL with a header line, message lines (a later line with the same id replaces the earlier one),
 * `$set` metadata, `$rewindTo` (drops that message and all after it) and `$patch` lines.
 */
export function geminiRecord(raw: string): GeminiRecord | null {
  const t = raw.trim()
  if (!t) return null
  const whole = parse(t)
  if (whole && Array.isArray(whole.messages)) return whole
  const meta: Record<string, unknown> = {}
  const msgs = new Map<string, any>()
  const patch = (p: any) => {
    const m = typeof p?.id === 'string' ? msgs.get(p.id) : undefined
    if (!m) return
    if (p.content !== undefined) m.content = p.content
    for (const tp of Array.isArray(p.toolCalls) ? p.toolCalls : []) {
      const tc = Array.isArray(m.toolCalls) ? m.toolCalls.find((x: any) => x?.id === tp?.id) : undefined
      if (tc && tp.result !== undefined) tc.result = tp.result
    }
  }
  for (const line of t.split('\n')) {
    const o = parse(line)
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue
    if (o.$set && typeof o.$set === 'object') {
      const { messages, ...rest } = o.$set
      Object.assign(meta, rest)
      if (Array.isArray(messages)) { msgs.clear(); for (const m of messages) if (typeof m?.id === 'string') msgs.set(m.id, m) }
    } else if (typeof o.$rewindTo === 'string') {
      let drop = false
      for (const id of [...msgs.keys()]) { if (id === o.$rewindTo) drop = true; if (drop) msgs.delete(id) }
    } else if (o.$patch && typeof o.$patch === 'object') {
      const p = o.$patch
      patch(p)
      for (const u of Array.isArray(p.updates) ? p.updates : []) patch(u)
      for (const id of Array.isArray(p.removeIds) ? p.removeIds : []) msgs.delete(id)
      if (Array.isArray(p.orderIds)) {
        const first = p.orderIds.filter((id: unknown) => typeof id === 'string' && msgs.has(id)).map((id: string) => [id, msgs.get(id)] as const)
        const rest = [...msgs].filter(([id]) => !p.orderIds.includes(id))
        msgs.clear()
        for (const [id, m] of [...first, ...rest]) msgs.set(id, m)
      }
    } else if (typeof o.id === 'string' && typeof o.type === 'string') {
      msgs.set(o.id, o)
    } else if (typeof o.sessionId === 'string') {
      Object.assign(meta, o)
    }
  }
  if (typeof meta.sessionId !== 'string') return null
  return { ...meta, messages: [...msgs.values()] }
}

/** The text of a Gemini part list: a string, a part, or parts (thoughts left out). */
function partsText(c: unknown): string {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map(partsText).join('')
  const p = c as { text?: unknown; thought?: unknown } | null
  return p && typeof p === 'object' && typeof p.text === 'string' && !p.thought ? p.text : ''
}

/** The project folder per Gemini temp folder name, from its own registry (projects.json). */
function geminiProjects(): Map<string, string> {
  const out = new Map<string, string>()
  try {
    const o = JSON.parse(readFileSync(join(geminiDir(), 'projects.json'), 'utf8'))
    for (const [folder, id] of Object.entries(o?.projects ?? {})) if (typeof id === 'string') out.set(id, folder)
  } catch { /* none yet */ }
  return out
}

function geminiFiles(): GeminiFile[] {
  const root = join(geminiDir(), 'tmp')
  let dirs: string[]
  try { dirs = readdirSync(root) } catch { return [] }
  const known = geminiProjects()
  const out: GeminiFile[] = []
  for (const d of dirs) {
    let names: string[]
    try { names = readdirSync(join(root, d, 'chats')) } catch { continue }
    let cwd = known.get(d) ?? ''
    try { cwd = readFileSync(join(root, d, '.project_root'), 'utf8').trim() || cwd } catch { /* older versions: the registry, or the session's own folders */ }
    for (const n of names) {
      // Sessions of subagents sit in folders of their own: only the main ones are listed.
      if (!/^session-[\w.-]+\.jsonl?$/.test(n)) continue
      const path = join(root, d, 'chats', n)
      try {
        const st = statSync(path)
        if (st.isFile()) out.push({ path, mtime: st.mtimeMs, size: st.size, cwd })
      } catch { /* gone meanwhile */ }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

function readGemini(f: { path: string; size: number }): GeminiRecord | null {
  if (f.size > GEMINI_MAX) return null
  const r = geminiRecord(readFileSync(f.path, 'utf8'))
  return r && typeof r.sessionId === 'string' && UUID.test(r.sessionId) && r.kind !== 'subagent' ? r : null
}

const geminiCwd = (f: GeminiFile, r: GeminiRecord) =>
  f.cwd || (Array.isArray(r.directories) && typeof r.directories[0] === 'string' ? r.directories[0] : '')

const geminiPrompt = (m: any): string | null => {
  if (m?.type !== 'user') return null
  const t = partsText(m.displayContent ?? m.content)
  return isPrompt(t) ? t : null
}

function geminiSummary(f: GeminiFile): ExternalSession | null {
  return summary(f, () => {
    const r = readGemini(f)
    if (!r) return null
    const cwd = geminiCwd(f, r)
    let prompt: string | null = null
    for (const m of r.messages) if ((prompt = geminiPrompt(m))) break
    const title = typeof r.summary === 'string' && r.summary.trim() ? r.summary : prompt
    if (!cwd || !title) return null
    return { agent: 'gemini', sessionId: r.sessionId as string, title: titleOf(title), cwd, updatedAt: f.mtime, live: false, source: 'terminal' }
  })
}

function geminiSessions(now: number): ExternalSession[] {
  const out: ExternalSession[] = []
  for (const f of geminiFiles()) {
    if (out.length >= PER_AGENT) break
    const s = geminiSummary(f)
    if (s) out.push({ ...s, updatedAt: f.mtime, live: now - f.mtime < LIVE_MS })
  }
  return out
}

/** What a Gemini tool call gave back: its display text, else the function response. */
function geminiResult(tc: any): string {
  if (typeof tc?.resultDisplay === 'string') return tc.resultDisplay
  const parts = Array.isArray(tc?.result) ? tc.result : tc?.result ? [tc.result] : []
  return parts.map((p: any) => {
    const r = p?.functionResponse?.response
    return typeof r?.output === 'string' ? r.output : typeof r?.error === 'string' ? r.error : typeof p?.text === 'string' ? p.text : ''
  }).join('')
}

function geminiTranscript(r: GeminiRecord, cwd: string): Update[] {
  const out: Update[] = []
  for (const m of r.messages) {
    const typed = geminiPrompt(m)
    if (typed !== null) { out.push({ sessionUpdate: 'user_message_chunk', content: text(typed) }); continue }
    if (m?.type !== 'gemini') continue
    const thought = (Array.isArray(m.thoughts) ? m.thoughts : [])
      .map((t: any) => [t?.subject, t?.description].filter((x) => typeof x === 'string' && x.trim()).join('\n')).filter(Boolean).join('\n\n')
    if (thought) out.push({ sessionUpdate: 'agent_thought_chunk', content: text(thought) })
    const said = partsText(m.content)
    if (said) out.push({ sessionUpdate: 'agent_message_chunk', content: text(said) })
    for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
      if (typeof tc?.id !== 'string') continue
      const name = String(tc.name ?? 'tool')
      const args = tc.args && typeof tc.args === 'object' ? tc.args : {}
      const content = toolContent(name, args)
      out.push({ sessionUpdate: 'tool_call', toolCallId: tc.id, title: toolTitle(name, args, cwd), kind: KIND[name] ?? 'other', status: 'in_progress', ...(content ? { content } : {}) })
      if (tc.status === 'success' || tc.status === 'error' || tc.status === 'cancelled') {
        const t = geminiResult(tc)
        out.push({ sessionUpdate: 'tool_call_update', toolCallId: tc.id, status: tc.status === 'success' ? 'completed' : 'failed', ...(t ? { content: [{ type: 'content', content: text(cap(t, OUTPUT_CAP)) }] } : {}) })
      }
    }
  }
  return out
}

// ── opencode ─────────────────────────────────────────────────────────────────

type OcSession = { id: string; cwd: string; title: string; updated: number }
type OcMessage = { role: string; parts: any[] }

let sqliteModule: any | null | undefined
/** node:sqlite (Node 22.5 and later); null where this Node has none, and opencode's database is skipped. */
function sqlite(): any | null {
  if (sqliteModule !== undefined) return sqliteModule
  const warn = process.emitWarning
  try {
    // Node 22 calls it experimental on stderr, which is no news to the person reading the log.
    process.emitWarning = ((w: unknown, ...rest: unknown[]) =>
      /sqlite/i.test(String((w as { message?: unknown })?.message ?? w)) ? undefined : (warn as (...a: unknown[]) => void).call(process, w, ...rest)) as typeof process.emitWarning
    sqliteModule = createRequire(import.meta.url)('node:sqlite')
  } catch {
    sqliteModule = null
  } finally {
    process.emitWarning = warn
  }
  return sqliteModule
}

const opencodeDb = () => join(opencodeDir(), 'opencode.db')
const opencodeStore = () => join(opencodeDir(), 'storage')

/**
 * Runs `fn` on opencode's database, opened read only and closed right after, so opencode's own
 * writes are never held up. undefined when it cannot be read now (locked, or a schema this does
 * not know): the caller tries again later.
 */
function withDb<T>(fn: (db: any) => T): T | undefined {
  const mod = sqlite()
  if (!mod || !existsSync(opencodeDb())) return undefined
  let db: any
  try {
    db = new mod.DatabaseSync(opencodeDb(), { readOnly: true, timeout: 250 })
    return fn(db)
  } catch {
    return undefined
  } finally {
    try { db?.close() } catch { /* never opened */ }
  }
}

/** opencode names a session by its date until it has a title of its own. */
const UNTITLED = /^(New|Child) session - \d{4}-\d{2}-\d{2}T/

const ocPrompt = (m: OcMessage): string | null => {
  if (m.role !== 'user') return null
  const t = m.parts.filter((p) => p?.type === 'text' && !p.synthetic && !p.ignored).map((p) => String(p.text ?? '')).join('\n')
  return isPrompt(t) ? t : null
}

function firstPrompt(msgs: OcMessage[]): string {
  for (const m of msgs) { const t = ocPrompt(m); if (t) return t }
  return ''
}

/** Message rows joined with their parts, in order, as messages. */
function ocGroup(rows: Array<{ id: unknown; m: unknown; p: unknown }>): OcMessage[] {
  const out: OcMessage[] = []
  let last: { id: unknown; msg: OcMessage } | null = null
  for (const r of rows) {
    if (!last || last.id !== r.id) {
      const m = parse(String(r.m ?? ''))
      last = { id: r.id, msg: { role: String(m?.role ?? ''), parts: [] } }
      out.push(last.msg)
    }
    const p = typeof r.p === 'string' ? parse(r.p) : null
    if (p) last.msg.parts.push(p)
  }
  return out
}

const MESSAGES_SQL = 'SELECT m.id AS id, m.data AS m, p.data AS p FROM message m LEFT JOIN part p ON p.message_id = m.id WHERE m.session_id = ? ORDER BY m.time_created, m.id, p.id'

function ocSessionsDb(): OcSession[] | undefined {
  return withDb((db) => {
    const cols = new Set(db.prepare('PRAGMA table_info(session)').all().map((c: any) => c.name))
    // Sessions of subagents and archived ones are not shown in opencode's own list either.
    const where = ['1 = 1', ...(cols.has('parent_id') ? ['parent_id IS NULL'] : []), ...(cols.has('time_archived') ? ['time_archived IS NULL'] : [])]
    const rows = db.prepare(`SELECT id, directory, title, time_updated FROM session WHERE ${where.join(' AND ')} ORDER BY time_updated DESC LIMIT ${PER_AGENT}`).all()
    const first = db.prepare(`${MESSAGES_SQL} LIMIT 40`)
    return rows.map((r: any): OcSession => {
      let title = String(r.title ?? '')
      if (!title.trim() || UNTITLED.test(title)) title = firstPrompt(ocGroup(first.all(r.id)))
      return { id: String(r.id), cwd: String(r.directory ?? ''), title, updated: Number(r.time_updated) || 0 }
    })
  })
}

const listDir = (d: string) => { try { return readdirSync(d) } catch { return [] } }
const jsonIn = (dir: string): any[] => listDir(dir).filter((n) => n.endsWith('.json')).sort()
  .map((n) => { try { return JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { return null } }).filter(Boolean)

/** Messages of a session in opencode's older storage: one JSON file per session, message and part. */
function ocMessagesStore(id: string): OcMessage[] {
  if (!OPENCODE_ID.test(id)) return []
  return jsonIn(join(opencodeStore(), 'message', id))
    .filter((m) => typeof m?.id === 'string' && OPENCODE_MSG.test(m.id))
    .sort((a, b) => (Number(a.time?.created) || 0) - (Number(b.time?.created) || 0) || (a.id < b.id ? -1 : 1))
    .map((m) => ({ role: String(m.role ?? ''), parts: jsonIn(join(opencodeStore(), 'part', m.id)) }))
}

function ocSessionsStore(): OcSession[] {
  const root = join(opencodeStore(), 'session')
  const out: OcSession[] = []
  for (const project of listDir(root)) {
    for (const s of jsonIn(join(root, project))) {
      if (!OPENCODE_ID.test(String(s?.id)) || s.parentID || s.time?.archived) continue
      let title = String(s.title ?? '')
      if (!title.trim() || UNTITLED.test(title)) title = firstPrompt(ocMessagesStore(s.id))
      out.push({ id: s.id, cwd: String(s.directory ?? ''), title, updated: Number(s.time?.updated ?? s.time?.created) || 0 })
    }
  }
  return out
}

/** Changes whenever opencode writes: its database and the log it writes ahead. */
const ocSignature = () => [opencodeDb(), `${opencodeDb()}-wal`].map((p) => {
  try { const s = statSync(p); return `${s.mtimeMs}:${s.size}` } catch { return '-' }
}).join('|')

let ocCache: { sig: string; list: OcSession[] } | null = null

function ocAll(): OcSession[] {
  const sig = ocSignature()
  let fromDb: OcSession[] = []
  if (sig !== '-|-') {
    if (ocCache?.sig === sig) fromDb = ocCache.list
    else {
      const got = ocSessionsDb()
      // Locked just now: the last list it gave, and another try with the next call.
      if (got) { ocCache = { sig, list: got }; fromDb = got } else fromDb = ocCache?.list ?? []
    }
  }
  const seen = new Set(fromDb.map((s) => s.id))
  return [...fromDb, ...ocSessionsStore().filter((s) => !seen.has(s.id))]
}

function opencodeSessions(now: number): ExternalSession[] {
  const out: ExternalSession[] = []
  for (const s of ocAll().sort((a, b) => b.updated - a.updated)) {
    if (out.length >= PER_AGENT) break
    if (!OPENCODE_ID.test(s.id) || !s.cwd || !s.title.trim()) continue
    out.push({ agent: 'opencode', sessionId: s.id, title: titleOf(s.title), cwd: s.cwd, updatedAt: s.updated, live: now - s.updated < LIVE_MS, source: 'terminal' })
  }
  return out
}

/** The session's messages; throws while the database is locked, so nothing half read is shown. */
function ocMessages(id: string): OcMessage[] {
  if (!OPENCODE_ID.test(id)) return []
  if (existsSync(opencodeDb()) && sqlite()) {
    const rows = withDb((db) => db.prepare(MESSAGES_SQL).all(id))
    if (!rows) throw new Error('opencode is busy writing its sessions. Try again in a moment.')
    if (rows.length) return ocGroup(rows)
  }
  return ocMessagesStore(id)
}

function opencodeTranscript(msgs: OcMessage[], cwd: string): Update[] {
  const out: Update[] = []
  for (const m of msgs) {
    const typed = ocPrompt(m)
    if (typed !== null) { out.push({ sessionUpdate: 'user_message_chunk', content: text(typed) }); continue }
    if (m.role !== 'assistant') continue
    for (const p of m.parts) {
      if (p?.type === 'reasoning' && p.text) out.push({ sessionUpdate: 'agent_thought_chunk', content: text(String(p.text)) })
      else if (p?.type === 'text' && p.text && !p.synthetic && !p.ignored) out.push({ sessionUpdate: 'agent_message_chunk', content: text(String(p.text)) })
      else if (p?.type === 'tool' && typeof (p.callID ?? p.id) === 'string') {
        const state = p.state ?? {}
        // A call still being written has no input yet: it comes with the next read.
        if (state.status === 'pending') continue
        const id = String(p.callID ?? p.id)
        const name = String(p.tool ?? 'tool')
        const input = state.input && typeof state.input === 'object' ? state.input : {}
        const content = toolContent(name, input)
        out.push({ sessionUpdate: 'tool_call', toolCallId: id, title: toolTitle(name, input, cwd), kind: KIND[name] ?? 'other', status: 'in_progress', ...(content ? { content } : {}) })
        if (state.status === 'completed' || state.status === 'error') {
          const t = String((state.status === 'completed' ? state.output : state.error) ?? '')
          out.push({ sessionUpdate: 'tool_call_update', toolCallId: id, status: state.status === 'completed' ? 'completed' : 'failed', ...(t ? { content: [{ type: 'content', content: text(cap(t, OUTPUT_CAP)) }] } : {}) })
        }
      }
    }
  }
  return out
}

// ── All of them ──────────────────────────────────────────────────────────────

function sessionsOf(agent: ForeignKind, now: number): ExternalSession[] {
  return agent === 'claude' ? claudeSessions(now) : agent === 'codex' ? codexSessions(now) : agent === 'gemini' ? geminiSessions(now) : opencodeSessions(now)
}

/** The recent terminal sessions of the agents LocalCode can read, newest first. */
export function listExternalSessions(now = Date.now()): ExternalSession[] {
  return (['claude', 'codex', 'gemini', 'opencode'] as const).flatMap((a) => sessionsOf(a, now)).sort((a, b) => b.updatedAt - a.updatedAt)
}

/** Where a session is kept, found only among the agents' own folders (and opencode's database). */
type Where = { file: string } | { opencode: string }

function whereOf(agent: ForeignKind, sessionId: string): Where | null {
  if (agent === 'opencode') return OPENCODE_ID.test(sessionId) ? { opencode: sessionId } : null
  if (!UUID.test(sessionId)) return null
  if (agent === 'claude') {
    const root = join(claudeDir(), 'projects')
    let dirs: string[]
    try { dirs = readdirSync(root) } catch { return null }
    for (const d of dirs) {
      const p = join(root, d, `${sessionId}.jsonl`)
      try { if (statSync(p).isFile()) return { file: p } } catch { /* not in this project */ }
    }
    return null
  }
  if (agent === 'codex') {
    for (const f of codexFiles()) if (f.path.endsWith(`${sessionId}.jsonl`)) return { file: f.path }
    for (const f of codexFiles()) {
      const o = parse(peek(f.path, f.size).head[0] ?? '')
      if (o?.type === 'session_meta' && o.payload?.id === sessionId) return { file: f.path }
    }
    return null
  }
  for (const f of geminiFiles()) if (geminiSummary(f)?.sessionId === sessionId) return { file: f.path }
  return null
}

/** Every update the session has so far, nothing closed and nothing cut. */
async function transcriptOf(agent: ForeignKind, where: Where, cwd: string): Promise<Update[]> {
  if ('opencode' in where) return opencodeTranscript(ocMessages(where.opencode), cwd)
  if (agent === 'claude') return claudeTranscript(where.file, cwd)
  if (agent === 'codex') return codexTranscript(where.file, cwd)
  const st = statSync(where.file)
  const r = readGemini({ path: where.file, size: st.size })
  return r ? geminiTranscript(r, cwd) : []
}

/** Changes when the session's agent wrote to it. */
const signatureOf = (where: Where): string => {
  if ('opencode' in where) return ocSignature()
  try { const s = statSync(where.file); return `${s.mtimeMs}:${s.size}` } catch { return '-' }
}

/**
 * The session and its transcript as ACP updates; null when it is not there. `all` is the whole
 * transcript as read (nothing closed or cut), where following the session starts from.
 */
export async function readExternalSession(agent: ForeignKind, sessionId: string): Promise<{ session: ExternalSession; updates: Update[]; all: Update[] } | null> {
  const where = whereOf(agent, sessionId)
  if (!where) return null
  const session = sessionsOf(agent, Date.now()).find((s) => s.sessionId === sessionId)
  if (!session) return null
  const all = await transcriptOf(agent, where, session.cwd)
  const updates = closeOpen(all.map((u) => ({ ...u })), session.live)
  return { session, updates, all }
}

// ── Following a session still open in a terminal ─────────────────────────────

/** How often a followed session is looked at, and how long it may stay quiet before following ends. */
export const followTiming = { intervalMs: 1000, idleMs: LIVE_MS }

const isText = (u: Update) => (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk' || u.sessionUpdate === 'user_message_chunk')
  && (u.content as { type?: unknown })?.type === 'text'
const textIn = (u: Update) => String((u.content as { text?: unknown })?.text ?? '')

/**
 * What `next` has that `prev` had not, in order, each update once: a text that grew (opencode
 * writes an answer as it streams) comes as its new end only, and a call already shown is not
 * shown again.
 */
export function newUpdates(prev: Update[], next: Update[]): Update[] {
  const left = new Map<string, number>()
  for (const u of prev) { const k = JSON.stringify(u); left.set(k, (left.get(k) ?? 0) + 1) }
  const calls = new Set(prev.filter((u) => u.sessionUpdate === 'tool_call').map((u) => u.toolCallId))
  const fresh: Update[] = []
  for (const u of next) {
    const k = JSON.stringify(u)
    const n = left.get(k) ?? 0
    if (n > 0) left.set(k, n - 1)
    else fresh.push(u)
  }
  // The texts of before that are no longer there as they were: some may have grown.
  const grown: Update[] = []
  for (const u of prev) {
    const k = JSON.stringify(u)
    const n = left.get(k) ?? 0
    if (n > 0 && isText(u)) { grown.push(u); left.set(k, n - 1) }
  }
  const out: Update[] = []
  for (const u of fresh) {
    if (u.sessionUpdate === 'tool_call' && calls.has(u.toolCallId)) continue
    if (isText(u)) {
      const i = grown.findIndex((g) => g.sessionUpdate === u.sessionUpdate && textIn(u).startsWith(textIn(g)))
      if (i >= 0) {
        const more = textIn(u).slice(textIn(grown[i]).length)
        grown.splice(i, 1)
        if (more) out.push({ ...u, content: { type: 'text', text: more } })
        continue
      }
    }
    if (u.sessionUpdate === 'tool_call') calls.add(u.toolCallId)
    out.push(u)
  }
  return out
}

/**
 * Follows a session still open in a terminal: what its agent adds after `seen` (the transcript as
 * it was read) goes to `onNew`, once. Looks at the session every `followTiming.intervalMs` and only
 * reads it when it changed; ends by itself after `followTiming.idleMs` without a change (`onEnd`).
 * Returns the function that stops it, or null when the session is not there.
 */
export function followExternalSession(
  session: Pick<ExternalSession, 'agent' | 'sessionId' | 'cwd'>, seen: Update[], onNew: (u: Update[]) => void, onEnd: () => void,
): (() => void) | null {
  const where = whereOf(session.agent, session.sessionId)
  if (!where) return null
  let prev = seen
  let sig = signatureOf(where)
  let quietSince = Date.now()
  let busy = false
  let stopped = false
  const stop = () => { stopped = true; clearInterval(timer) }
  const timer = setInterval(() => {
    if (busy || stopped) return
    const now = signatureOf(where)
    if (now === sig) {
      if (Date.now() - quietSince >= followTiming.idleMs) { stop(); onEnd() }
      return
    }
    busy = true
    transcriptOf(session.agent, where, session.cwd).then((next) => {
      if (stopped) return
      sig = now
      quietSince = Date.now()
      const fresh = newUpdates(prev, next)
      prev = next
      if (fresh.length) onNew(fresh)
    }, () => { /* locked or mid-write: the next look tries again */ }).finally(() => { busy = false })
  }, followTiming.intervalMs)
  timer.unref?.()
  return stop
}
