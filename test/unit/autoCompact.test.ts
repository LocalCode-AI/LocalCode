import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { fakeRuntimes, type FakeScript } from './fakeRuntime'
import type { ChatEvent } from '../../src/core/events'
import type { Compactor } from '../../src/core/compact'

// ConfigManager fixes its directory at import time, so the home must be set
// before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-compact-'))
const { ChatSession } = await import('../../src/core/ChatSession')
const { COMPACTED_NOTICE, compactionDue, conversationDigest, modelCompactor, summaryMessage } = await import('../../src/core/compact')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { prefs, SETTINGS } = await import('../../src/shared/settings')

/** A compactor that is due from `at` tokens on and answers with `summary`. */
function fakeCompactor(opts: { at?: number; summary?: string | (() => Promise<string>) } = {}) {
  const calls: Array<{ history: unknown[]; signal: AbortSignal }> = []
  const compactor: Compactor = {
    due: (tokens) => tokens >= (opts.at ?? 850),
    summarize: async (history, _mode, signal) => {
      calls.push({ history, signal })
      const s = opts.summary ?? 'short summary'
      return typeof s === 'string' ? s : s()
    },
  }
  return { compactor, calls }
}

function session(scripts: FakeScript[], compactor: Compactor | null) {
  const fakes = fakeRuntimes(...scripts)
  const s = new ChatSession({ cwd: process.cwd(), createRuntime: fakes.create, persist: false, compactor })
  const events: ChatEvent[] = []
  s.on('event', (e: ChatEvent) => events.push(e))
  return { s, fakes, events }
}

const notices = (events: ChatEvent[]) => events.flatMap((e) => (e.kind === 'notice' ? [e.text] : []))
const fullTurn = (tokens: number): FakeScript => ({ steps: [['usage', { contextTokens: tokens }], ['token', 'answer']] })

describe('compactionDue', () => {
  it('is due from 85% of the window on, only when on and known', () => {
    expect(compactionDue(850, 1000, true)).toBe(true)
    expect(compactionDue(849, 1000, true)).toBe(false)
    expect(compactionDue(999, 1000, false)).toBe(false)
    expect(compactionDue(999, null, true)).toBe(false)
    expect(compactionDue(999, 0, true)).toBe(false)
    expect(compactionDue(0, 1000, true)).toBe(false)
  })
})

describe('conversationDigest', () => {
  it('keeps prompts, answers and tool names, and leaves out tool output and reasoning', () => {
    const digest = conversationDigest([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'fix the bug' },
      { role: 'assistant', content: JSON.stringify({ tool: 'read_file', arguments: { path: 'a.ts' } }) },
      { role: 'user', content: 'Tool "read_file" result:\nsecret file content' },
      { role: 'assistant', content: '<think>hmm</think>Fixed it.\nDONE: fixed' },
    ])
    expect(digest).toContain('User: fix the bug')
    expect(digest).toContain('  [read_file]')
    expect(digest).toContain('Assistant: Fixed it.')
    expect(digest).not.toContain('secret file content')
    expect(digest).not.toContain('system prompt')
    expect(digest).not.toContain('hmm')
  })

  it('is empty for an empty conversation', () => {
    expect(conversationDigest([])).toBe('')
  })
})

describe('automatic compaction in ChatSession', () => {
  it('compacts before the next prompt once the last request used most of the window', async () => {
    const { compactor, calls } = fakeCompactor()
    const { s, fakes, events } = session([fullTurn(900), { steps: [['token', 'next']] }], compactor)
    await s.prompt('first task')
    expect(calls).toHaveLength(0)
    expect(s.contextTokens).toBe(900)

    expect(await s.prompt('second task')).toBe('end_turn')
    expect(calls).toHaveLength(1)
    expect(calls[0].history).toEqual([
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'answer' },
    ])
    // The run gets the summary in place of the conversation.
    expect(fakes.made[1].runs[0].history).toEqual([summaryMessage('short summary')])
    expect(notices(events)).toEqual([COMPACTED_NOTICE])
    // Shown after the prompt that triggered it, before its answer.
    const kinds = events.slice(events.findIndex((e) => e.kind === 'user' && e.text === 'second task')).map((e) => e.kind)
    expect(kinds.slice(0, 4)).toEqual(['user', 'usage', 'notice', 'text'])
    // The meter starts again from nothing; the summary stays in the history with the new turn.
    expect(events.filter((e) => e.kind === 'usage').at(-1)).toEqual({ kind: 'usage', contextTokens: 0 })
    expect(s.history[0]).toEqual(summaryMessage('short summary'))
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'next' })
  })

  it('does nothing below the threshold', async () => {
    const { compactor, calls } = fakeCompactor()
    const { s, fakes, events } = session([fullTurn(500), { steps: [['token', 'next']] }], compactor)
    await s.prompt('one')
    await s.prompt('two')
    expect(calls).toHaveLength(0)
    expect(notices(events)).toEqual([])
    expect(fakes.made[1].runs[0].history).toHaveLength(2)
  })

  it('never compacts in the middle of a turn: a prompt sent while one runs waits and compacts before its own run', async () => {
    const { compactor, calls } = fakeCompactor()
    const { s, fakes } = session([
      { steps: [['usage', { contextTokens: 950 }], ['hang'], ['token', 'a']] },
      { steps: [['token', 'b']] },
    ], compactor)
    // A first turn with history, so there is something to compact.
    const first = s.prompt('one')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    const second = s.prompt('two')
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toHaveLength(0)
    fakes.made[0].release()
    await first
    await second
    expect(calls).toHaveLength(1)
  })

  it('runs the prompt on the full history when the summary fails', async () => {
    const { compactor } = fakeCompactor({ summary: () => Promise.reject(new Error('server not reachable')) })
    const { s, fakes, events } = session([fullTurn(900), { steps: [['token', 'next']] }], compactor)
    await s.prompt('one')
    expect(await s.prompt('two')).toBe('end_turn')
    expect(notices(events)).toEqual(['Could not compact the conversation: server not reachable'])
    expect(fakes.made[1].runs[0].history).toHaveLength(2)
  })

  it('keeps the history when the model returns no summary', async () => {
    const { compactor } = fakeCompactor({ summary: '' })
    const { s, fakes, events } = session([fullTurn(900), { steps: [['token', 'next']] }], compactor)
    await s.prompt('one')
    await s.prompt('two')
    expect(notices(events)).toEqual(['Could not compact the conversation: the model returned no summary.'])
    expect(fakes.made[1].runs[0].history).toHaveLength(2)
  })

  it('cancel stops a running compaction and the turn never runs', async () => {
    let release: (v: string) => void = () => undefined
    const { compactor, calls } = fakeCompactor({ summary: () => new Promise<string>((r) => { release = r }) })
    const { s, fakes, events } = session([fullTurn(900), { steps: [['token', 'never']] }], compactor)
    await s.prompt('one')
    const second = s.prompt('two')
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    s.cancel()
    expect(calls[0].signal.aborted).toBe(true)
    expect(await second).toBe('cancelled')
    release('late summary')
    await new Promise((r) => setTimeout(r, 10))
    expect(fakes.made).toHaveLength(1)
    expect(notices(events)).toEqual([])
    expect(s.history).toHaveLength(2)
  })

  it('never compacts without a compactor', async () => {
    const { s, fakes } = session([fullTurn(999), { steps: [['token', 'next']] }], null)
    await s.prompt('one')
    await s.prompt('two')
    expect(fakes.made[1].runs[0].history).toHaveLength(2)
  })

  it('a reloaded chat does not compact again: its context starts at 0 after a compaction', async () => {
    const { compactor, calls } = fakeCompactor()
    const { s } = session([fullTurn(900), { steps: [['token', 'next']] }], compactor)
    await s.prompt('one')
    await s.prompt('two')
    const reloaded = new ChatSession({ stored: s.toStored(), createRuntime: fakeRuntimes({ steps: [['token', 'x']] }).create, persist: false, compactor })
    expect(reloaded.contextTokens).toBe(0)
    await reloaded.prompt('three')
    expect(calls).toHaveLength(1)
  })
})

describe('the autoCompact setting', () => {
  it('is on by default, in the Agent group, and can be turned off', () => {
    const cm = ConfigManager.getInstance()
    const def = SETTINGS.find((d) => d.id === 'autoCompact')!
    expect(def.group).toBe('Agent')
    expect(def.kind).toBe('toggle')
    expect(prefs(cm.get()).autoCompact).toBe(true)
    def.set!(cm, false)
    expect(prefs(cm.get()).autoCompact).toBe(false)
    def.set!(cm, true)
    expect(prefs(cm.get()).autoCompact).toBe(true)
  })

  it('off: the model compactor is never due and asks no server', async () => {
    const cm = ConfigManager.getInstance()
    cm.set({ context: { autoCompact: false } })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      expect(await modelCompactor.due(1_000_000, 'build')).toBe(false)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
      cm.set({ context: { autoCompact: true } })
    }
  })
})
