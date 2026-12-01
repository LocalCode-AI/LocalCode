import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { ChatSession, OUTPUT_TAIL } from '../../src/core/ChatSession'
import { loadChat } from '../../src/core/chatStore'
import type { ChatEvent } from '../../src/core/events'
import { fakeRuntimes, type FakeScript, type Step } from './fakeRuntime'

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-session-'))
})

function session(scripts: FakeScript[], extra: Partial<ConstructorParameters<typeof ChatSession>[0]> = {}) {
  const fakes = fakeRuntimes(...scripts)
  const s = new ChatSession({ cwd: process.cwd(), createRuntime: fakes.create, persist: false, ...extra })
  const events: ChatEvent[] = []
  s.on('event', (e: ChatEvent) => events.push(e))
  return { s, fakes, events }
}

const of = <K extends ChatEvent['kind']>(events: ChatEvent[], kind: K) =>
  events.filter((e): e is Extract<ChatEvent, { kind: K }> => e.kind === kind)

const toolCall = { tool: 'write_file', arguments: { path: 'a.txt', content: 'new' } }

describe('ChatSession', () => {
  it('streams text', async () => {
    const { s, events } = session([{ steps: [['token', 'Hel'], ['token', 'lo']] }])
    expect(await s.prompt('hi there')).toBe('end_turn')
    expect(of(events, 'text').map((e) => e.delta)).toEqual(['Hel', 'lo'])
    const done = of(events, 'done')
    expect(done).toHaveLength(1)
    expect(done[0].stopReason).toBe('end_turn')
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'Hello' })
    expect(s.history.at(-2)).toEqual({ role: 'user', content: 'hi there' })
    expect(s.busy).toBe(false)
  })

  it('splits think tags across chunks', async () => {
    const { s, events } = session([{ steps: [['token', '<thi'], ['token', 'nk>plan</th'], ['token', 'ink>answer']] }])
    await s.prompt('q')
    expect(of(events, 'thought').map((e) => e.delta).join('')).toBe('plan')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe('answer')
  })

  it('assigns tool ids and maps the diff', async () => {
    const result = {
      success: true, output: 'wrote a.txt',
      meta: { diffPath: 'a.txt', diffOld: ['old'], diffNew: ['new', 'line'] },
    }
    const { s, events } = session([{
      steps: [
        ['confirm_required', { toolCall, reason: 'writes a file', dangerous: false }],
        ['wait'],
        ['tool_call', { toolCall }],
        ['tool_result', { toolCall, result }],
      ],
      done: { response: 'done', aborted: false },
    }])
    s.on('event', (e: ChatEvent) => { if (e.kind === 'permission') s.answerPermission(e.id, 'allow') })
    await s.prompt('write it')
    expect(of(events, 'permission')[0]).toMatchObject({ id: 't1', tool: 'write_file', reason: 'writes a file', dangerous: false })
    expect(of(events, 'tool_call')[0].id).toBe('t1')
    const tr = of(events, 'tool_result')[0]
    expect(tr.id).toBe('t1')
    expect(tr.diff).toEqual({ path: 'a.txt', oldText: 'old', newText: 'new\nline' })
    // Tool messages land in the history between the prompt and the answer.
    expect(s.history.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(s.history[2].content).toBe('Tool "write_file" result:\nwrote a.txt')
  })

  it('passes the permission choice to the runtime', async () => {
    const { s, fakes } = session([{
      steps: [['confirm_required', { toolCall, reason: 'r' }], ['wait'], ['tool_call', { toolCall }]],
      done: { response: 'ok' },
    }])
    s.on('event', (e: ChatEvent) => { if (e.kind === 'permission') s.answerPermission('t1', 'always') })
    await s.prompt('go')
    expect(fakes.made[0].confirms).toEqual([[true, true]])
  })

  it('denies the open permission on cancel', async () => {
    const { s, fakes, events } = session([{ steps: [['confirm_required', { toolCall, reason: 'r' }], ['wait'], ['token', 'never']] }])
    s.on('event', (e: ChatEvent) => { if (e.kind === 'permission') s.cancel() })
    expect(await s.prompt('go')).toBe('cancelled')
    expect(fakes.made[0].confirms).toEqual([[false, false]])
    expect(fakes.made[0].aborts).toBe(1)
    expect(of(events, 'done')).toEqual([expect.objectContaining({ stopReason: 'cancelled', response: '' })])
    expect(of(events, 'text')).toEqual([])
    expect(s.history).toEqual([])
  })

  it('switches from plan to build to carry out the plan', async () => {
    const { s, fakes, events } = session([{ steps: [['token', 'done']] }], {
      mode: 'plan',
      stored: {
        version: 1, id: 'c_abcdefabcdef', title: 'old', cwd: process.cwd(), mode: 'plan', createdAt: 1, updatedAt: 1,
        history: [{ role: 'user', content: 'plan it' }, { role: 'assistant', content: 'the plan' }],
        transcript: [],
      },
    })
    await s.prompt('setz das um')
    expect(fakes.made[0].runs[0].mode).toBe('build')
    expect(s.mode).toBe('build')
    const kinds = events.map((e) => e.kind)
    expect(kinds.indexOf('mode')).toBeLessThan(kinds.indexOf('text'))
    expect(of(events, 'mode')[0].mode).toBe('build')
    expect(of(events, 'notice')[0].text).toBe('Switched to build mode to carry out the plan. File changes still ask for your permission.')
  })

  it('stays in plan mode for a question', async () => {
    const { s, fakes } = session([{ steps: [] , done: { response: 'a' } }], {
      mode: 'plan',
      stored: {
        version: 1, id: 'c_abcdefabcdef', title: 'old', cwd: process.cwd(), mode: 'plan', createdAt: 1, updatedAt: 1,
        history: [{ role: 'user', content: 'plan it' }], transcript: [],
      },
    })
    await s.prompt('soll ich das umsetzen?')
    expect(fakes.made[0].runs[0].mode).toBe('plan')
  })

  it('queues a prompt sent while busy', async () => {
    const { s, fakes, events } = session([
      { steps: [['token', 'one'], ['wait']] },
      { steps: [['token', 'two']] },
    ])
    const first = s.prompt('first')
    expect(s.busy).toBe(true)
    const second = s.prompt('second')
    // Let the first turn reach its wait step, then let it finish.
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    fakes.made[0].release()
    expect(await first).toBe('end_turn')
    expect(await second).toBe('end_turn')
    expect(of(events, 'user').map((e) => e.text)).toEqual(['first', 'second'])
    // The queued turn saw the first one in its history.
    expect(fakes.made[1].runs[0].history.map((m) => m.content)).toEqual(['first', 'one'])
  })

  it('loads @files for the human but never for another agent', async () => {
    // session() works in process.cwd(), the repo, which has a package.json.
    const { s, fakes } = session([{ steps: [] }, { steps: [] }])
    await s.prompt('look at @package.json')
    await s.prompt('look at @package.json', { from: 'Bob' })
    const [human, agent] = fakes.made.map((f) => f.runs[0])
    expect(human.attachments.map((a) => a.name)).toEqual(['package.json'])
    expect(human.delivered).toBe(false)
    expect(agent.attachments).toEqual([])
    expect(agent.instruction).toContain('look at @package.json')
    expect(agent.delivered).toBe(true)
  })

  it('resolves once when the runtime reports an error then done', async () => {
    const { s, events } = session([{ steps: [['error', 'LM Studio is not running']], done: { response: '' } }])
    expect(await s.prompt('hi')).toBe('error')
    expect(of(events, 'error')[0].message).toBe('LM Studio is not running')
    expect(of(events, 'done')).toHaveLength(1)
    expect(s.history).toEqual([])
  })

  it('words the retry notice for a network error', async () => {
    const { s, events } = session([{ steps: [['token', '\n[Retrying after error: TypeError: fetch failed]\n'], ['token', 'ok']] }])
    await s.prompt('go')
    expect(of(events, 'notice').map((e) => e.text)).toEqual(['The model server did not answer. Trying again.'])
  })

  it('cuts long titles at a word', async () => {
    const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima'
    const a = session([{ steps: [] }]).s
    await a.prompt(words)
    expect(a.title).toBe('alpha bravo charlie delta echo foxtrot golf hotel india…')
    expect(a.title!.length).toBeLessThanOrEqual(61)
    const b = session([{ steps: [] }]).s
    await b.prompt('x'.repeat(40) + ' ' + 'y'.repeat(40))
    expect(b.title).toBe('x'.repeat(40) + '…')
    const c = session([{ steps: [] }]).s
    await c.prompt('z'.repeat(90))
    expect(c.title).toBe('z'.repeat(60) + '…')
    const d = session([{ steps: [] }]).s
    await d.prompt('a'.repeat(20) + ' ' + 'b'.repeat(80))
    expect(d.title).toBe('a'.repeat(20) + ' ' + 'b'.repeat(39) + '…')
  })

  it('persists title and coalesced transcript', async () => {
    const { s } = session([{ steps: [['token', 'Hel'], ['token', 'lo']] }], { persist: true })
    await s.prompt('  fix   the @src/nope.ts   bug  ')
    const stored = loadChat(s.id)
    expect(stored?.title).toBe('fix the bug')
    expect(stored?.transcript.filter((e) => e.kind === 'text')).toEqual([{ kind: 'text', delta: 'Hello' }])
    expect(stored?.transcript[0]).toMatchObject({ kind: 'user' })
    expect(stored?.transcript.at(-1)).toMatchObject({ kind: 'done', stopReason: 'end_turn' })
  })

  it('ends the turn on cancel without waiting for a long tool', async () => {
    const { s, fakes, events } = session([{ steps: [['tool_call', { toolCall }], ['hang'], ['token', 'late']] }])
    s.on('event', (e: ChatEvent) => { if (e.kind === 'tool_call') s.cancel() })
    expect(await s.prompt('go')).toBe('cancelled')
    expect(s.busy).toBe(false)
    // The run finishes in the background; nothing of it reaches the chat.
    fakes.made[0].release()
    await new Promise((r) => setTimeout(r, 10))
    expect(of(events, 'done')).toHaveLength(1)
    expect(of(events, 'text')).toEqual([])
  })

  it('ends the turn with an error when the runtime cannot be created', async () => {
    const s = new ChatSession({ cwd: process.cwd(), persist: false, createRuntime: () => { throw new Error('no runtime') } })
    const events: ChatEvent[] = []
    s.on('event', (e: ChatEvent) => events.push(e))
    expect(await s.prompt('hi')).toBe('error')
    expect(s.busy).toBe(false)
    expect(of(events, 'error')[0].message).toContain('no runtime')
  })

  it('keeps text-mode tool calls out of the text', async () => {
    const call = '{"tool": "read_file", "arguments": {"path": "a.txt"}}'
    const { s, events } = session([{
      steps: [
        ['token', 'Let me look.\n'], ['token', '{"to'], ['token', call.slice(4)],
        ['tool_call', { toolCall }], ['tool_result', { toolCall, result: { success: true, output: 'x' } }],
        ['thinking'], ['token', 'It says x.'],
      ],
      done: { response: 'It says x.' },
    }])
    await s.prompt('read it')
    // Two replies of one turn are two paragraphs.
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe('Let me look.\n\nIt says x.')
  })

  it('separates two replies that have no tool call between them', async () => {
    const { s, events } = session([{ steps: [['thinking'], ['token', 'first'], ['thinking'], ['token', 'second']] }])
    await s.prompt('q')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe('first\n\nsecond')
    // A reply that showed nothing adds no gap.
    const quiet = session([{ steps: [['thinking'], ['token', '{"tool": "read_file", "arguments": {}}'], ['tool_call', { toolCall }], ['thinking'], ['token', 'only']] }])
    await quiet.s.prompt('q')
    expect(of(quiet.events, 'text').map((e) => e.delta).join('')).toBe('only')
  })

  it('keeps a tool call in the middle of a line out of the text', async () => {
    const reply = 'Sure. {"tool": "read_file", "arguments": {"path": "a.txt"}}'
    const { s, events } = session([{
      steps: [...reply].map((t): Step => ['token', t]).concat([['tool_call', { toolCall }]]),
      done: { response: '' },
    }])
    await s.prompt('read it')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe('Sure.')
    // A brace that does not become a tool call is answer text after all.
    const plain = 'Use {"a": 1} here.'
    const other = session([{ steps: [...plain].map((t): Step => ['token', t]) }])
    await other.s.prompt('q')
    expect(of(other.events, 'text').map((e) => e.delta).join('')).toBe(plain)
  })

  it('keeps native tool-call deltas out of the text', async () => {
    const { s, events } = session([{
      steps: [
        ['token', 'Writing it'], ['token', '\n{"tool": "write_file", "arguments": '], ['token', '{"path": "a.txt", "content": "secret"}'],
        ['tool_call', { toolCall }],
      ],
      done: { response: '' },
    }])
    await s.prompt('write it')
    const text = of(events, 'text').map((e) => e.delta).join('')
    expect(text).toBe('Writing it')
  })

  it('strips the DONE: marker', async () => {
    const { s, events } = session([{ steps: [['token', 'DONE:'], ['token', ' hi']] }])
    await s.prompt('q')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe('hi')
  })

  it('shows the summary when the final reply was only a tool call', async () => {
    const { s, events } = session([{
      steps: [['token', '{"tool": "write_file", "arguments": {}}\nDONE: wrote it'], ['tool_call', { toolCall }]],
      done: { response: 'wrote it' },
    }])
    await s.prompt('go')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe('wrote it')
  })

  it('the error event carries the runtime error code', async () => {
    const { s, events } = session([{ steps: [['error', 'Ollama is not reachable.', 'provider_unreachable']], done: { response: '' } }])
    expect(await s.prompt('hi')).toBe('error')
    expect(of(events, 'error')[0]).toMatchObject({ message: 'Ollama is not reachable.', code: 'provider_unreachable' })
  })

  it('turns retry lines into notices', async () => {
    const { s, events } = session([{ steps: [['token', '\n[Retrying after error: boom]\n'], ['token', 'ok']] }])
    await s.prompt('q')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe('ok')
    expect(of(events, 'notice').map((e) => e.text)).toEqual(['Trying again after an error: boom'])
  })

  it('does not change the stored chat it resumes', async () => {
    const stored = {
      version: 1 as const, id: 'c_abcdefabcdef', title: 't', cwd: process.cwd(), mode: 'build' as const, createdAt: 1, updatedAt: 1,
      history: [], transcript: [{ kind: 'text' as const, delta: 'a' }],
    }
    const { s } = session([], { stored })
    s.setMode('plan')
    expect(s.transcript[0]).toEqual(stored.transcript[0])
    expect(s.transcript[0]).not.toBe(stored.transcript[0])
  })

  it('saves at least every 5 s while events keep coming', () => {
    vi.useFakeTimers()
    try {
      const { s } = session([], { persist: true })
      for (let i = 0; i < 13; i++) {
        s.setMode(i % 2 ? 'build' : 'plan')
        vi.advanceTimersByTime(400)
      }
      expect(loadChat(s.id)).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('streams a JSON code block the user asked for', async () => {
    const reply = 'here is json:\n```json\n{"a":1}\n```'
    const pieces = ['here is json:\n', '``', '`json\n', '{"a', '":1}\n', '```']
    expect(pieces.join('')).toBe(reply)
    const { s, events } = session([{ steps: pieces.map((t): Step => ['token', t]) }])
    await s.prompt('show me json')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe(reply)
  })

  it('tells a closing fence from a fenced tool call', async () => {
    const block = 'See:\n```json\n{"a":1}\n```'
    const { s, events } = session([{
      steps: [...`${block}\n{"tool": "read_file", "arguments": {}}`].map((t): Step => ['token', t]).concat([['tool_call', { toolCall }]]),
      done: { response: '' },
    }])
    await s.prompt('read it')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe(block)
  })

  it('keeps a fenced tool call out of the text', async () => {
    const { s, events } = session([{
      steps: [
        ['token', '```json\n'], ['token', '{"tool": "read_file", '], ['token', '"arguments": {"path": "a.txt"}}\n```'],
        ['tool_call', { toolCall }],
      ],
      done: { response: '' },
    }])
    await s.prompt('read it')
    expect(of(events, 'text')).toEqual([])
  })

  it('starts the reply afresh after a retry', async () => {
    const retry = '\n[Retrying after error: boom]\n'
    const held = session([{ steps: [['token', '{"to'], ['token', retry], ['token', 'Hello']] }])
    await held.s.prompt('q')
    expect(of(held.events, 'text').map((e) => e.delta).join('')).toBe('Hello')
    // A failed attempt that was already cut at a tool call must not swallow the retried answer.
    const cut = session([{ steps: [['token', '{"tool": "read_file", "arg'], ['token', retry], ['token', 'Hello']] }])
    await cut.s.prompt('q')
    expect(of(cut.events, 'text').map((e) => e.delta).join('')).toBe('Hello')
  })

  it('keeps pretty-printed tool calls out of the text', async () => {
    const call = '{\n  "tool": "read_file",\n  "arguments": {}\n}'
    for (const reply of [`Reading.\n${call}`, `\`\`\`json\n${call}\n\`\`\``]) {
      const { s, events } = session([{
        steps: [...reply].map((t): Step => ['token', t]).concat([['tool_call', { toolCall }]]),
        done: { response: '' },
      }])
      await s.prompt('read it')
      expect(of(events, 'text').map((e) => e.delta).join('').trimEnd()).toBe(reply.startsWith('Reading') ? 'Reading.' : '')
    }
  })

  it('keeps only the tail of long tool output', async () => {
    const shell = { tool: 'run_shell', arguments: { command: 'big' } }
    const big = 'x'.repeat(30_000) + 'END'
    const { s, events } = session([{
      steps: [
        ['tool_call', { toolCall: shell }],
        ['tool_output', { toolCall: shell, chunk: 'y'.repeat(15_000) }],
        ['tool_output', { toolCall: shell, chunk: 'z'.repeat(15_000) }],
        ['tool_result', { toolCall: shell, result: { success: false, output: big, error: big } }],
      ],
    }])
    await s.prompt('go')
    const out = s.transcript.find((e) => e.kind === 'tool_output') as Extract<ChatEvent, { kind: 'tool_output' }>
    expect(out.chunk).toBe('y'.repeat(5_000) + 'z'.repeat(15_000))
    const result = of(events, 'tool_result')[0]
    expect(result.output).toHaveLength(OUTPUT_TAIL)
    expect(result.output.endsWith('END')).toBe(true)
    expect(result.error).toHaveLength(OUTPUT_TAIL)
  })

  it('shows a prompt under another text and title', async () => {
    const { s, fakes, events } = session([{ steps: [['token', 'ok']] }])
    await s.prompt('the long review prompt', { display: '/review', title: 'Review uncommitted changes' })
    expect(fakes.made[0].runs[0].instruction).toBe('the long review prompt')
    expect(of(events, 'user')[0].text).toBe('/review')
    expect(s.title).toBe('Review uncommitted changes')
    // The model still sees what it was asked.
    expect(s.history[0]).toEqual({ role: 'user', content: 'the long review prompt' })
  })

  it('keeps slash command replies in the transcript', async () => {
    const { s, fakes, events } = session([{ steps: [['token', 'one'], ['hang']] }])
    s.commandReply('/undo', 'Nothing to undo.')
    expect(s.transcript).toEqual([{ kind: 'user', text: '/undo' }, { kind: 'text', delta: 'Nothing to undo.' }])
    // During a turn the reply must not run into the streamed answer.
    const turn = s.prompt('go')
    await vi.waitFor(() => expect(of(events, 'text').map((e) => e.delta)).toContain('one'))
    s.commandReply('/init', 'Created LOCALCODE.md.')
    expect(s.transcript.at(-1)).toEqual({ kind: 'notice', text: 'Created LOCALCODE.md.' })
    fakes.made[0].release()
    await turn
  })

  it('streams a line-start brace that is not a tool call', async () => {
    const reply = 'Config:\n{\n  "a": 1\n}'
    const { s, events } = session([{ steps: [...reply].map((t): Step => ['token', t]) }])
    await s.prompt('q')
    expect(of(events, 'text').map((e) => e.delta).join('')).toBe(reply)
  })
})
