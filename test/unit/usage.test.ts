import { describe, it, expect, beforeEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  aggregateUsage, chatRecords, collectUsage, compact, dayKey, dayLabel, duration, median, parseUsageRange,
  sessionRecords, shiftDay, usageLines, usageText, validTimeZone, type UsageRecord, type UsageSource,
} from '../../src/core/usage'
import { newChatId, saveChat, type StoredChat } from '../../src/core/chatStore'
import type { ChatEvent } from '../../src/core/events'
import type { AgentMessage } from '../../src/shared/types'

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-usage-'))
})

const DAY = 86_400_000
// Wednesday 2 December 2026, 12:00 UTC.
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0)

function turn(at: number, extra: Partial<UsageRecord> = {}): UsageRecord {
  return { at, dated: true, turn: true, out: 100, in: 1000, tps: 20, model: 'qwen3', ms: 10_000, tools: [], files: [], ...extra }
}

function chat(transcript: ChatEvent[], extra: Partial<StoredChat> = {}): StoredChat {
  return {
    version: 1, id: newChatId(), title: 't', cwd: '/proj', mode: 'build', kind: 'code',
    createdAt: NOW - 10 * DAY, updatedAt: NOW - DAY, history: [], transcript, ...extra,
  }
}

describe('days and ranges', () => {
  it('names the calendar day in the given zone', () => {
    // 23:30 UTC on 1 December is already 2 December in Berlin, still 1 December in Los Angeles.
    const t = Date.UTC(2026, 11, 1, 23, 30)
    expect(dayKey(t, 'UTC')).toBe('2026-12-01')
    expect(dayKey(t, 'Europe/Berlin')).toBe('2026-12-02')
    expect(dayKey(t, 'America/Los_Angeles')).toBe('2026-12-01')
    expect(dayKey(t, 'Asia/Tokyo')).toBe('2026-12-02')
  })

  it('steps calendar days across daylight saving and month ends', () => {
    // Berlin leaves summer time on 25 October 2026: a day of 25 hours, still one day.
    expect(shiftDay('2026-10-26', -1)).toBe('2026-10-25')
    expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28')
    expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01')
  })

  it('puts a turn on its local day around the change to winter time', () => {
    // 25 Oct 2026 23:30 Berlin (CET, UTC+1) is 22:30 UTC; with a fixed 24 h step it would slip a day.
    const lateSunday = Date.UTC(2026, 9, 25, 22, 30)
    const now = Date.UTC(2026, 9, 26, 10, 0)
    const r = aggregateUsage({ sources: [{ area: 'code', records: [turn(lateSunday)] }], agentChats: [], range: '7d', timeZone: 'Europe/Berlin', now })
    expect(r.days.map((d) => d.day)).toEqual(['2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26'])
    expect(r.days.find((d) => d.turns)?.day).toBe('2026-10-25')
  })

  it('takes only zone names the runtime knows', () => {
    expect(validTimeZone('Europe/Berlin')).toBe('Europe/Berlin')
    expect(validTimeZone('Mars/Olympus')).toBeNull()
    expect(validTimeZone('../../etc')).toBeNull()
    expect(validTimeZone(42)).toBeNull()
  })

  it('reads the range from the command', () => {
    expect(parseUsageRange('')).toBe('7d')
    expect(parseUsageRange('today')).toBe('today')
    expect(parseUsageRange('30d')).toBe('30d')
    expect(parseUsageRange('month')).toBe('30d')
    expect(parseUsageRange('year')).toBeNull()
  })
})

describe('aggregateUsage', () => {
  it('adds up tokens per day, models with their median speed, turn time, tools and files', () => {
    const sources: UsageSource[] = [
      { area: 'code', records: [
        turn(NOW - 1000, { out: 200, in: 5000, tps: 30, ms: 20_000, tools: [['edit_file', 3, 1], ['read_file', 2, 0]], files: [{ key: 'a', added: 5, removed: 2 }] }),
        turn(NOW - DAY, { out: 100, in: 2000, tps: 10, ms: 5_000, files: [{ key: 'a', added: 1, removed: 0 }, { key: 'b', added: 4, removed: 4 }] }),
        turn(NOW - 2 * DAY, { model: 'llama', tps: 50, in: null }),
      ] },
      { area: 'chat', records: [turn(NOW - 3000, { tps: 20, ms: 1000 })] },
    ]
    const r = aggregateUsage({ sources, agentChats: [], range: '7d', timeZone: 'UTC', now: NOW })
    expect(r.days).toHaveLength(7)
    expect(r.days.at(-1)).toEqual({ day: '2026-12-02', turns: 2, tokensOut: 300, tokensIn: 6000 })
    expect(r.days.at(-2)).toEqual({ day: '2026-12-01', turns: 1, tokensOut: 100, tokensIn: 2000 })
    // A day whose turns never had a server count has no "in", not a zero.
    expect(r.days.at(-3)).toEqual({ day: '2026-11-30', turns: 1, tokensOut: 100, tokensIn: null })
    expect(r.totals).toEqual({ turns: 4, tokensOut: 500, tokensIn: 8000 })
    expect(r.models).toEqual([
      { model: 'qwen3', turns: 3, tokensOut: 400, medianTokensPerSec: 20 },
      { model: 'llama', turns: 1, tokensOut: 100, medianTokensPerSec: 50 },
    ])
    // 20 s, 5 s, 10 s (the default) and 1 s: the median lies between 5 and 10.
    expect(r.turnTime).toEqual({ medianMs: 7_500, longestMs: 20_000, totalMs: 36_000 })
    expect(r.tools).toEqual([
      { tool: 'edit_file', kind: 'edit', calls: 3, failed: 1 },
      { tool: 'read_file', kind: 'read', calls: 2, failed: 0 },
    ])
    expect(r.kinds).toEqual([{ kind: 'edit', calls: 3, failed: 1 }, { kind: 'read', calls: 2, failed: 0 }])
    expect(r.files).toEqual({ files: 2, added: 10, removed: 6 })
    expect(r.chats).toEqual({ code: 1, chat: 1, terminal: 0 })
  })

  it('leaves out what lies outside the range', () => {
    const sources: UsageSource[] = [{ area: 'code', records: [turn(NOW - 8 * DAY), turn(NOW - 1000)] }]
    expect(aggregateUsage({ sources, agentChats: [], range: 'today', timeZone: 'UTC', now: NOW }).totals.turns).toBe(1)
    expect(aggregateUsage({ sources, agentChats: [], range: '7d', timeZone: 'UTC', now: NOW }).totals.turns).toBe(1)
    expect(aggregateUsage({ sources, agentChats: [], range: '30d', timeZone: 'UTC', now: NOW }).totals.turns).toBe(2)
    expect(aggregateUsage({ sources, agentChats: [], range: '30d', timeZone: 'UTC', now: NOW }).days).toHaveLength(30)
  })

  it('is empty, not broken, without any data', () => {
    const r = aggregateUsage({ sources: [], agentChats: [], range: '7d', timeZone: 'UTC', now: NOW })
    expect(r.totals).toEqual({ turns: 0, tokensOut: 0, tokensIn: null })
    expect(r.turnTime).toBeNull()
    expect(r.models).toEqual([])
    expect(r.tools).toEqual([])
    expect(r.files).toEqual({ files: 0, added: 0, removed: 0 })
    expect(r.days.every((d) => d.turns === 0 && d.tokensIn === null)).toBe(true)
    const lines = usageLines(r, 80)
    expect(lines.join('\n')).toContain('Nothing counted in this time yet')
  })

  it('keeps unrecorded models apart and last, and counts undated turns', () => {
    const sources: UsageSource[] = [{ area: 'code', records: [
      turn(NOW - 1000, { model: null, dated: false, tps: null }),
      turn(NOW - 2000, { model: null, dated: false, tps: 8 }),
      turn(NOW - 3000, { model: 'a' }),
    ] }]
    const r = aggregateUsage({ sources, agentChats: [], range: 'today', timeZone: 'UTC', now: NOW })
    expect(r.models.map((m) => [m.model, m.turns, m.medianTokensPerSec])).toEqual([['a', 1, 20], [null, 2, 8]])
    expect(r.undated).toBe(2)
  })

  it('counts a terminal session saved under two names once', () => {
    const msgs = [{ id: '1', type: 'done', content: 'x', timestamp: NOW - 1000, tokenCount: 50, durationMs: 100 }] as AgentMessage[]
    const sources: UsageSource[] = [
      { area: 'terminal', records: sessionRecords(msgs) },
      { area: 'terminal', records: sessionRecords(msgs) },
    ]
    const r = aggregateUsage({ sources, agentChats: [], range: 'today', timeZone: 'UTC', now: NOW })
    expect(r.totals.turns).toBe(1)
    expect(r.chats.terminal).toBe(1)
  })

  it('counts chats with other agents by agent, without tokens', () => {
    const r = aggregateUsage({
      sources: [],
      agentChats: [{ agent: 'claude', updatedAt: NOW - 1000 }, { agent: 'claude', updatedAt: NOW - DAY }, { agent: 'codex', updatedAt: NOW - 40 * DAY }],
      range: '7d', timeZone: 'UTC', now: NOW,
    })
    expect(r.agents).toEqual([{ agent: 'claude', name: 'Claude Code', chats: 2 }])
    expect(r.totals.turns).toBe(0)
  })

  it('shows tool names from outside on one printable line', () => {
    const r = aggregateUsage({ sources: [{ area: 'code', records: [turn(NOW - 1, { tools: [['mcp\u001b[31m_evil\nname', 1, 0]] })] }], agentChats: [], range: 'today', timeZone: 'UTC', now: NOW })
    expect(r.tools[0].tool).toBe('mcp[31m_evil name')
    expect(r.tools[0].kind).toBe('other')
  })
})

describe('reading what was kept', () => {
  it('splits a chat transcript into turns with their tools, files and prompt tokens', () => {
    const c = chat([
      { kind: 'user', text: 'one' },
      { kind: 'tool_call', id: 't1', tool: 'edit_file', args: {} },
      { kind: 'tool_result', id: 't1', success: true, output: '', diff: { path: 'a.ts', oldText: 'a\nb\nc', newText: 'a\nB\nc\nd' } },
      { kind: 'tool_call', id: 't2', tool: 'run_shell', args: {} },
      { kind: 'tool_result', id: 't2', success: false, output: '', error: 'no' },
      { kind: 'usage', contextTokens: 1200 },
      { kind: 'usage', contextTokens: 1500 },
      { kind: 'done', stopReason: 'end_turn', response: 'ok', tokenCount: 200, tokensPerSec: 25, durationMs: 4000, at: NOW - 5000, model: 'qwen3' },
      // An older turn: no time, no model, no usage events.
      { kind: 'user', text: 'two' },
      { kind: 'tool_call', id: 't1', tool: 'write_file', args: {} },
      { kind: 'tool_result', id: 't1', success: true, output: '', diff: { path: 'n.ts', oldText: '', newText: 'x\ny', isNew: true } },
      { kind: 'done', stopReason: 'end_turn', response: 'ok', tokenCount: 50 },
    ])
    const [a, b] = chatRecords(c)
    expect(a).toMatchObject({ at: NOW - 5000, dated: true, turn: true, out: 200, in: 2500, tps: 25, model: 'qwen3', ms: 4000 })
    expect(a.tools).toEqual([['edit_file', 1, 0], ['run_shell', 1, 1]])
    expect(a.files).toEqual([{ key: '/proj\u0000a.ts', added: 2, removed: 1 }])
    expect(b).toMatchObject({ at: c.updatedAt, dated: false, out: 50, in: null, model: null, ms: null })
    expect(b.files).toEqual([{ key: '/proj\u0000n.ts', added: 2, removed: 0 }])
  })

  it('prefers the server count a turn kept over the one worked out from requests', () => {
    const [r] = chatRecords(chat([
      { kind: 'usage', contextTokens: 9000 },
      { kind: 'done', stopReason: 'end_turn', response: '', tokenCount: 10, inputTokens: 777, at: NOW },
    ]))
    expect(r.in).toBe(777)
  })

  it('reads a terminal session: answers as turns, tool steps by their own time', () => {
    const msgs = [
      { id: '1', type: 'command', content: '/help', timestamp: NOW - 9000 },
      { id: '2', type: 'tool_result', content: '', timestamp: NOW - 8000, toolCall: { tool: 'edit_file', arguments: {} },
        toolResult: { success: true, output: '', meta: { diffPath: 'a.ts', diffOld: ['a'], diffNew: ['b', 'c'] } } },
      { id: '3', type: 'tool_result', content: '', timestamp: NOW - 7000, toolCall: { tool: 'run_shell', arguments: {} }, toolResult: { success: false, output: '' } },
      { id: '4', type: 'done', content: 'answer', timestamp: NOW - 6000, tokenCount: 40, tokensPerSec: 12, durationMs: 3000, model: 'm' },
      // A status line, not a turn.
      { id: '5', type: 'done', content: 'Switched to m', timestamp: NOW - 5000 },
    ] as AgentMessage[]
    const recs = sessionRecords(msgs)
    expect(recs.filter((r) => r.turn)).toHaveLength(1)
    expect(recs.find((r) => r.turn)).toMatchObject({ out: 40, tps: 12, ms: 3000, model: 'm', in: null })
    const steps = recs.filter((r) => !r.turn)
    expect(steps.map((s) => s.tools)).toEqual([[['edit_file', 1, 0]], [['run_shell', 1, 1]]])
    expect(steps[0].files).toEqual([{ key: '\u0000a.ts', added: 2, removed: 1 }])
  })

  it('collects from the chats, sessions and agent chats on disk, skipping broken files', () => {
    const home = join(process.env.LOCALCODE_HOME!, '.localcode')
    saveChat(chat([{ kind: 'user', text: 'x' }, { kind: 'done', stopReason: 'end_turn', response: 'ok', tokenCount: 10, at: NOW - 1000 }]))
    saveChat(chat([{ kind: 'done', stopReason: 'end_turn', response: 'ok', tokenCount: 5, at: NOW - 2000 }], { kind: 'chat', cwd: '' }))
    writeFileSync(join(home, 'chats', 'c_brokenbroken.json'), '{nope')
    mkdirSync(join(home, 'sessions'), { recursive: true })
    writeFileSync(join(home, 'sessions', 'autosave-x-1.json'), JSON.stringify([{ id: 'a', type: 'done', content: 'y', timestamp: NOW - 3000, tokenCount: 7, durationMs: 1 }]))
    writeFileSync(join(home, 'sessions', 'broken.json'), 'not json')
    mkdirSync(join(home, 'agent-chats'), { recursive: true })
    writeFileSync(join(home, 'agent-chats', 'a_abcdefabcdef.json'), JSON.stringify({ agent: 'codex', updatedAt: NOW - 1000 }))
    writeFileSync(join(home, 'agent-chats', '..evil.json'), JSON.stringify({ agent: 'codex', updatedAt: NOW - 1000 }))
    const r = collectUsage('today', 'UTC', NOW)
    expect(r.totals).toMatchObject({ turns: 3, tokensOut: 22 })
    expect(r.chats).toEqual({ code: 1, chat: 1, terminal: 1 })
    expect(r.agents).toEqual([{ agent: 'codex', name: 'Codex', chats: 1 }])
    // A second look reads the same (from the cache) and sees a new chat.
    expect(collectUsage('today', 'UTC', NOW).totals.turns).toBe(3)
    saveChat(chat([{ kind: 'done', stopReason: 'end_turn', response: 'ok', tokenCount: 1, at: NOW - 100 }]))
    expect(collectUsage('today', 'UTC', NOW).totals.turns).toBe(4)
  })
})

describe('showing it', () => {
  it('formats numbers and times briefly', () => {
    expect(compact(950)).toBe('950')
    expect(compact(1234)).toBe('1.2k')
    expect(compact(48_200)).toBe('48k')
    expect(compact(1_234_567)).toBe('1.2M')
    expect(duration(820)).toBe('820ms')
    expect(duration(48_000)).toBe('48s')
    expect(duration(372_000)).toBe('6m 12s')
    expect(duration(3 * 3600_000 + 12 * 60_000)).toBe('3h 12m')
    expect(dayLabel('2026-11-26')).toBe('Thu 26 Nov')
    expect(median([3, 1, 2])).toBe(2)
    expect(median([1, 2, 3, 4])).toBe(2.5)
    expect(median([])).toBeNull()
  })

  it('draws the TUI view: totals, bars on the thread and the notes, no dashes', () => {
    const sources: UsageSource[] = [{ area: 'code', records: [
      turn(NOW - 1000, { out: 3000, tools: [['edit_file', 4, 1]], files: [{ key: 'a', added: 3, removed: 1 }] }),
      turn(NOW - DAY, { out: 1000, model: null, dated: false }),
    ] }]
    const r = aggregateUsage({ sources, agentChats: [{ agent: 'claude', updatedAt: NOW }], range: '7d', timeZone: 'UTC', now: NOW })
    const lines = usageLines(r, 80)
    const all = lines.join('\n')
    expect(lines[0]).toBe('**Usage  Last 7 days**')
    expect(all).toContain('Thu 26 Nov to Wed 2 Dec')
    expect(all).toMatch(/ {2}Turns {9}: 2, 20s working/)
    expect(all).toContain('Files changed : 1 file, +3 -1 lines')
    expect(all).toContain('Agent chats   : 1 Claude Code')
    // Today's bar is the longest; the empty days have a bare track.
    const today = lines.find((l) => l.includes('Wed 2 Dec ') && l.includes('━'))!
    expect(today).toMatch(/^ {2}└─ Wed 2 Dec +━+ {2} *3k {2}1k in$/)
    expect(lines.find((l) => l.includes('Fri 27 Nov'))).toMatch(/─{8,} {2} *0$/)
    expect(all).toContain('not recorded')
    expect(all).toContain('1 earlier turn is dated by its chat\'s last change.')
    expect(all).not.toMatch(/[–—]/)
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(84)
    expect(usageText(r)).not.toContain('**')
  })

  it('leaves the days out for today, and the tokens in when no server counted them', () => {
    const r = aggregateUsage({ sources: [{ area: 'code', records: [turn(NOW - 1000, { in: null })] }], agentChats: [], range: 'today', timeZone: 'UTC', now: NOW })
    const all = usageLines(r, 80).join('\n')
    expect(all).not.toContain('per day')
    expect(all).not.toContain('Tokens in')
  })
})
