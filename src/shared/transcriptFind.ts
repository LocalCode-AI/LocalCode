// ctrl+f (or /find): find text in the chat on screen. What is searched is what
// the transcript shows of each entry (your messages, answers, steps, errors,
// command output, diffs), any case. n and N (or ↑ ↓) jump from one entry with
// a hit to the next, the view scrolls to it, and every hit is lit up while the
// search is open. Pure functions: the app holds the state, HistoryItem and
// MarkdownText light up the hits through FindContext.

import React from 'react'
import type { AgentMessage } from './types'
import { answerText, parseThinking } from './utils'
import { describeTool, nicePath } from './toolText'
import type { EditorState, KeyInfo } from './lineEditor'
import { editKey } from './lineEditor'

/** The longest query: a search is a few words, not a pasted file. */
export const FIND_MAX = 200

/** What HistoryItem and MarkdownText need to light up hits: the query, and whether this entry is the one jumped to. */
export interface FindMark {
  query: string
  current: boolean
}
export const FindContext = React.createContext<FindMark | null>(null)

/** The shape of a transcript entry this module reads (HistoryItem's TranscriptItem). */
export interface FindItem {
  msg: AgentMessage
  next?: AgentMessage
}

const strip = (s: string) => s.replace(/\*\*(.*?)\*\*/g, '$1').replace(/`([^`]*)`/g, '$1').replace(/\*(.*?)\*/g, '$1')

/** The text an entry shows, for searching (not for display). */
export function itemText(item: FindItem): string {
  const { msg, next } = item
  const parts: string[] = []
  const call = msg.toolCall
  switch (msg.type) {
    case 'text':
      parts.push(msg.content.startsWith('> ') ? msg.content.replace(/^> (\[steer\] )?/, '') : strip(msg.content))
      break
    case 'done': {
      const { thinking } = parseThinking(msg.content)
      if (thinking.trim()) parts.push(thinking)
      parts.push(strip(answerText(msg.content)))
      break
    }
    case 'tool_call':
    case 'tool_result': {
      if (call) parts.push(describeTool(call.tool, call.arguments ?? {}).join(' '))
      const result = msg.type === 'tool_result' ? msg.toolResult : next?.type === 'tool_result' ? next.toolResult : undefined
      if (result && !result.success && result.error) parts.push(result.error.split('\n')[0])
      if (call?.tool === 'todo_write' && Array.isArray(call.arguments?.todos)) {
        for (const t of call.arguments.todos as Array<{ content?: unknown }>) if (typeof t?.content === 'string') parts.push(t.content)
      }
      const meta = msg.toolResult?.meta
      if (meta?.diffPath) {
        parts.push(nicePath(meta.diffPath))
        for (const l of [...(meta.diffOld ?? []), ...(meta.diffNew ?? [])]) parts.push(String(l))
      }
      break
    }
    case 'command':
      parts.push(msg.commandTitle ?? '', msg.content.replace(/\*\*/g, ''))
      break
    default:
      parts.push(msg.content)
  }
  return parts.filter(Boolean).join('\n')
}

/** Where `query` occurs in `text` (any case, not overlapping), as [start, end) pairs. */
export function hitRanges(text: string, query: string): Array<[number, number]> {
  const q = query.toLowerCase()
  if (!q) return []
  const t = text.toLowerCase()
  const out: Array<[number, number]> = []
  for (let i = t.indexOf(q); i !== -1; i = t.indexOf(q, i + q.length)) out.push([i, i + q.length])
  return out
}

/** The entries (by index) that contain `query`, oldest first. */
export function findMatches(items: readonly FindItem[], query: string): number[] {
  const q = query.trim()
  if (!q) return []
  const out: number[] = []
  items.forEach((it, i) => {
    if (hitRanges(itemText(it), q).length) out.push(i)
  })
  return out
}

/**
 * Text cut into pieces at the hits, keeping each piece's own look: a line made
 * of several coloured parts (inline code, syntax tokens) is lit up across
 * them. Pieces with `hit` are part of a match.
 */
export function splitHits<T extends { text: string }>(segs: readonly T[], query: string): Array<T & { hit: boolean }> {
  const whole = segs.map((s) => s.text).join('')
  const ranges = hitRanges(whole, query)
  if (!ranges.length) return segs.map((s) => ({ ...s, hit: false }))
  const out: Array<T & { hit: boolean }> = []
  let pos = 0
  for (const seg of segs) {
    const end = pos + seg.text.length
    let at = pos
    while (at < end) {
      const r = ranges.find(([a, b]) => b > at && a < end && a <= at) ?? null
      if (r) {
        const stop = Math.min(r[1], end)
        out.push({ ...seg, text: whole.slice(at, stop), hit: true })
        at = stop
        continue
      }
      const nextHit = ranges.find(([a]) => a > at)
      const stop = Math.min(nextHit ? nextHit[0] : end, end)
      out.push({ ...seg, text: whole.slice(at, stop), hit: false })
      at = stop
    }
    pos = end
  }
  return out.filter((s) => s.text.length > 0)
}

/**
 * The scroll offset (rows up from the bottom) that brings entry `index` into
 * view: a short entry in the middle, a tall one from the row of its first hit
 * (`hitRow`, 0 = its first row) a third down the view.
 */
export function offsetFor(heights: readonly number[], index: number, viewRows: number, hitRow = 0): number {
  if (index < 0 || index >= heights.length) return 0
  let below = 0
  for (let i = index + 1; i < heights.length; i++) below += heights[i]
  const h = heights[index]
  const view = Math.max(1, viewRows)
  if (h <= view) return Math.max(0, below - Math.floor((view - h) / 2))
  const row = Math.max(0, Math.min(h - 1, hitRow))
  const offset = below + h - row - (view - Math.floor(view / 3))
  return Math.max(below, Math.min(below + h - view, offset))
}

/** Rows into an entry where its first hit is, roughly (the text as wrapped at `width`, plus its heading row). */
export function hitRow(item: FindItem, query: string, width: number): number {
  const text = itemText(item)
  const first = hitRanges(text, query)[0]
  if (!first) return 0
  const w = Math.max(1, width)
  const before = text.slice(0, first[0]).split('\n')
  return 1 + before.reduce((n, l, i) => n + (i < before.length - 1 ? Math.max(1, Math.ceil(l.length / w)) : Math.floor(l.length / w)), 0)
}

// ── Keys ─────────────────────────────────────────────────────────────────────

export interface FindState {
  query: EditorState
  /** Typing the query, or moving between hits (n and N). */
  phase: 'typing' | 'browse'
  /** Which match (index into the matches) is shown; -1 before the first jump. */
  at: number
}

export const findStart = (query = ''): FindState => ({
  query: { value: query.slice(0, FIND_MAX), cursor: Math.min(query.length, FIND_MAX) },
  phase: 'typing',
  at: -1,
})

export type FindAction =
  | { kind: 'close' }
  /** The query changed: jump to the newest hit. */
  | { kind: 'query'; state: FindState }
  /** Move between hits: -1 older (up), +1 newer (down). */
  | { kind: 'step'; dir: -1 | 1; state: FindState }
  | { kind: 'page'; dir: -1 | 1 }
  /** Typing is done: stay on the hit shown, or go to the newest when none is yet. */
  | { kind: 'browse'; state: FindState }
  | { kind: 'none'; state?: FindState }

/**
 * One key in the find bar. Typing edits the query (the view follows the newest
 * hit); enter (or ↑ ↓) moves on to jumping, where n goes to the older hit and
 * N to the newer one, / goes back to the query, and any other letter is typed
 * into it. Esc ends the search.
 */
export function findKey(s: FindState, ch: string, key: KeyInfo & { pageUp?: boolean; pageDown?: boolean; shift?: boolean }): FindAction {
  if (key.escape) return { kind: 'close' }
  if (key.pageUp) return { kind: 'page', dir: -1 }
  if (key.pageDown) return { kind: 'page', dir: 1 }
  if (key.upArrow) return { kind: 'step', dir: -1, state: { ...s, phase: 'browse' } }
  if (key.downArrow) return { kind: 'step', dir: 1, state: { ...s, phase: 'browse' } }
  // ctrl+f again: the next older hit, as in a browser.
  if (key.ctrl && ch === 'f') return { kind: 'step', dir: -1, state: { ...s, phase: 'browse' } }
  if (s.phase === 'browse' && !key.ctrl && !key.meta) {
    if (key.return || ch === 'n') return { kind: 'step', dir: -1, state: s }
    if (ch === 'N') return { kind: 'step', dir: 1, state: s }
    if (ch === '/') return { kind: 'none', state: { ...s, phase: 'typing' } }
  }
  // Enter ends typing and stays on the hit shown (n and N go on from it).
  if (key.return) return s.query.value.trim() ? { kind: 'browse', state: { ...s, phase: 'browse' } } : { kind: 'none' }
  const r = editKey(s.query, ch, key, 1000)
  if (r.kind !== 'edit') return { kind: 'none' }
  // One line, and never longer than FIND_MAX.
  const value = r.state.value.replace(/[\r\n]+/g, ' ').slice(0, FIND_MAX)
  const query = { value, cursor: Math.min(r.state.cursor, value.length) }
  if (value === s.query.value) return { kind: 'none', state: { ...s, query } }
  return { kind: 'query', state: { query, phase: 'typing', at: -1 } }
}

/** The match to show after a step from `at` (-1: none yet) among `count`, wrapping around; -1 with none. */
export function stepMatch(at: number, count: number, dir: -1 | 1): number {
  if (count <= 0) return -1
  // The first jump from the bottom goes to the newest hit.
  if (at < 0 || at >= count) return dir < 0 ? count - 1 : 0
  return (at + dir + count) % count
}
