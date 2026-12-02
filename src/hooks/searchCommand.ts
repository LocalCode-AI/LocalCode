// /search <words>: full text search over every chat on this computer
// (core/chatSearch.ts), shown as a list on the thread: each chat a knot with
// its title and where it lives, the found place hanging under it with the
// words lit up. Chats of the desktop app and of other agents open there.

import { basename } from 'path'
import { searchChats, type SearchHit, type SearchResult } from '../core/chatSearch'
import { stripControl } from '../shared/utils'

/** Chats listed; the rest is counted. */
export const TUI_HITS = 20

export const SEARCH_USAGE = 'Type /search and the words to find, e.g. /search pnpm workspace.'

/** Marks around a lit up word in an info line (private use characters, never in a snippet). */
export const HIT_OPEN = String.fromCharCode(0xe000)
export const HIT_CLOSE = String.fromCharCode(0xe001)

/** A marked line in parts, the lit up ones with `hit`. */
export function splitMarked(line: string): Array<{ text: string; hit: boolean }> {
  const out: Array<{ text: string; hit: boolean }> = []
  let at = 0
  while (at < line.length) {
    const open = line.indexOf(HIT_OPEN, at)
    const close = open < 0 ? -1 : line.indexOf(HIT_CLOSE, open + 1)
    if (open < 0 || close < 0) { out.push({ text: line.slice(at).split(HIT_OPEN).join('').split(HIT_CLOSE).join(''), hit: false }); break }
    if (open > at) out.push({ text: line.slice(at, open), hit: false })
    if (close > open + 1) out.push({ text: line.slice(open + 1, close), hit: true })
    at = close + 1
  }
  return out.filter((p) => p.text)
}

const AGENT_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', opencode: 'opencode' }

function when(t: number, now: number): string {
  const d = Math.max(0, now - t)
  const min = 60_000, hour = 60 * min, day = 24 * hour
  if (d < hour) return `${Math.max(1, Math.floor(d / min))}m ago`
  if (d < day) return `${Math.floor(d / hour)}h ago`
  if (d < 7 * day) return `${Math.floor(d / day)}d ago`
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** Where a chat lives: a quick chat, a project folder, another agent in a folder. */
export function hitPlace(h: Pick<SearchHit, 'kind' | 'cwd' | 'agent'>): string {
  if (h.kind === 'chat') return 'Chat'
  const folder = basename(h.cwd) || h.cwd
  return h.agent ? `${AGENT_NAMES[h.agent] ?? h.agent} in ${folder}` : folder
}

/** The snippet with its marks as HIT_OPEN/HIT_CLOSE, cut to `width` characters. */
export function markedSnippet(h: Pick<SearchHit, 'snippet' | 'marks'>, width: number): string {
  const text = h.snippet.split(HIT_OPEN).join('').split(HIT_CLOSE).join('')
  let out = ''
  let at = 0
  for (const [s, e] of h.marks) {
    if (s >= width) break
    out += text.slice(at, s) + HIT_OPEN + text.slice(s, Math.min(e, width)) + HIT_CLOSE
    at = Math.min(e, width)
  }
  out += text.slice(at, Math.max(at, width))
  return text.length > width ? out + '…' : out
}

/** The info lines for a search's result. */
export function searchLines(r: SearchResult, width: number, now = Date.now()): string[] {
  const q = stripControl(r.query.trim()).replace(/\s+/g, ' ')
  if (!r.hits.length) return [`**Search  "${q}"**`, '', `  No chat has ${r.terms.length > 1 ? 'all of these words' : 'this word'}.`, '', `  Searched ${r.searched} chat${r.searched === 1 ? '' : 's'}: titles, your messages and the answers.`]
  const shown = r.hits.slice(0, TUI_HITS)
  const more = r.hits.length - shown.length + (r.more ? 1 : 0)
  const lines = [`**Search  "${q}"  ${r.hits.length}${r.more ? '+' : ''} chat${r.hits.length === 1 && !r.more ? '' : 's'}**`, '']
  const w = Math.max(30, width - 8)
  for (const h of shown) {
    const title = stripControl(h.title).replace(/\s+/g, ' ').trim() || 'Untitled'
    const meta = `${hitPlace(h)} · ${when(h.updatedAt, now)}`
    const room = Math.max(10, w - meta.length - 4)
    lines.push(`  ■ ${title.length > room ? title.slice(0, room - 1) + '…' : title}  ${meta}`)
    const who = h.where === 'title' ? 'title' : h.role === 'user' ? 'you' : 'answer'
    lines.push(`  │ ${who.padEnd(6)} ${markedSnippet(h, w - 9)}`)
    lines.push('  │')
  }
  lines.pop()
  lines.push('')
  if (more > 0) lines.push(`  ${more === 1 && !r.more ? '1 more chat' : 'More chats'} found. Add a word to narrow it down.`)
  lines.push('  Open these chats in the desktop app: its search jumps to the place.')
  return lines
}

/** Runs /search with what follows the command; null when there is nothing to search for. */
export async function searchCommand(rest: string, width: number): Promise<{ ok: true; lines: string[] } | { ok: false; error: string }> {
  const query = rest.trim()
  if (!query) return { ok: false, error: SEARCH_USAGE }
  const r = await searchChats(query, { limit: 100 })
  if (!r) return { ok: false, error: 'The search was stopped.' }
  return { ok: true, lines: searchLines(r, width) }
}
