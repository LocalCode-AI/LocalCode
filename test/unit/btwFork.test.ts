import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { fakeRuntimes } from './fakeRuntime'

// git is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-btwfork-'))
const {
  BTW_ANSWER_MAX, BTW_KEEP, BTW_SEND, BTW_SYSTEM_PROMPT, BtwError, BtwLog, askBtw, btwMessages, btwQuestion, cleanQuestion, visibleAnswer,
} = await import('../../src/core/btw')
const { ForkError, forkChat, forkCommand, forkTitle } = await import('../../src/core/fork')
const { ChatSession } = await import('../../src/core/ChatSession')
const { createWorktree, findWorktree, forkWorktree, discardWorktree } = await import('../../src/agent/worktree')
type StoredChat = import('../../src/core/chatStore').StoredChat
type Message = import('../../src/shared/types').Message

const ctl = () => new AbortController()

describe('/btw parsing', () => {
  it('finds the question and nothing else', () => {
    expect(btwQuestion('/btw what is x?')).toBe('what is x?')
    expect(btwQuestion('  /btw   two\nlines ')).toBe('two\nlines')
    expect(btwQuestion('/btw')).toBe('')
    expect(btwQuestion('/btwx')).toBeNull()
    expect(btwQuestion('tell me /btw x')).toBeNull()
  })

  it('cleans a question: no control characters, cut long', () => {
    expect(cleanQuestion('a\u001b[31mb\u0007 ')).toBe('a[31mb')
    expect(cleanQuestion('x'.repeat(10_000)).length).toBe(4000)
  })
})

describe('btwMessages', () => {
  const history: Message[] = [
    { role: 'user', content: 'fix the loader' },
    { role: 'assistant', content: '{"tool":"read_file","arguments":{"path":"a.ts"}}' },
    { role: 'user', content: 'Tool "read_file" result:\nexport const a = 1' },
    { role: 'assistant', content: 'Done.' },
  ]

  it('sends the instructions, the conversation, then the question', () => {
    const m = btwMessages(history, [], 'what did you read?')
    expect(m[0]).toEqual({ role: 'system', content: BTW_SYSTEM_PROMPT })
    expect(m.slice(1, 5)).toEqual(history)
    expect(m.at(-1)).toEqual({ role: 'user', content: expect.stringContaining('what did you read?') })
    expect(BTW_SYSTEM_PROMPT).toMatch(/no tools/)
  })

  it('shows the last earlier side questions, answers cut short', () => {
    const earlier = Array.from({ length: 8 }, (_, i) => ({ question: `q${i}`, answer: i === 7 ? 'y'.repeat(5000) : `a${i}` }))
    const m = btwMessages([], earlier, 'and why?')
    const text = m.map((x) => x.content).join('\n')
    expect(text).not.toContain('q2')
    expect(text).toContain('q3')
    expect(text).toContain('q7')
    const longest = Math.max(...m.filter((x) => x.role === 'assistant').map((x) => x.content.length))
    expect(longest).toBe(BTW_ANSWER_MAX + 1)
    expect(m.filter((x) => x.role === 'user')).toHaveLength(BTW_SEND + 1)
  })

  it('joins neighbours of one role and turns native tool calls into text', () => {
    const m = btwMessages([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: '1', name: 'bash', arguments: '{"command":"ls"}' }] },
      { role: 'tool', content: 'a.ts', tool_call_id: '1' },
    ], [], 'what is there?')
    expect(m.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(m[2].content).toContain('"tool": "bash"')
    expect(m[3].content).toContain('Tool result:\na.ts')
    expect(m[3].content).toContain('what is there?')
    expect(m.some((x) => x.tool_calls || x.tool_call_id)).toBe(false)
  })
})

describe('askBtw', () => {
  it('streams the visible answer without the thinking and returns it', async () => {
    const seen: string[] = []
    const got: Message[][] = []
    const answer = await askBtw({
      context: [{ role: 'user', content: 'hi' }], earlier: [], question: 'why?', signal: ctl().signal,
      ask: async (messages, onText) => {
        got.push(messages)
        let raw = ''
        for (const t of ['<think>hm', '</think>', 'Because', ' of x.']) { raw += t; onText(visibleAnswer(raw)) }
        return raw
      },
      onText: (t) => seen.push(t),
    })
    expect(answer).toBe('Because of x.')
    expect(seen).toEqual(['', 'Because', 'Because of x.'].filter(Boolean))
    expect(got[0].at(-1)!.content).toContain('why?')
  })

  it('refuses an empty question and an empty answer, and stops on abort', async () => {
    await expect(askBtw({ context: [], earlier: [], question: '  ', signal: ctl().signal, ask: async () => 'x' })).rejects.toBeInstanceOf(BtwError)
    await expect(askBtw({ context: [], earlier: [], question: 'q', signal: ctl().signal, ask: async () => '<think>only</think>' }))
      .rejects.toThrow('The model gave no answer.')
    const c = ctl()
    const seen: string[] = []
    await expect(askBtw({
      context: [], earlier: [], question: 'q', signal: c.signal, onText: (t) => seen.push(t),
      ask: async (_m, onText) => { onText('one'); c.abort(); onText('one two'); return 'one two' },
    })).rejects.toThrow('Stopped.')
    expect(seen).toEqual(['one'])
  })

  it('keeps at most BTW_KEEP side questions', () => {
    const log = new BtwLog()
    for (let i = 0; i < BTW_KEEP + 3; i++) log.add({ question: `q${i}`, answer: 'a' })
    expect(log.all).toHaveLength(BTW_KEEP)
    expect(log.all[0].question).toBe('q3')
  })
})

describe('ChatSession.sideContext', () => {
  it('is the history between turns, plus the running message and its steps during one', async () => {
    const rt = fakeRuntimes({ steps: [['token', 'one']] }, {
      steps: [['tool_call', { toolCall: { tool: 'read_file', arguments: { path: 'a' } } }],
        ['tool_result', { toolCall: { tool: 'read_file', arguments: { path: 'a' } }, result: { success: true, output: 'A' } }], ['hang']],
    })
    const s = new ChatSession({ cwd: tmpdir(), persist: false, compactor: null, createRuntime: rt.create })
    await s.prompt('first')
    const before = s.sideContext()
    expect(before.map((m) => m.content)).toEqual(['first', 'one'])
    void s.prompt('second')
    await new Promise((r) => setTimeout(r, 30))
    const during = s.sideContext()
    expect(during.slice(0, 3).map((m) => m.content)).toEqual(['first', 'one', 'second'])
    expect(during.at(-1)!.content).toContain('result:\nA')
    // Asking changes nothing in the chat.
    expect(s.history).toHaveLength(2)
    s.cancel()
  })
})

// ── fork ─────────────────────────────────────────────────────────────────────

function stored(over: Partial<StoredChat> = {}): StoredChat {
  return {
    version: 1, id: 'c_aaaaaaaaaaaa', title: 'Fix the loader', cwd: '/p', mode: 'build', kind: 'code', createdAt: 1, updatedAt: 2,
    history: [
      { role: 'user', content: 'one' }, { role: 'assistant', content: 'A1' },
      { role: 'user', content: 'two' }, { role: 'assistant', content: 'A2' },
    ],
    transcript: [
      { kind: 'user', text: 'one' }, { kind: 'text', delta: 'A1' }, { kind: 'done', stopReason: 'end_turn', response: 'A1' },
      { kind: 'user', text: 'two' }, { kind: 'text', delta: 'A2' }, { kind: 'done', stopReason: 'end_turn', response: 'A2' },
    ],
    turns: [{ t: 0, h: 0, f: 3 }, { t: 3, h: 2, f: 5 }],
    historyBase: 0,
    ...over,
  }
}

describe('forkChat', () => {
  it('copies the whole chat under a new id and title, without file checkpoints', () => {
    const src = stored({ thinking: 'off' })
    const f = forkChat(src, { now: 9 })
    expect(f.id).not.toBe(src.id)
    expect(f.id).toMatch(/^c_[a-z0-9]{12}$/)
    expect(f.title).toBe('Fix the loader (fork)')
    expect(f.transcript).toEqual(src.transcript)
    expect(f.history).toEqual(src.history)
    expect(f.turns).toEqual([{ t: 0, h: 0, f: null }, { t: 3, h: 2, f: null }])
    expect(f).toMatchObject({ cwd: '/p', mode: 'build', kind: 'code', createdAt: 9, updatedAt: 9, thinking: 'off' })
    // The original is untouched.
    expect(src.turns![0].f).toBe(3)
    f.transcript[0] = { kind: 'user', text: 'changed' }
    expect(src.transcript[0]).toEqual({ kind: 'user', text: 'one' })
  })

  it('copies up to one of your messages and its answer', () => {
    const f = forkChat(stored(), { turn: 0 })
    expect(f.transcript.map((e) => e.kind)).toEqual(['user', 'text', 'done'])
    expect(f.history).toEqual([{ role: 'user', content: 'one' }, { role: 'assistant', content: 'A1' }])
    expect(f.turns).toEqual([{ t: 0, h: 0, f: null }])
  })

  it('rebuilds the history when it was compacted since', () => {
    const f = forkChat(stored({ turns: [{ t: 0, h: -1, f: null }, { t: 3, h: -1, f: null }], history: [{ role: 'assistant', content: 'Summary' }] }), { turn: 0 })
    expect(f.history).toEqual([{ role: 'user', content: 'one' }, { role: 'assistant', content: 'A1' }])
    expect(f.historyBase).toBe(0)
  })

  it('counts only your own messages, not other agents\'', () => {
    const src = stored()
    src.transcript.splice(3, 0, { kind: 'user', text: 'from bot', from: 'bot' }, { kind: 'text', delta: 'ok' })
    src.turns = [{ t: 0, h: 0, f: null }, { t: 3, h: 2, f: null }, { t: 5, h: 4, f: null }]
    src.history.splice(2, 0, { role: 'user', content: 'bot says' }, { role: 'assistant', content: 'ok' })
    const f = forkChat(src, { turn: 0 })
    expect(f.transcript.map((e) => (e.kind === 'user' ? e.text : e.kind))).toEqual(['one', 'text', 'done', 'from bot', 'text'])
    expect(f.history).toHaveLength(4)
  })

  it('refuses what cannot be forked', () => {
    expect(() => forkChat(stored({ transcript: [], turns: [] }))).toThrow(ForkError)
    expect(() => forkChat(stored(), { turn: 2 })).toThrow('There is no message 3 of yours')
    expect(() => forkChat(stored(), { turn: -1 })).toThrow(ForkError)
    expect(forkChat(stored(), { busy: true, turn: 0 }).transcript).toHaveLength(3)
  })

  it('copies only what is finished while a turn runs or waits for a permission, and leaves the original alone', () => {
    const src = stored()
    // The second turn is still running: its message, a step and a permission, no 'done' yet.
    src.transcript.splice(5, 1)
    src.transcript.splice(4, 1, { kind: 'tool_call', id: 't1', tool: 'write_file', args: {} }, { kind: 'permission', id: 't1', tool: 'write_file', args: {}, reason: 'write', dangerous: false })
    src.history.splice(2)
    const before = JSON.stringify(src)
    const f = forkChat(src, { busy: true })
    expect(f.transcript.map((e) => e.kind)).toEqual(['user', 'text', 'done'])
    expect(f.history).toEqual([{ role: 'user', content: 'one' }, { role: 'assistant', content: 'A1' }])
    expect(JSON.stringify(src)).toBe(before)
    expect(() => forkChat(src, { busy: true, turn: 1 })).toThrow(/still being answered/)
    // A turn that has not shown its message yet: everything there is finished.
    expect(forkChat(stored(), { busy: true }).transcript).toHaveLength(6)
    // Nothing finished at all.
    expect(() => forkChat(stored({ transcript: [{ kind: 'user', text: 'one' }], turns: [{ t: 0, h: 0, f: null }], history: [] }), { busy: true }))
      .toThrow(/Nothing is finished/)
  })

  it('brings a goal along paused', () => {
    const goal = { text: 'ship it', status: 'active' as const, budget: { steps: 5 }, used: { steps: 1, ms: 0, tokens: 0 }, createdAt: 1, updatedAt: 1 }
    const f = forkChat(stored({ goal } as any))
    expect(f.goal).toMatchObject({ text: 'ship it', status: 'paused', used: { steps: 1 } })
    expect(goal.status).toBe('active')
    expect(forkChat(stored({ goal: { ...goal, status: 'met' } } as any)).goal?.status).toBe('met')
  })

  it('a chat stays without a folder; a fork of a fork keeps one suffix', () => {
    expect(forkChat(stored({ kind: 'chat', cwd: '' }), { cwd: '/elsewhere' }).cwd).toBe('')
    expect(forkTitle('X (fork)')).toBe('X (fork)')
    expect(forkTitle('')).toBe('Chat (fork)')
  })
})

describe('forkCommand', () => {
  it('reads /fork and /branch with a message number and worktree', () => {
    expect(forkCommand('/fork')).toEqual({ worktree: false })
    expect(forkCommand('/branch 3')).toEqual({ message: 3, worktree: false })
    expect(forkCommand('/fork 2 worktree')).toEqual({ message: 2, worktree: true })
    expect(forkCommand('/fork 0')).toHaveProperty('error')
    expect(forkCommand('/fork ../x')).toHaveProperty('error')
    expect(forkCommand('/forked')).toBeNull()
  })
})

// ── a fork's own worktree ────────────────────────────────────────────────────

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-fork-repo-'))
  git(dir, 'init', '-q', '-b', 'main')
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(dir, 'config', k, v)
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  writeFileSync(join(dir, 'gone.txt'), 'x\n')
  writeFileSync(join(dir, '.gitignore'), 'build/\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}

describe('forkWorktree', () => {
  it('starts a new branch where the original is, with its uncommitted changes, and leaves the original alone', async () => {
    const r = repo()
    const orig = await createWorktree(r, 'feature')
    const o = orig.info.path
    writeFileSync(join(o, 'b.txt'), 'committed\n')
    git(o, 'add', '-A')
    git(o, 'commit', '-q', '-m', 'on branch')
    writeFileSync(join(o, 'a.txt'), 'changed\n')
    writeFileSync(join(o, 'new.txt'), 'new\n')
    execFileSync(process.execPath, ['-e', `require('fs').rmSync(${JSON.stringify(join(o, 'gone.txt'))})`])
    execFileSync(process.execPath, ['-e', `require('fs').mkdirSync(${JSON.stringify(join(o, 'build'))});require('fs').writeFileSync(${JSON.stringify(join(o, 'build', 'out.js'))},'x')`])
    const statusBefore = git(o, 'status', '--porcelain')

    const made = await forkWorktree(orig.info, o, 'Feature (fork)')
    const f = made.info.path
    expect(made.info.branch).toBe('localcode/feature-fork')
    expect(made.info.base).toBe('main')
    expect(findWorktree(f)?.id).toBe(made.info.id)
    expect(readFileSync(join(f, 'b.txt'), 'utf8')).toBe('committed\n')
    expect(readFileSync(join(f, 'a.txt'), 'utf8')).toBe('changed\n')
    expect(readFileSync(join(f, 'new.txt'), 'utf8')).toBe('new\n')
    expect(existsSync(join(f, 'gone.txt'))).toBe(false)
    // Ignored files stay behind; the changes are uncommitted, as in the original.
    expect(existsSync(join(f, 'build'))).toBe(false)
    expect(git(f, 'status', '--porcelain').split('\n').sort()).toEqual(statusBefore.split('\n').filter((l) => !l.includes('build')).sort())
    expect(git(o, 'status', '--porcelain')).toBe(statusBefore)

    await discardWorktree(made.info)
    await discardWorktree(orig.info)
  })
})
