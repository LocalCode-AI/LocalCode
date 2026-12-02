// /usage: what LocalCode counted on this computer, from what it keeps anyway.
//
// The sources are the saved chats (desktop app and ACP, ~/.localcode/chats),
// the terminal's saved sessions (~/.localcode/sessions) and the chats with
// other agents (~/.localcode/agent-chats). Nothing is sent anywhere and
// nothing new is recorded beyond what a turn's end already carries: since
// /usage, also when it ended, the model that ran and the prompt tokens the
// server read. Where a number was never recorded it is left out, not guessed:
// older turns have no model, and are dated by their chat's last change.
//
// Shared by the TUI (/usage), the ACP command /usage and the desktop app's
// `_localcode/usage`.

import * as fs from 'fs'
import * as path from 'path'
import { AGENT_TITLES, agentChatsDir, isAgentChatId } from '../acp/agentChats'
import { acpToolKind, type AcpToolKind } from '../acp/toolKinds'
import { computeHunks } from '../agent/hunks'
import { localcodeHome } from '../shared/home'
import type { AgentMessage } from '../shared/types'
import { stripControl } from '../shared/utils'
import { chatsDir, loadChat, type StoredChat } from './chatStore'
import type { DiffInfo } from './events'

export type UsageRange = 'today' | '7d' | '30d'
export const USAGE_RANGES: readonly UsageRange[] = ['today', '7d', '30d']
export const RANGE_DAYS: Record<UsageRange, number> = { today: 1, '7d': 7, '30d': 30 }
export const RANGE_LABEL: Record<UsageRange, string> = { today: 'Today', '7d': 'Last 7 days', '30d': 'Last 30 days' }

/** Where a turn ran: a project chat, a quick chat, or the terminal (TUI). */
export type UsageArea = 'code' | 'chat' | 'terminal'

/** One file change: the file (never shown) and the lines it added and removed. */
interface FileChange { key: string; added: number; removed: number }

/**
 * One counted thing. A turn (`turn`) is one of your messages the model ran;
 * a step that is not one (a terminal tool step) only brings its tools and files.
 */
export interface UsageRecord {
  at: number
  /** false: no time was kept, `at` is its chat's last change. */
  dated: boolean
  turn: boolean
  /** Tokens the model wrote. */
  out: number
  /** Prompt tokens the server read; null when it never said. */
  in: number | null
  tps: number | null
  model: string | null
  ms: number | null
  tools: Array<[tool: string, calls: number, failed: number]>
  files: FileChange[]
  /** Same key, same record: a terminal session saved under two names counts once. */
  key?: string
}

export interface UsageSource { area: UsageArea; records: UsageRecord[] }
export interface AgentChatStamp { agent: string; updatedAt: number }

export interface UsageDay { day: string; turns: number; tokensOut: number; tokensIn: number | null }
export interface UsageModel { model: string | null; turns: number; tokensOut: number; medianTokensPerSec: number | null }
export interface UsageTool { tool: string; kind: AcpToolKind; calls: number; failed: number }
export interface UsageKind { kind: AcpToolKind; calls: number; failed: number }

export interface UsageReport {
  range: UsageRange
  timeZone: string
  /** Every day of the range, oldest first, as YYYY-MM-DD in `timeZone`. */
  days: UsageDay[]
  totals: {
    turns: number
    tokensOut: number
    /** null: no turn of the range has a count from the server. */
    tokensIn: number | null
  }
  /** Median, longest and summed turn time; null when no turn kept its duration. */
  turnTime: { medianMs: number; longestMs: number; totalMs: number } | null
  /** Most turns first; `model` null: turns from before the model was recorded. */
  models: UsageModel[]
  tools: UsageTool[]
  kinds: UsageKind[]
  files: { files: number; added: number; removed: number }
  /** LocalCode chats and terminal sessions with a turn in the range. */
  chats: Record<UsageArea, number>
  /** Chats with other agents changed in the range: their own tokens are theirs, not counted here. */
  agents: Array<{ agent: string; name: string; chats: number }>
  /** Turns of the range dated by their chat's last change (from before turns kept their time). */
  undated: number
  generatedAt: number
}

// ── Days ──────────────────────────────────────────────────────────────────────

const dayFormats = new Map<string, Intl.DateTimeFormat>()

/** The calendar day of `ts` in `timeZone`, as YYYY-MM-DD. */
export function dayKey(ts: number, timeZone: string): string {
  let f = dayFormats.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    dayFormats.set(timeZone, f)
  }
  const parts = f.formatToParts(new Date(ts))
  const part = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
  return `${part('year')}-${part('month')}-${part('day')}`
}

/** `key` moved by `n` calendar days (no clock involved, so no daylight saving step). */
export function shiftDay(key: string, n: number): string {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

/** The zone this computer runs in. */
export function localTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

/** An IANA zone name the runtime knows, or null. */
export function validTimeZone(tz: unknown): string | null {
  if (typeof tz !== 'string' || !tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    return null
  }
}

export function isUsageRange(x: unknown): x is UsageRange {
  return typeof x === 'string' && (USAGE_RANGES as readonly string[]).includes(x)
}

/** "/usage 30d", "/usage month", "/usage 7": the range asked for; null when the word is not one. */
export function parseUsageRange(arg: string): UsageRange | null {
  const a = arg.trim().toLowerCase().replace(/\s+/g, '')
  if (!a || a === '7d' || a === '7' || a === 'week' || a === '7days') return '7d'
  if (a === 'today' || a === '1d' || a === 'day' || a === '1') return 'today'
  if (a === '30d' || a === '30' || a === 'month' || a === '30days') return '30d'
  return null
}

// ── Reading what was kept ─────────────────────────────────────────────────────

/** Lines a change added and removed, the way the diff view counts them. */
function lineCounts(oldText: string, newText: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const h of computeHunks(oldText, newText)) {
    added += h.newLines.length
    removed += h.oldLines.length
  }
  return { added, removed }
}

function diffChange(cwd: string, d: DiffInfo): FileChange {
  const { added, removed } = d.isNew ? { added: d.newText === '' ? 0 : d.newText.split('\n').length, removed: 0 } : lineCounts(d.oldText ?? '', d.newText ?? '')
  return { key: `${cwd}\u0000${d.path}`, added, removed }
}

const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null)
const text = (x: unknown): string | null => (typeof x === 'string' && x.trim() ? x.trim() : null)

function addTool(tools: Map<string, [number, number]>, tool: string, calls: number, failed: number): void {
  const t = tools.get(tool) ?? [0, 0]
  t[0] += calls
  t[1] += failed
  tools.set(tool, t)
}

const toolList = (tools: Map<string, [number, number]>): UsageRecord['tools'] => [...tools].map(([t, [c, f]]) => [t, c, f])

/**
 * A chat's turns from its transcript: each `done` closes one, with the tools
 * it called and the files it changed. Older turns without a time are dated by
 * the chat's last change; the prompt tokens of those come from the server's
 * counts of each request (`usage`) less what the model wrote.
 */
export function chatRecords(chat: Pick<StoredChat, 'cwd' | 'updatedAt' | 'transcript'>): UsageRecord[] {
  const out: UsageRecord[] = []
  let tools = new Map<string, [number, number]>()
  let files: FileChange[] = []
  let toolOf = new Map<string, string>()
  let seen = 0
  let seenAny = false
  for (const e of chat.transcript) {
    switch (e.kind) {
      case 'tool_call':
        toolOf.set(e.id, e.tool)
        addTool(tools, e.tool, 1, 0)
        break
      case 'tool_result': {
        const tool = toolOf.get(e.id)
        if (!e.success && tool) addTool(tools, tool, 0, 1)
        if (e.success && e.diff && typeof e.diff.path === 'string') files.push(diffChange(chat.cwd, e.diff))
        break
      }
      case 'usage':
        if (e.contextTokens > 0) { seen += e.contextTokens; seenAny = true }
        break
      case 'done': {
        const at = num(e.at)
        const outTokens = num(e.tokenCount) ?? 0
        const given = num(e.inputTokens)
        out.push({
          at: at ?? chat.updatedAt,
          dated: at !== null,
          turn: true,
          out: outTokens,
          in: given ?? (seenAny ? Math.max(0, seen - outTokens) : null),
          tps: num(e.tokensPerSec),
          model: text(e.model),
          ms: num(e.durationMs),
          tools: toolList(tools),
          files,
        })
        tools = new Map()
        files = []
        toolOf = new Map()
        seen = 0
        seenAny = false
        break
      }
    }
  }
  return out
}

/**
 * A terminal session's turns: each answer (`done` with its numbers) is one,
 * dated by its own time. Tool steps are counted where they happened, so a
 * stopped turn (which keeps no answer) still brings its steps.
 */
export function sessionRecords(messages: AgentMessage[]): UsageRecord[] {
  const out: UsageRecord[] = []
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const at = num(m.timestamp)
    if (at === null) continue
    const key = `${at}:${String(m.id)}:${m.type}`
    if (m.type === 'done' && (num(m.durationMs) !== null || num(m.tokenCount) !== null)) {
      out.push({
        at, dated: true, turn: true, key,
        out: num(m.tokenCount) ?? 0,
        in: num(m.inputTokens),
        tps: num(m.tokensPerSec),
        model: text(m.model),
        ms: num(m.durationMs),
        tools: [],
        files: [],
      })
    } else if (m.type === 'tool_result' && m.toolCall && typeof m.toolCall.tool === 'string' && m.toolResult) {
      const meta = m.toolResult.meta
      const files: FileChange[] = []
      if (m.toolResult.success && meta && typeof meta.diffPath === 'string' && (Array.isArray(meta.diffOld) || Array.isArray(meta.diffNew))) {
        const oldLines = Array.isArray(meta.diffOld) ? meta.diffOld : []
        const newLines = Array.isArray(meta.diffNew) ? meta.diffNew : []
        const { added, removed } = meta.diffIsNew ? { added: newLines.length, removed: 0 } : lineCounts(oldLines.join('\n'), newLines.join('\n'))
        files.push({ key: `\u0000${meta.diffPath}`, added, removed })
      }
      out.push({
        at, dated: true, turn: false, key,
        out: 0, in: null, tps: null, model: null, ms: null,
        tools: [[m.toolCall.tool, 1, m.toolResult.success ? 0 : 1]],
        files,
      })
    }
  }
  return out
}

/** Each source file read once per version (mtime and size), like the chat list. */
const cache = new Map<string, { mtimeMs: number; size: number; value: unknown }>()

function cached<T>(file: string, read: () => T): T | null {
  let st: fs.Stats
  try { st = fs.statSync(file) } catch { cache.delete(file); return null }
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value as T
  let value: T | null = null
  try { value = read() } catch { value = null }
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value })
  return value
}

function jsonFiles(dir: string): string[] {
  try { return fs.readdirSync(dir).filter((n) => n.endsWith('.json')) } catch { return [] }
}

/** Everything the store keeps, read from disk (only files changed since the last call are parsed). */
export function readUsageSources(): { sources: UsageSource[]; agentChats: AgentChatStamp[] } {
  const sources: UsageSource[] = []
  for (const n of jsonFiles(chatsDir())) {
    const id = n.slice(0, -5)
    const src = cached(path.join(chatsDir(), n), (): UsageSource | null => {
      const c = loadChat(id)
      return c ? { area: c.kind === 'chat' ? 'chat' : 'code', records: chatRecords(c) } : null
    })
    if (src) sources.push(src)
  }
  const sessions = path.join(localcodeHome(), 'sessions')
  for (const n of jsonFiles(sessions)) {
    const src = cached(path.join(sessions, n), (): UsageSource | null => {
      const parsed = JSON.parse(fs.readFileSync(path.join(sessions, n), 'utf-8'))
      return Array.isArray(parsed) ? { area: 'terminal', records: sessionRecords(parsed as AgentMessage[]) } : null
    })
    if (src) sources.push(src)
  }
  const agentChats: AgentChatStamp[] = []
  for (const n of jsonFiles(agentChatsDir())) {
    if (!isAgentChatId(n.slice(0, -5))) continue
    const stamp = cached(path.join(agentChatsDir(), n), (): AgentChatStamp | null => {
      const c = JSON.parse(fs.readFileSync(path.join(agentChatsDir(), n), 'utf-8'))
      return c && typeof c.agent === 'string' && c.agent in AGENT_TITLES && typeof c.updatedAt === 'number' ? { agent: c.agent, updatedAt: c.updatedAt } : null
    })
    if (stamp) agentChats.push(stamp)
  }
  return { sources, agentChats }
}

// ── Adding it up ──────────────────────────────────────────────────────────────

export function median(values: number[]): number | null {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** Names from outside the program (MCP tools) on one short, printable line. */
const label = (s: string) => stripControl(s).replace(/\s+/g, ' ').trim().slice(0, 64) || '?'

export interface UsageInput {
  sources: UsageSource[]
  agentChats: AgentChatStamp[]
  range: UsageRange
  timeZone: string
  now: number
}

export function aggregateUsage({ sources, agentChats, range, timeZone, now }: UsageInput): UsageReport {
  const today = dayKey(now, timeZone)
  const keys: string[] = []
  for (let i = RANGE_DAYS[range] - 1; i >= 0; i--) keys.push(shiftDay(today, -i))
  const days = new Map<string, UsageDay>(keys.map((day) => [day, { day, turns: 0, tokensOut: 0, tokensIn: null }]))

  let turns = 0
  let tokensOut = 0
  let tokensIn: number | null = null
  let undated = 0
  const durations: number[] = []
  const models = new Map<string | null, { turns: number; tokensOut: number; speeds: number[] }>()
  const tools = new Map<string, [number, number]>()
  const files = new Map<string, true>()
  let added = 0
  let removed = 0
  const chats: Record<UsageArea, number> = { code: 0, chat: 0, terminal: 0 }
  const seenKeys = new Set<string>()

  for (const src of sources) {
    let active = false
    for (const r of src.records) {
      const day = days.get(dayKey(r.at, timeZone))
      if (!day || r.at > now + 60_000) continue
      if (r.key) {
        if (seenKeys.has(r.key)) continue
        seenKeys.add(r.key)
      }
      for (const [tool, calls, failed] of r.tools) addTool(tools, label(tool), calls, failed)
      for (const f of r.files) {
        files.set(f.key, true)
        added += f.added
        removed += f.removed
      }
      active = true
      if (!r.turn) continue
      turns++
      day.turns++
      tokensOut += r.out
      day.tokensOut += r.out
      if (r.in !== null) {
        tokensIn = (tokensIn ?? 0) + r.in
        day.tokensIn = (day.tokensIn ?? 0) + r.in
      }
      if (!r.dated) undated++
      if (r.ms !== null) durations.push(r.ms)
      const name = r.model === null ? null : label(r.model)
      const m = models.get(name) ?? { turns: 0, tokensOut: 0, speeds: [] }
      m.turns++
      m.tokensOut += r.out
      if (r.tps !== null && r.tps > 0) m.speeds.push(r.tps)
      models.set(name, m)
    }
    if (active) chats[src.area]++
  }

  const toolRows: UsageTool[] = [...tools]
    .map(([tool, [calls, failed]]) => ({ tool, kind: acpToolKind(tool), calls, failed }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
  const kindMap = new Map<AcpToolKind, UsageKind>()
  for (const t of toolRows) {
    const k = kindMap.get(t.kind) ?? { kind: t.kind, calls: 0, failed: 0 }
    k.calls += t.calls
    k.failed += t.failed
    kindMap.set(t.kind, k)
  }

  const agentCounts = new Map<string, number>()
  for (const a of agentChats) {
    if (!days.has(dayKey(a.updatedAt, timeZone))) continue
    agentCounts.set(a.agent, (agentCounts.get(a.agent) ?? 0) + 1)
  }

  return {
    range,
    timeZone,
    days: [...days.values()],
    totals: { turns, tokensOut, tokensIn },
    turnTime: durations.length
      ? { medianMs: median(durations)!, longestMs: Math.max(...durations), totalMs: durations.reduce((a, b) => a + b, 0) }
      : null,
    models: [...models]
      .map(([model, m]) => ({ model, turns: m.turns, tokensOut: m.tokensOut, medianTokensPerSec: median(m.speeds) }))
      // Recorded models first, most turns first; the unrecorded rest last.
      .sort((a, b) => Number(a.model === null) - Number(b.model === null) || b.turns - a.turns || String(a.model).localeCompare(String(b.model))),
    tools: toolRows,
    kinds: [...kindMap.values()].sort((a, b) => b.calls - a.calls || a.kind.localeCompare(b.kind)),
    files: { files: files.size, added, removed },
    chats,
    agents: [...agentCounts]
      .map(([agent, n]) => ({ agent, name: AGENT_TITLES[agent as keyof typeof AGENT_TITLES] ?? agent, chats: n }))
      .sort((a, b) => b.chats - a.chats || a.name.localeCompare(b.name)),
    undated,
    generatedAt: now,
  }
}

/** The report for `range`, from what is on disk now. */
export function collectUsage(range: UsageRange, timeZone: string = localTimeZone(), now: number = Date.now()): UsageReport {
  return aggregateUsage({ ...readUsageSources(), range, timeZone, now })
}

// ── Showing it ────────────────────────────────────────────────────────────────

/** 950, 12.3k, 1.2M. */
export function compact(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, '')}M`
}

/** 820ms, 48s, 6m 12s, 3h 12m. */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}

const speed = (tps: number) => `${tps >= 10 ? Math.round(tps) : tps.toFixed(1)} tok/s`

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "Tue 26 Nov" for 2026-11-26. */
export function dayLabel(key: string): string {
  const [y, m, d] = key.split('-').map(Number)
  return `${WEEKDAY[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} ${MONTH[m - 1]}`
}

/** The filled part of a bar on its track: "━━━━━━─────". */
export const BAR_FILL = '━'
export const BAR_TRACK = '─'

function bar(value: number, max: number, width: number): string {
  const n = max > 0 && value > 0 ? Math.max(1, Math.round((value / max) * width)) : 0
  return BAR_FILL.repeat(n) + BAR_TRACK.repeat(width - n)
}

export const KIND_LABEL: Record<AcpToolKind, string> = {
  read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move', search: 'Search', execute: 'Run', think: 'Plan', fetch: 'Fetch', other: 'Other',
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** The lines that say where the numbers come from and what is missing. */
export function usageNotes(r: UsageReport): string[] {
  const notes = ['Counted on this computer from your saved chats and sessions. Nothing leaves it.']
  if (r.undated) notes.push(`${plural(r.undated, 'earlier turn')} ${r.undated === 1 ? 'is' : 'are'} dated by ${r.undated === 1 ? 'its' : 'their'} chat's last change.`)
  if (r.models.some((m) => m.model === null)) notes.push('Turns from before LocalCode recorded the model show as "not recorded".')
  if (r.agents.length) notes.push('Chats with other agents count their own tokens; they are not in these numbers.')
  return notes
}

/** Rows hanging off the thread: label, bar, value, detail. */
function rows(items: Array<{ label: string; value: number; shown: string; detail?: string }>, width: number): string[] {
  if (!items.length) return []
  const labelW = Math.min(18, Math.max(...items.map((i) => i.label.length)))
  const valueW = Math.max(...items.map((i) => i.shown.length))
  const barW = Math.max(8, Math.min(28, width - 2 - 3 - labelW - 2 - 2 - valueW - 14))
  const max = Math.max(...items.map((i) => i.value))
  return items.map((it, i) => {
    const branch = i === items.length - 1 ? '└─' : '├─'
    const name = it.label.length > labelW ? `${it.label.slice(0, labelW - 1)}…` : it.label.padEnd(labelW)
    return `  ${branch} ${name}  ${bar(it.value, max, barW)}  ${it.shown.padStart(valueW)}${it.detail ? `  ${it.detail}` : ''}`
  })
}

const kv = (key: string, value: string) => `  ${key.padEnd(13)} : ${value}`

/**
 * The TUI view: a headline, the totals as key and value, then tokens per day,
 * speed by model and tools as bars on the thread, at most `width` cells wide.
 */
export function usageLines(r: UsageReport, width: number): string[] {
  const w = Math.max(48, Math.min(width, 84))
  const first = r.days[0]?.day
  const last = r.days.at(-1)?.day
  const span = r.range === 'today' || !first || !last ? (last ? dayLabel(last) : '') : `${dayLabel(first)} to ${dayLabel(last)}`
  const lines = [`**Usage  ${RANGE_LABEL[r.range]}**`, `  ${span}`, '']
  const anything = r.totals.turns > 0 || r.tools.length > 0 || r.agents.length > 0
  if (!anything) {
    lines.push('  Nothing counted in this time yet. Turns show here once a chat has run.', '')
    lines.push(`  ${usageNotes(r)[0]}`)
    lines.push('  /usage today, /usage 7d or /usage 30d')
    return lines
  }

  const t = r.totals
  const time = r.turnTime ? `, ${duration(r.turnTime.totalMs)} working (median ${duration(r.turnTime.medianMs)}, longest ${duration(r.turnTime.longestMs)})` : ''
  lines.push(kv('Turns', `${t.turns}${time}`))
  lines.push(kv('Tokens out', `${compact(t.tokensOut)}, written by the model`))
  if (t.tokensIn !== null) lines.push(kv('Tokens in', `${compact(t.tokensIn)}, read by the model (prompts and context)`))
  const f = r.files
  lines.push(kv('Files changed', f.files ? `${plural(f.files, 'file')}, +${f.added} -${f.removed} lines` : 'none'))
  const areas = ([['code', 'code'], ['chat', 'chat'], ['terminal', 'terminal']] as const)
    .filter(([k]) => r.chats[k] > 0).map(([k, name]) => `${r.chats[k]} ${name}`)
  if (areas.length) lines.push(kv('Chats', areas.join(', ')))
  if (r.agents.length) lines.push(kv('Agent chats', r.agents.map((a) => `${a.chats} ${a.name}`).join(', ')))

  if (r.range !== 'today' && t.turns > 0) {
    lines.push('', '  Tokens out per day')
    lines.push(...rows(r.days.map((d) => ({
      label: dayLabel(d.day),
      value: d.tokensOut,
      shown: compact(d.tokensOut),
      detail: d.tokensIn !== null ? `${compact(d.tokensIn)} in` : d.turns ? '' : undefined,
    })), w))
  }

  const speeds = r.models.filter((m) => m.medianTokensPerSec !== null)
  if (speeds.length) {
    lines.push('', '  Speed by model, median')
    lines.push(...rows(speeds.map((m) => ({
      label: m.model ?? 'not recorded',
      value: m.medianTokensPerSec!,
      shown: speed(m.medianTokensPerSec!),
      detail: plural(m.turns, 'turn'),
    })), w))
  }

  if (r.kinds.length) {
    const failed = r.kinds.reduce((n, k) => n + k.failed, 0)
    lines.push('', `  Tools${failed ? `, ${failed} failed` : ''}`)
    lines.push(...rows(r.kinds.map((k) => ({
      label: KIND_LABEL[k.kind],
      value: k.calls,
      shown: String(k.calls),
      detail: r.tools.filter((x) => x.kind === k.kind).slice(0, 3).map((x) => `${x.tool} ${x.calls}`).join(', '),
    })), w))
  }

  lines.push('')
  for (const n of usageNotes(r)) lines.push(`  ${n}`)
  return lines
}

/** Plain text for an ACP client's chat (/usage). */
export function usageText(r: UsageReport): string {
  return usageLines(r, 72).map((l) => l.replace(/\*\*/g, '').replace(/^ {2}/, '')).join('\n').replace(/\n{3,}/g, '\n\n')
}
