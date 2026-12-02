import { describe, it, expect } from 'vitest'
import {
  FIND_MAX, findKey, findMatches, findStart, hitRanges, hitRow, itemText, offsetFor, splitHits, stepMatch,
  type FindItem, type FindState,
} from '../../src/shared/transcriptFind'
import { resolveUiMode, footerHints, HELP_GROUPS } from '../../src/shared/keymap'
import type { AgentMessage } from '../../src/shared/types'

let n = 0
const msg = (m: Partial<AgentMessage>): AgentMessage => ({ id: `m${++n}`, type: 'text', content: '', timestamp: 0, ...m }) as AgentMessage
const item = (m: Partial<AgentMessage>, next?: Partial<AgentMessage>): FindItem => ({ msg: msg(m), ...(next ? { next: msg(next) } : {}) })

const chat: FindItem[] = [
  item({ type: 'text', content: '> Fix the Retry logic in api.ts' }),
  item({ type: 'tool_call', toolCall: { tool: 'read_file', arguments: { path: 'src/api.ts' } } }, { type: 'tool_result', toolCall: { tool: 'read_file', arguments: {} }, toolResult: { success: true, output: 'x' } }),
  item({ type: 'done', content: 'The **retry** loop never waited. Use `backoff()` now.' }),
  item({ type: 'command', commandTitle: '$ npm test', content: 'PASS retry.test.ts' }),
  item({ type: 'error', content: 'Model server not reachable' }),
]

describe('what find searches', () => {
  it('is what each entry shows: your text, the answer without markdown, the step, command output, errors', () => {
    expect(itemText(chat[0])).toBe('Fix the Retry logic in api.ts')
    expect(itemText(chat[1])).toContain('api.ts')
    expect(itemText(chat[2])).toBe('The retry loop never waited. Use backoff() now.')
    expect(itemText(chat[3])).toContain('PASS retry.test.ts')
    expect(itemText(chat[4])).toBe('Model server not reachable')
    // A steer reads as what you wrote.
    expect(itemText(item({ type: 'text', content: '> [steer] also docs' }))).toBe('also docs')
    // A failed step's error is found too.
    expect(itemText(item({ type: 'tool_call', toolCall: { tool: 'run_shell', arguments: { command: 'npm run x' } } }, { type: 'tool_result', toolCall: { tool: 'run_shell', arguments: {} }, toolResult: { success: false, output: '', error: 'ENOENT boom\nmore' } }))).toContain('ENOENT boom')
  })

  it('finds entries in any case, oldest first; an empty query finds nothing', () => {
    expect(findMatches(chat, 'retry')).toEqual([0, 2, 3])
    expect(findMatches(chat, 'RETRY')).toEqual([0, 2, 3])
    expect(findMatches(chat, 'backoff()')).toEqual([2])
    expect(findMatches(chat, 'nothing like this')).toEqual([])
    expect(findMatches(chat, '   ')).toEqual([])
  })

  it('finds every occurrence once, never overlapping', () => {
    expect(hitRanges('aaaa', 'aa')).toEqual([[0, 2], [2, 4]])
    expect(hitRanges('Retry retry', 'retry')).toEqual([[0, 5], [6, 11]])
    expect(hitRanges('x', '')).toEqual([])
  })
})

describe('lighting up hits', () => {
  it('cuts a line of coloured parts at the hits and keeps each part\'s colour', () => {
    const segs = [{ text: 'Use ', color: 'plain' }, { text: 'backoff', color: 'code' }, { text: '() now', color: 'plain' }]
    const out = splitHits(segs, 'off()')
    expect(out.map((s) => [s.text, s.color, s.hit])).toEqual([
      ['Use ', 'plain', false], ['back', 'code', false], ['off', 'code', true], ['()', 'plain', true], [' now', 'plain', false],
    ])
    // Joined, nothing is lost or doubled.
    expect(out.map((s) => s.text).join('')).toBe('Use backoff() now')
  })

  it('leaves text without a hit as it is', () => {
    expect(splitHits([{ text: 'abc' }], 'zz')).toEqual([{ text: 'abc', hit: false }])
    expect(splitHits([{ text: 'a b a' }], 'A').map((s) => s.hit)).toEqual([true, false, true])
  })
})

describe('scrolling to a hit', () => {
  it('puts a short entry in the middle of the view', () => {
    // Entry 1 (3 rows) has 10 rows below it; a 20-row view centres it.
    expect(offsetFor([5, 3, 4, 6], 1, 20)).toBe(Math.max(0, 10 - Math.floor((20 - 3) / 2)))
    // The newest entry: no scrolling needed.
    expect(offsetFor([5, 3, 4, 6], 3, 20)).toBe(0)
  })

  it('shows a tall entry from the row of its hit, never past its own top or bottom', () => {
    // A 100-row answer with 10 rows below it, in a 30-row view.
    const top = offsetFor([100, 10], 0, 30, 0)
    expect(top).toBe(10 + 100 - 30)
    const deep = offsetFor([100, 10], 0, 30, 80)
    expect(deep).toBeLessThan(top)
    expect(deep).toBeGreaterThanOrEqual(10)
    expect(offsetFor([100, 10], 0, 30, 99)).toBe(10)
    expect(offsetFor([1], 5, 30)).toBe(0)
  })

  it('works out roughly which row of an entry its hit is on', () => {
    const long = item({ type: 'text', content: `${'line\n'.repeat(40)}needle here` })
    expect(hitRow(long, 'needle', 80)).toBe(41)
    expect(hitRow(long, 'absent', 80)).toBe(0)
  })
})

describe('find bar keys', () => {
  const typed = (text: string, from: FindState = findStart()) => {
    let s = from
    for (const ch of text) {
      const a = findKey(s, ch, {})
      if ('state' in a && a.state) s = a.state
    }
    return s
  }

  it('typing edits the query and asks for the newest hit', () => {
    const a = findKey(findStart(), 'r', {})
    expect(a).toMatchObject({ kind: 'query', state: { query: { value: 'r' }, phase: 'typing', at: -1 } })
    expect(typed('retry').query.value).toBe('retry')
  })

  it('enter ends typing; then n goes older, N newer, / edits again, other letters are typed', () => {
    const s = { ...typed('retry'), at: 2 }
    const enter = findKey(s, '', { return: true })
    expect(enter).toMatchObject({ kind: 'browse', state: { phase: 'browse' } })
    const browse = (enter as { state: FindState }).state
    expect(findKey(browse, 'n', {})).toMatchObject({ kind: 'step', dir: -1 })
    expect(findKey(browse, 'N', {})).toMatchObject({ kind: 'step', dir: 1 })
    expect(findKey(browse, '', { return: true })).toMatchObject({ kind: 'step', dir: -1 })
    expect(findKey(browse, '/', {})).toMatchObject({ kind: 'none', state: { phase: 'typing' } })
    expect(findKey(browse, 'x', {})).toMatchObject({ kind: 'query', state: { query: { value: 'retryx' }, phase: 'typing' } })
    // While typing, n is just a letter.
    expect(findKey(findStart(), 'n', {})).toMatchObject({ kind: 'query', state: { query: { value: 'n' } } })
  })

  it('arrows and ctrl+f jump, page keys scroll, esc closes; enter on nothing does nothing', () => {
    expect(findKey(findStart('a'), '', { upArrow: true })).toMatchObject({ kind: 'step', dir: -1, state: { phase: 'browse' } })
    expect(findKey(findStart('a'), '', { downArrow: true })).toMatchObject({ kind: 'step', dir: 1 })
    expect(findKey(findStart('a'), 'f', { ctrl: true })).toMatchObject({ kind: 'step', dir: -1 })
    expect(findKey(findStart(), '', { pageUp: true })).toEqual({ kind: 'page', dir: -1 })
    expect(findKey(findStart(), '', { escape: true })).toEqual({ kind: 'close' })
    expect(findKey(findStart(), '', { return: true })).toEqual({ kind: 'none' })
  })

  it('keeps the query to one line of at most FIND_MAX characters', () => {
    const pasted = findKey(findStart(), 'a\r\nb', {})
    expect((pasted as { state: FindState }).state.query.value).toBe('a b')
    const long = findKey(findStart(), 'x'.repeat(FIND_MAX + 50), {})
    expect((long as { state: FindState }).state.query.value.length).toBe(FIND_MAX)
    expect(findStart('y'.repeat(FIND_MAX + 1)).query.value.length).toBe(FIND_MAX)
  })

  it('steps wrap around; the first jump goes to the newest hit', () => {
    expect(stepMatch(-1, 3, -1)).toBe(2)
    expect(stepMatch(-1, 3, 1)).toBe(0)
    expect(stepMatch(0, 3, -1)).toBe(2)
    expect(stepMatch(2, 3, 1)).toBe(0)
    expect(stepMatch(1, 0, 1)).toBe(-1)
  })
})

describe('find in the keymap', () => {
  const flags = { popupOpen: false, helpOpen: false, infoOpen: false, confirmOpen: false, pickerOpen: false }
  it('owns the keyboard while open, but a permission card comes first', () => {
    expect(resolveUiMode({ ...flags, findOpen: true })).toBe('find')
    expect(resolveUiMode({ ...flags, findOpen: true, confirmOpen: true })).toBe('confirm')
    expect(resolveUiMode({ ...flags, findOpen: true, pickerOpen: true })).toBe('find')
    expect(resolveUiMode(flags)).toBe('chat')
  })

  it('says its keys in the hint bar and in the ? overlay', () => {
    const base = { agentMode: 'build' as const, isRunning: false, hasSuggestion: false, hasToolResults: false }
    expect(footerHints({ ...base, uiMode: 'find', findPhase: 'typing' }).map((h) => h.keys)).toEqual(['enter', '↑↓', 'esc'])
    expect(footerHints({ ...base, uiMode: 'find', findPhase: 'browse' }).map((h) => h.keys)).toEqual(['n', 'N', '/', 'esc'])
    expect(HELP_GROUPS.flatMap((g) => g.hints).some((h) => h.keys.includes('ctrl+f'))).toBe(true)
  })

  it('takes a key nothing else uses', () => {
    const keys = HELP_GROUPS.flatMap((g) => g.hints.map((h) => h.keys))
    expect(keys.filter((k) => k.includes('ctrl+f'))).toHaveLength(1)
  })
})
