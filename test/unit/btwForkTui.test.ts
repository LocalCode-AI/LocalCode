import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-btwfork-tui-'))
const { planFork, sessionName, tuiForkCommand } = await import('../../src/hooks/forkCommand')
const { tuiSideContext } = await import('../../src/hooks/useBtw')
type AgentMessage = import('../../src/shared/types').AgentMessage
type Message = import('../../src/shared/types').Message

let n = 0
const msg = (content: string, extra: Partial<AgentMessage> = {}): AgentMessage =>
  ({ id: `m${++n}`, timestamp: n, type: 'text', content, ...extra }) as AgentMessage
const done = (content: string) => ({ ...msg(content), type: 'done' }) as AgentMessage

const transcript = () => [
  msg('> one', { turn: 'k:1' }), done('A1'),
  msg('> [steer] hm'),
  msg('> two', { turn: 'k:2' }), done('A2'),
]
const conv: Message[] = [
  { role: 'user', content: 'one' }, { role: 'assistant', content: 'A1' },
  { role: 'user', content: 'two' }, { role: 'assistant', content: 'A2' },
]

describe('planFork', () => {
  it('keeps everything, or up to your message n and its answer', () => {
    const all = planFork(transcript(), conv, undefined, false, new Map())
    expect(all).toMatchObject({ conv, dropped: [] })
    expect((all as any).messages).toHaveLength(5)

    const marks = new Map([['k:2', { conv: conv.slice(0, 2) }]])
    const first = planFork(transcript(), conv, 1, false, marks) as any
    expect(first.messages.map((m: AgentMessage) => m.content)).toEqual(['> one', 'A1', '> [steer] hm'])
    expect(first.conv).toEqual(conv.slice(0, 2))
    expect(first.dropped).toEqual(['k:2'])
    // Without a mark the conversation is rebuilt from the messages.
    expect((planFork(transcript(), conv, 1, false, new Map()) as any).conv).toBeNull()
  })

  it('refuses an empty chat, a number too high, and the message still being answered', () => {
    expect(planFork([], [], undefined, false, new Map())).toEqual({ error: 'There is nothing to fork yet.' })
    expect(planFork(transcript(), conv, 3, false, new Map())).toHaveProperty('error', expect.stringMatching(/no message 3/))
    expect(planFork(transcript(), conv, 2, true, new Map())).toHaveProperty('error', expect.stringMatching(/still working/))
    expect(planFork([msg('> only', { turn: 'k:9' })], [], undefined, true, new Map())).toHaveProperty('error', expect.stringMatching(/Nothing is finished/))
  })

  it('copies only what is finished while the agent works on your last message', () => {
    const marks = new Map([['k:2', { conv: conv.slice(0, 2) }]])
    const p = planFork(transcript(), conv.slice(0, 2), undefined, true, marks) as any
    expect(p.messages.map((m: AgentMessage) => m.content)).toEqual(['> one', 'A1', '> [steer] hm'])
    expect(p.conv).toEqual(conv.slice(0, 2))
    expect(p.dropped).toEqual(['k:2'])
  })
})

describe('sessionName', () => {
  it('makes a safe, unique name', () => {
    expect(sessionName('Fix the für loader!', [])).toBe('Fix-the-fur-loader')
    expect(sessionName('../../etc', [])).toBe('etc')
    expect(sessionName('', [])).toBe('chat')
    expect(sessionName('x', ['x', 'X-2'])).toBe('x-3')
  })
})

describe('tuiForkCommand', () => {
  const ctx = (over: Record<string, unknown> = {}) => {
    const saved: Array<[string, AgentMessage[]]> = []
    const out = { said: [] as string[][], errors: [] as string[], applied: null as any, title: '' }
    const c = {
      cwd: tmpdir(), title: 'one', running: false, messages: transcript(), conv, marks: new Map(),
      sessions: { list: () => ['one'], save: (name: string, m: AgentMessage[]) => saved.push([name, m]) },
      apply: (plan: unknown, title: string) => { out.applied = plan; out.title = title },
      moveTo: () => { throw new Error('no move') },
      say: (_t: string, lines: string[]) => out.said.push(lines),
      error: (t: string) => out.errors.push(t),
      ...over,
    }
    return { c, saved, out }
  }

  it('saves the original as a session and goes on in the fork', async () => {
    const { c, saved, out } = ctx()
    await tuiForkCommand('/fork 1', c)
    expect(out.errors).toEqual([])
    expect(saved).toHaveLength(1)
    expect(saved[0][0]).toBe('one-2')
    expect(saved[0][1]).toHaveLength(5)
    expect(out.title).toBe('one (fork)')
    expect(out.applied.messages).toHaveLength(3)
    expect(out.said[0].join(' ')).toContain('/session load one-2')
  })

  it('while the agent works, saves the finished part as the fork and stays in the running chat', async () => {
    const { c, saved, out } = ctx({ running: true })
    await tuiForkCommand('/fork', c)
    expect(out.errors).toEqual([])
    expect(out.applied).toBeNull()
    expect(saved.map(([name, m]) => [name, m.map((x) => x.content)])).toEqual([['one-fork', ['> one', 'A1', '> [steer] hm']]])
    expect(out.said[0].join(' ')).toContain('/session load one-fork')
  })

  it('says why it cannot fork, and saves nothing then', async () => {
    const bad = ctx()
    await tuiForkCommand('/fork nonsense', bad.c)
    expect(bad.out.errors[0]).toMatch(/^Usage: \/fork/)
    const noBranch = ctx()
    await tuiForkCommand('/branch worktree', noBranch.c)
    expect(noBranch.out.errors[0]).toMatch(/does not work on a separate branch/)
    expect([...bad.saved, ...noBranch.saved]).toEqual([])
  })
})

describe('tuiSideContext', () => {
  it('adds the running message and its steps', () => {
    const steps: Message[] = [{ role: 'assistant', content: '{"tool":"ls"}' }, { role: 'user', content: 'Tool "ls" result:\na' }]
    expect(tuiSideContext(conv, transcript(), false, steps)).toBe(conv)
    const during = tuiSideContext(conv, [...transcript(), msg('> three')], true, steps)
    expect(during.slice(4).map((m) => m.content)).toEqual(['three', '{"tool":"ls"}', 'Tool "ls" result:\na'])
  })
})
