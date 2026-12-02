import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { ChatSession, MAX_QUEUED } from '../../src/core/ChatSession'
import type { ChatEvent, QueueState } from '../../src/core/events'
import { historyFromTranscript } from '../../src/core/rewind'
import { AgentRuntime } from '../../src/agent/AgentRuntime'
import { fakeRuntimes, type FakeScript } from './fakeRuntime'

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-queue-'))
})

function session(scripts: FakeScript[]) {
  const fakes = fakeRuntimes(...scripts)
  const s = new ChatSession({ cwd: process.cwd(), createRuntime: fakes.create, persist: false, compactor: null })
  const events: ChatEvent[] = []
  const queues: QueueState[] = []
  const turns: string[] = []
  s.on('event', (e: ChatEvent) => events.push(e))
  s.on('queue', (q: QueueState) => queues.push(q))
  s.on('turn', (t: string) => turns.push(t))
  return { s, fakes, events, queues, turns }
}

const of = <K extends ChatEvent['kind']>(events: ChatEvent[], kind: K) =>
  events.filter((e): e is Extract<ChatEvent, { kind: K }> => e.kind === kind)

const tick = () => new Promise((r) => setTimeout(r, 5))
const toolCall = { tool: 'read_file', arguments: { path: 'a.txt' } }
const result = { success: true, output: 'contents' }

describe('queue', () => {
  it('runs queued messages in order, says what waits, and marks them as queued', async () => {
    const { s, fakes, events, queues, turns } = session([
      { steps: [['token', 'one'], ['wait']] },
      { steps: [['token', 'two']] },
      { steps: [['token', 'three']] },
    ])
    const first = s.prompt('first')
    const second = s.prompt('second')
    const third = s.prompt('third')
    expect(s.queueState).toEqual({
      paused: false,
      items: [{ id: 'q2', text: 'second', kind: 'prompt' }, { id: 'q3', text: 'third', kind: 'prompt' }],
    })
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    fakes.made[0].release()
    expect(await Promise.all([first, second, third])).toEqual(['end_turn', 'end_turn', 'end_turn'])
    expect(of(events, 'user').map((e) => [e.text, e.queued])).toEqual([['first', undefined], ['second', true], ['third', true]])
    expect(queues.map((q) => q.items.map((i) => i.text))).toEqual([['second'], ['second', 'third'], ['third'], []])
    // The queued ones start on their own: each says so, and when it ends.
    expect(turns).toEqual(['start', 'end', 'start', 'end'])
  })

  it('a stop pauses your queued messages instead of dropping them, and resume runs them', async () => {
    const { s, fakes, events, queues } = session([
      { steps: [['token', 'working'], ['hang']] },
      { steps: [['token', 'two']] },
      { steps: [['token', 'three']] },
    ])
    const first = s.prompt('first')
    const second = s.prompt('second')
    const third = s.prompt('third')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    s.cancel()
    expect(await first).toBe('cancelled')
    await tick()
    // Nothing else started, and the queue says it is paused.
    expect(fakes.made).toHaveLength(1)
    expect(s.busy).toBe(false)
    expect(queues.at(-1)).toEqual({ paused: true, items: [{ id: 'q2', text: 'second', kind: 'prompt' }, { id: 'q3', text: 'third', kind: 'prompt' }] })
    s.resume()
    expect(await second).toBe('end_turn')
    expect(await third).toBe('end_turn')
    expect(of(events, 'user').map((e) => e.text)).toEqual(['first', 'second', 'third'])
    expect(s.queueState).toEqual({ paused: false, items: [] })
  })

  it('a stop sends another agent\'s queued message back as cancelled', async () => {
    const { s, fakes } = session([{ steps: [['hang']] }, { steps: [] }])
    s.prompt('first')
    const theirs = s.prompt('from them', { from: 'Bob' })
    const mine = s.prompt('mine')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    s.cancel()
    expect(await theirs).toBe('cancelled')
    expect(s.queueState.items.map((i) => i.text)).toEqual(['mine'])
    s.resume()
    expect(await mine).toBe('end_turn')
  })

  it('a new message while the queue is paused runs at once; the paused ones keep waiting', async () => {
    const { s, fakes, events } = session([{ steps: [['hang']] }, { steps: [] }, { steps: [] }])
    s.prompt('first')
    const waiting = s.prompt('waiting')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    s.cancel()
    expect(await s.prompt('new one')).toBe('end_turn')
    await tick()
    expect(of(events, 'user').map((e) => e.text)).toEqual(['first', 'new one'])
    expect(s.queueState).toEqual({ paused: true, items: [{ id: 'q2', text: 'waiting', kind: 'prompt' }] })
    s.resume()
    expect(await waiting).toBe('end_turn')
  })

  it('removes and edits a queued message; refuses an empty text and another agent\'s message', async () => {
    const { s, fakes } = session([{ steps: [['wait']] }, { steps: [] }])
    const first = s.prompt('first')
    const gone = s.prompt('drop me')
    const kept = s.prompt('typo')
    const theirs = s.prompt('theirs', { from: 'Bob' })
    expect(s.unqueue('q2')).toBe(true)
    expect(await gone).toBe('cancelled')
    expect(s.unqueue('q2')).toBe(false)
    expect(s.editQueued('q3', 'fixed')).toBe(true)
    expect(s.editQueued('q3', '   ')).toBe(false)
    expect(s.editQueued('q4', 'not yours')).toBe(false)
    expect(s.unqueue('q4')).toBe(true)
    expect(await theirs).toBe('cancelled')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    fakes.made[0].release()
    await first
    expect(await kept).toBe('end_turn')
    expect(fakes.made[1].runs[0].instruction).toBe('fixed')
  })

  it('takes no more than MAX_QUEUED waiting messages, and says so', async () => {
    const { s, fakes, events } = session([{ steps: [['wait']] }])
    s.prompt('first')
    for (let i = 0; i < MAX_QUEUED; i++) s.prompt(`m${i}`)
    expect(await s.prompt('one too many')).toBe('cancelled')
    expect(s.queueState.items).toHaveLength(MAX_QUEUED)
    expect(of(events, 'notice').at(-1)?.text).toBe(`${MAX_QUEUED} messages are waiting already. This one was not queued.`)
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    s.dispose()
  })

  it('dispose ends what waits as cancelled', async () => {
    const { s, fakes } = session([{ steps: [['hang']] }])
    s.prompt('first')
    const waiting = s.prompt('waiting')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    s.dispose()
    expect(await waiting).toBe('cancelled')
    expect(s.queueState).toEqual({ paused: false, items: [] })
  })
})

describe('steer', () => {
  it('sends a message into the running turn: the model gets it before its next step', async () => {
    const { s, fakes, events, queues } = session([{
      steps: [['tool_call', { toolCall }], ['wait'], ['tool_result', { toolCall, result }], ['deliver'], ['token', 'done']],
    }])
    const turn = s.prompt('read it')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    await vi.waitFor(() => expect(of(events, 'tool_call')).toHaveLength(1))
    expect(s.steer('use the other file')).toEqual({ id: 'q2' })
    expect(fakes.made[0].injected).toEqual(['use the other file'])
    // Waiting until the model has it.
    expect(queues.at(-1)!.items).toEqual([{ id: 'q2', text: 'use the other file', kind: 'steer' }])
    fakes.made[0].release()
    expect(await turn).toBe('end_turn')
    expect(of(events, 'steer')).toEqual([{ kind: 'steer', text: 'use the other file' }])
    expect(queues.at(-1)!.items).toEqual([])
    // The history has it where the model got it: after the step, before the answer.
    expect(s.history.map((m) => m.content)).toEqual([
      'read it',
      JSON.stringify({ tool: 'read_file', arguments: { path: 'a.txt' } }),
      'Tool "read_file" result:\ncontents',
      '[User message during task]: use the other file',
      'done',
    ])
    // Never a message rewind goes back to.
    expect(s.ownMessages().map((m) => m.text)).toEqual(['read it'])
  })

  it('a steer sent before the run starts reaches it', async () => {
    const { s, fakes } = session([{ steps: [['deliver']] }])
    const turn = s.prompt('go')
    expect(s.steer('early')).not.toBeNull()
    await turn
    expect(fakes.made[0].injected).toEqual(['early'])
  })

  it('nothing to steer when no turn runs, or with an empty text', async () => {
    const { s } = session([{ steps: [['wait']] }])
    expect(s.steer('hello')).toBeNull()
    s.prompt('go')
    expect(s.steer('   ')).toBeNull()
  })

  it('a steer the model never got runs next as a turn of its own, announced with turn start and end', async () => {
    const { s, fakes, events, turns } = session([
      { steps: [['wait'], ['token', 'first answer']] },
      { steps: [['token', 'second answer']] },
    ])
    const first = s.prompt('first')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    s.steer('one more thing')
    fakes.made[0].release()
    expect(await first).toBe('end_turn')
    await vi.waitFor(() => expect(turns).toEqual(['start', 'end']))
    expect(of(events, 'user').map((e) => [e.text, e.queued, e.late])).toEqual([['first', undefined, undefined], ['one more thing', true, true]])
    expect(fakes.made[1].runs[0].instruction).toBe('one more thing')
    expect(of(events, 'steer')).toEqual([])
  })

  it('a stop keeps a steer the model never got, first in the paused queue', async () => {
    const { s, fakes } = session([{ steps: [['hang']] }, { steps: [] }])
    s.prompt('first')
    const queued = s.prompt('queued')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    s.steer('steered')
    s.cancel()
    expect(s.queueState).toEqual({
      paused: true,
      items: [{ id: 'q3', text: 'steered', kind: 'prompt', late: true }, { id: 'q2', text: 'queued', kind: 'prompt' }],
    })
    expect(fakes.made).toHaveLength(1)
    // Removing everything that waits lifts the pause.
    expect(s.unqueue('q3')).toBe(true)
    expect(s.unqueue('q2')).toBe(true)
    expect(await queued).toBe('cancelled')
    expect(s.queueState).toEqual({ paused: false, items: [] })
  })

  it('a reload rebuilds the history with the steer in it', () => {
    const history = historyFromTranscript([
      { kind: 'user', text: 'go' },
      { kind: 'text', delta: 'looking' },
      { kind: 'steer', text: 'also b' },
      { kind: 'text', delta: 'done' },
    ], 60)
    expect(history).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'looking' },
      { role: 'user', content: '[User message during task]: also b' },
      { role: 'assistant', content: 'done' },
    ])
  })
})

describe('AgentRuntime steer messages', () => {
  it('keeps a message sent before the run and hands back the ones the model never got', () => {
    const rt = new AgentRuntime()
    rt.inject('a')
    rt.inject('b')
    expect(rt.undelivered()).toEqual(['a', 'b'])
    expect(rt.undelivered()).toEqual([])
  })
})

describe('TUI hints for the queue', () => {
  it('names enter, tab and the queued messages while the agent works', async () => {
    const { footerHints } = await import('../../src/shared/keymap')
    const ctx = { uiMode: 'chat' as const, agentMode: 'build' as const, hasSuggestion: false, hasToolResults: false }
    expect(footerHints({ ...ctx, isRunning: true })).toEqual([
      { keys: 'ctrl+c', label: 'stop' }, { keys: 'enter', label: 'queue' }, { keys: 'tab', label: 'steer' },
    ])
    expect(footerHints({ ...ctx, isRunning: true, queued: 2 })).toContainEqual({ keys: '↑', label: 'edit queued' })
    // A paused queue says what to do above the prompt; the footer stays as it is.
    expect(footerHints({ ...ctx, isRunning: false, queued: 1, queuePaused: true }).map((h) => h.keys)).not.toContain('↑')
  })
})
