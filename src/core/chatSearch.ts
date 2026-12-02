// Full text search over every chat on this computer: LocalCode's own chats
// (~/.localcode/chats) and the chats with other agents (~/.localcode/agent-chats),
// their titles and what was said in them (your messages and the answers; not
// tool output, which is mostly noise). Shared by the desktop app's
// `_localcode/chats/search` and the TUI's /search.
//
// Fast enough for thousands of chats: each chat file is read once and kept as
// plain text (its lower-case copy too) until the file changes, so a search
// after the first only scans memory. A search gives way to the event loop
// every few milliseconds and stops as soon as its signal aborts (a newer
// search, the client gone).
//
// Nothing is written and nothing leaves this computer. Only file names of the
// fixed id pattern are read, in the two known folders.

import * as fs from 'fs'
import * as path from 'path'
import { chatsDir, type ChatKind } from './chatStore'
import type { ChatEvent } from './events'
import { localcodeHome } from '../shared/home'

export type SearchRole = 'user' | 'assistant'

export interface SearchMessage { role: SearchRole; text: string }

/** One chat as the search sees it. */
export interface SearchDoc {
  id: string
  title: string
  cwd: string
  kind: ChatKind
  /** Another agent's chat: which agent. */
  agent?: string
  updatedAt: number
  messages: SearchMessage[]
}

export interface SearchHit {
  id: string
  title: string
  cwd: string
  kind: ChatKind
  agent?: string
  updatedAt: number
  /** Where the best match is: the title only, or a message. */
  where: 'title' | 'message'
  role?: SearchRole
  /** One line around the match, cut at word ends, "…" where it was cut. */
  snippet: string
  /** Ranges [start, end) in `snippet` to light up. */
  marks: Array<[number, number]>
  /** A piece of the message's own text around the match, to find it again in the opened chat. */
  anchor?: string
  /** Messages before this one (in the chat's order) that hold `anchor` too. */
  nth?: number
  /** Messages in the chat that match. */
  matches: number
}

export interface SearchResult {
  query: string
  /** The words searched for, lower case. */
  terms: string[]
  hits: SearchHit[]
  /** Chats looked at. */
  searched: number
  /** More chats matched than `limit` let through. */
  more: boolean
}

export const QUERY_MAX = 200
export const TERMS_MAX = 8
export const LIMIT_DEFAULT = 50
export const LIMIT_MAX = 200
/** A message longer than this is searched in its first part only. */
const MESSAGE_MAX = 40_000
/** Text kept per chat; a longer chat is searched in its first part only. */
const CHAT_MAX = 600_000
/** Text kept in memory for all chats together; past it, chats are read again each search. */
const CACHE_MAX = 80_000_000
/** How long a search runs before it lets other work in. */
const SLICE_MS = 12

const SNIPPET_BEFORE = 48
const SNIPPET_AFTER = 120
const ANCHOR_SIDE = 24

const CHAT_ID = /^c_[a-z0-9]{12}\.json$/
const AGENT_CHAT_ID = /^a_[a-z0-9]{12}\.json$/

const agentDir = () => path.join(localcodeHome(), 'agent-chats')

/** The query's words, lower case, without repeats; empty when there is nothing to look for. */
export function searchTerms(query: string): string[] {
  const words = query.slice(0, QUERY_MAX).toLowerCase().split(/\s+/).filter(Boolean)
  return [...new Set(words)].slice(0, TERMS_MAX)
}

// ── Reading the chats ─────────────────────────────────────────────────────────

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s)

/** Runs of the same role become one message, the way the app shows them. */
class Messages {
  readonly list: SearchMessage[] = []
  private open: SearchRole | null = null
  private chars = 0
  add(role: SearchRole, text: string): void {
    if (!text || this.chars >= CHAT_MAX) return
    const room = CHAT_MAX - this.chars
    const last = this.list[this.list.length - 1]
    if (this.open === role && last) {
      const more = clip(text, Math.min(room, MESSAGE_MAX - last.text.length))
      if (more) { last.text += more; this.chars += more.length }
      return
    }
    const t = clip(text, Math.min(room, MESSAGE_MAX))
    this.list.push({ role, text: t })
    this.chars += t.length
    this.open = role
  }
  /** Something else came between (a tool call, a notice): the next text is a message of its own. */
  stop(): void { this.open = null }
}

/** What a stored LocalCode chat said, from its transcript. */
export function messagesOfTranscript(transcript: ChatEvent[]): SearchMessage[] {
  const m = new Messages()
  for (const e of transcript) {
    switch (e.kind) {
      case 'user': m.stop(); m.add('user', e.text); m.stop(); break
      case 'text': m.add('assistant', e.delta); break
      // These change nothing the chat shows between two pieces of an answer.
      case 'thought': case 'usage': case 'mode': case 'done': break
      default: m.stop()
    }
  }
  return m.list.filter((x) => x.text.trim())
}

const textOf = (content: unknown): string => {
  const c = content as { type?: unknown; text?: unknown } | null
  return c && c.type === 'text' && typeof c.text === 'string' ? c.text : ''
}

/** What a chat with another agent said, from the updates it keeps. */
export function messagesOfUpdates(updates: Array<{ sessionUpdate?: unknown; content?: unknown }>): SearchMessage[] {
  const m = new Messages()
  for (const u of updates) {
    switch (u?.sessionUpdate) {
      case 'user_message_chunk': m.add('user', textOf(u.content)); break
      case 'agent_message_chunk': m.add('assistant', textOf(u.content)); break
      case 'agent_thought_chunk': case 'usage_update': case 'current_mode_update': case 'available_commands_update': break
      default: m.stop()
    }
  }
  return m.list.filter((x) => x.text.trim())
}

function readDoc(file: string, agent: boolean): SearchDoc | null {
  let c: any
  try { c = JSON.parse(fs.readFileSync(file, 'utf-8')) } catch { return null }
  const id = path.basename(file, '.json')
  if (!c || typeof c !== 'object' || c.id !== id || typeof c.title !== 'string' || typeof c.updatedAt !== 'number') return null
  const cwd = typeof c.cwd === 'string' ? c.cwd : ''
  if (agent) {
    if (!Array.isArray(c.updates) || typeof c.agent !== 'string') return null
    return { id, title: c.title, cwd, kind: 'code', agent: c.agent, updatedAt: c.updatedAt, messages: messagesOfUpdates(c.updates) }
  }
  if (!Array.isArray(c.transcript)) return null
  const kind: ChatKind = c.kind === 'chat' ? 'chat' : 'code'
  return { id, title: c.title, cwd: kind === 'chat' ? '' : cwd, kind, updatedAt: c.updatedAt, messages: messagesOfTranscript(c.transcript) }
}

/** A chat ready to search: the text and its lower-case copy (same length, so places match). */
interface Indexed { doc: SearchDoc; title: string; lower: string[] }

/**
 * Lower case that keeps every character in its place. The few characters whose
 * lower case is longer (or shorter) stay as they are, so a position found in
 * the copy is the same position in the text.
 */
export function foldCase(s: string): string {
  const lower = s.toLowerCase()
  if (lower.length === s.length) return lower
  let out = ''
  for (const ch of s) {
    const l = ch.toLowerCase()
    out += l.length === ch.length ? l : ch
  }
  return out
}

function indexed(doc: SearchDoc): Indexed {
  return { doc, title: foldCase(doc.title), lower: doc.messages.map((m) => foldCase(m.text)) }
}

const cache = new Map<string, { mtimeMs: number; size: number; item: Indexed | null; chars: number }>()
let cachedChars = 0

/** The chat in `file`, read again only when the file changed. */
function load(file: string, agent: boolean, fresh = false): Indexed | null {
  const known = cache.get(file)
  // Its folder has not changed since every chat in it was last looked at: neither has the chat.
  if (fresh && known) return known.item
  let st: fs.Stats
  try { st = fs.statSync(file) } catch { drop(file); return null }
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.item
  drop(file)
  const doc = readDoc(file, agent)
  const item = doc ? indexed(doc) : null
  const chars = item ? item.doc.messages.reduce((n, m) => n + m.text.length, 0) * 2 : 0
  // Past the budget a chat is still searched, just not kept.
  if (cachedChars + chars <= CACHE_MAX) {
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, item, chars })
    cachedChars += chars
  }
  return item
}

function drop(file: string): void {
  const hit = cache.get(file)
  if (!hit) return
  cachedChars -= hit.chars
  cache.delete(file)
}

/** Forgets every chat read so far (tests, a changed home). */
export function clearSearchCache(): void {
  cache.clear()
  scans.clear()
  cachedChars = 0
}

/**
 * Each folder as it was when every chat in it was last looked at. Every save
 * writes a new file and renames it into place, which changes the folder's
 * time: while that stays the same, no chat in it changed, and a search skips
 * looking at each file (thousands of those cost more than the search itself).
 */
const scans = new Map<string, { mtimeMs: number; at: number }>()
/** A folder is looked at in full at least this often, whatever its time says. */
const RESCAN_MS = 30_000
/** A folder changed this recently is looked at in full: a coarse clock may hide a second change. */
const SETTLE_MS = 2_000

/** The chat files to search: only names of the fixed id patterns, in the two known folders. */
function chatFiles(now = Date.now()): { files: Array<{ file: string; agent: boolean; fresh: boolean }>; done(): void } {
  const files: Array<{ file: string; agent: boolean; fresh: boolean }> = []
  const known = new Set<string>()
  const looked: Array<[string, number]> = []
  for (const [dir, re, agent] of [[chatsDir(), CHAT_ID, false], [agentDir(), AGENT_CHAT_ID, true]] as const) {
    let names: string[] = []
    let time: number | null = null
    try { time = fs.statSync(dir).mtimeMs; names = fs.readdirSync(dir) } catch { /* no chats of this kind yet */ }
    const last = scans.get(dir)
    const fresh = time !== null && last?.mtimeMs === time && now - last.at < RESCAN_MS && now - time > SETTLE_MS
    if (!fresh && time !== null) looked.push([dir, time])
    for (const n of names) {
      if (!re.test(n)) continue
      const file = path.join(dir, n)
      known.add(file)
      files.push({ file, agent, fresh })
    }
  }
  // Chats deleted since the last search leave the cache.
  for (const file of [...cache.keys()]) if (!known.has(file)) drop(file)
  // Only a search that looked at every chat may vouch for the folder.
  return { files, done: () => { for (const [dir, time] of looked) scans.set(dir, { mtimeMs: time, at: now }) } }
}

// ── Matching ──────────────────────────────────────────────────────────────────

/** All of `terms` somewhere in the chat (title or messages). */
function hasAll(item: Indexed, terms: string[]): boolean {
  return terms.every((t) => item.title.includes(t) || item.lower.some((l) => l.includes(t)))
}

const isSpace = (ch: string | undefined) => ch === undefined || /\s/.test(ch)

/** Ranges of every term in `lower`, merged where they touch. */
export function markRanges(lower: string, terms: string[]): Array<[number, number]> {
  const found: Array<[number, number]> = []
  for (const t of terms) {
    if (!t) continue
    for (let at = lower.indexOf(t); at >= 0; at = lower.indexOf(t, at + t.length)) found.push([at, at + t.length])
  }
  found.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const out: Array<[number, number]> = []
  for (const r of found) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
    else out.push([r[0], r[1]])
  }
  return out
}

/**
 * Markdown as it reads: no bold or code marks, links as their text, no heading,
 * quote or list marks at line starts. Single * and _ stay (file globs, snake_case).
 */
export function plainText(s: string): string {
  return s
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/\*\*|__|~~|`+/g, '')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+\.[ \t]+)/gm, '')
}

/**
 * One line of `text` around [at, at + len): cut at word ends, white space and
 * control characters made single spaces, "…" where something was left out.
 */
export function snippetOf(text: string, at: number, len: number, terms: string[]): { snippet: string; marks: Array<[number, number]> } {
  let start = Math.max(0, at - SNIPPET_BEFORE)
  let end = Math.min(text.length, at + len + SNIPPET_AFTER)
  // Back to the start of a word, forward to the end of one (not past the match).
  if (start > 0) { const s = start; while (start < at && !isSpace(text[start - 1])) start++; if (start === at && !isSpace(text[at - 1])) start = s }
  if (end < text.length) { const e = end; while (end > at + len && !isSpace(text[end])) end--; if (end === at + len && !isSpace(text[end])) end = e }
  const body = plainText(text.slice(start, end)).replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim()
  const snippet = `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
  return { snippet, marks: markRanges(foldCase(snippet), terms) }
}

/** The best place in a chat: a message with the whole query, else one with the most of its words. */
function bestHit(item: Indexed, terms: string[], phrase: string): Omit<SearchHit, 'id' | 'title' | 'cwd' | 'kind' | 'agent' | 'updatedAt'> {
  let best = -1
  let bestScore = 0
  let matches = 0
  item.lower.forEach((l, i) => {
    const has = terms.filter((t) => l.includes(t)).length
    if (has) matches++
    const score = (terms.length > 1 && l.includes(phrase) ? 100 : 0) + has
    if (score > bestScore) { best = i; bestScore = score }
  })
  if (best < 0) {
    const at = Math.max(0, item.title.indexOf(terms[0]))
    return { where: 'title', ...snippetOf(item.doc.title, at, terms[0].length, terms), matches }
  }
  const text = item.doc.messages[best].text
  const lower = item.lower[best]
  const usePhrase = terms.length > 1 && lower.includes(phrase)
  const term = usePhrase ? phrase : terms.find((t) => lower.includes(t))!
  const at = lower.indexOf(term)
  // The anchor stays on the match's own line: the app finds it in the message's text.
  const lineStart = text.lastIndexOf('\n', at) + 1
  const nl = text.indexOf('\n', at + term.length)
  const lineEnd = nl < 0 ? text.length : nl
  const anchor = text.slice(Math.max(lineStart, at - ANCHOR_SIDE), Math.min(lineEnd, at + term.length + ANCHOR_SIDE))
  let nth = 0
  for (let i = 0; i < best; i++) if (item.doc.messages[i].text.includes(anchor)) nth++
  return { where: 'message', role: item.doc.messages[best].role, ...snippetOf(text, at, term.length, terms), anchor, nth, matches }
}

export interface SearchOptions {
  limit?: number
  signal?: AbortSignal
  /** Called before the chats are read: live chats write what they have not saved yet. */
  flush?: () => void
  now?: () => number
}

/** Lets other work run; a search keeps the event loop free between its slices. */
const yieldNow = () => new Promise<void>((r) => setImmediate(r))

/**
 * Chats that have every word of `query`, best first: title matches, then chats
 * with the whole phrase in one message, then the rest, newest first within each.
 * Null when `signal` aborted it.
 */
export async function searchChats(query: string, opts: SearchOptions = {}): Promise<SearchResult | null> {
  const terms = searchTerms(query)
  const limit = Math.max(1, Math.min(LIMIT_MAX, Math.floor(opts.limit ?? LIMIT_DEFAULT)))
  const empty: SearchResult = { query, terms, hits: [], searched: 0, more: false }
  if (!terms.length) return empty
  opts.flush?.()
  const phrase = terms.length > 1 ? foldCase(query.trim().replace(/\s+/g, ' ')) : terms[0]
  const now = opts.now ?? (() => performance.now())
  const found: Array<{ item: Indexed; rank: number }> = []
  let searched = 0
  let slice = now()
  const list = chatFiles()
  for (const { file, agent, fresh } of list.files) {
    if (opts.signal?.aborted) return null
    if (now() - slice > SLICE_MS) {
      await yieldNow()
      if (opts.signal?.aborted) return null
      slice = now()
    }
    const item = load(file, agent, fresh)
    if (!item) continue
    searched++
    if (!hasAll(item, terms)) continue
    const inTitle = terms.every((t) => item.title.includes(t))
    const phraseHit = item.lower.some((l) => l.includes(phrase))
    found.push({ item, rank: inTitle ? 0 : phraseHit ? 1 : 2 })
  }
  if (opts.signal?.aborted) return null
  list.done()
  found.sort((a, b) => a.rank - b.rank || b.item.doc.updatedAt - a.item.doc.updatedAt)
  // The place in each chat is worked out for the chats shown only.
  const hits = found.slice(0, limit).map(({ item }): SearchHit => {
    const { doc } = item
    return {
      id: doc.id, title: doc.title, cwd: doc.cwd, kind: doc.kind, ...(doc.agent ? { agent: doc.agent } : {}), updatedAt: doc.updatedAt,
      ...bestHit(item, terms, phrase),
    }
  })
  return { query, terms, hits, searched, more: found.length > limit }
}
