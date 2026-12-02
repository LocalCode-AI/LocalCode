// /threads in the terminal: the command's words and the terminal's thread host
// (threads as chats in this process, their cards on the terminal's own).

import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-threads-tui-'))
const { ChatSession } = await import('../../src/core/ChatSession')
const { newChatId } = await import('../../src/core/chatStore')
const T = await import('../../src/agent/threads')
const { threadsCommand, tuiThreadHost, boardLines } = await import('../../src/hooks/threadsCommand')
const { threadsRows, threadsSummary } = await import('../../src/components/ThreadsLine')

const managers: Array<InstanceType<typeof T.ThreadManager>> = []
afterEach(() => { for (const m of managers.splice(0)) m.shutdown() })

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-threads-tui-repo-'))
  git(dir, 'init', '-q', '-b', 'main')
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(dir, 'config', k, v)
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** A manager with the terminal's host; each thread chat runs its own scripts. */
function terminal(...perThread: FakeScript[][]) {
  const m = new T.ThreadManager()
  managers.push(m)
  const coordinator = newChatId()
  const notes: string[] = []
  const summaries: string[] = []
  const asks: Array<{ req: any; answer: (ok: boolean) => void }> = []
  const runtimes: FakeRuntime[][] = []
  const host = tuiThreadHost({
    coordinator: () => coordinator,
    note: (t) => notes.push(t),
    changed: () => {},
    summarize: (t) => summaries.push(t),
    ask: (req) => new Promise((answer) => asks.push({ req, answer })),
    createSession: (o) => {
      const r = fakeRuntimes(...(perThread[runtimes.length] ?? []))
      runtimes.push(r.made)
      return new ChatSession({ ...o, compactor: null, createRuntime: r.create })
    },
  }, m)
  m.attach(host)
  const prompts: Array<[string, string]> = []
  const ctx = {
    coordinator, cwd: '', manager: m,
    prompt: (text: string, display: string) => { prompts.push([text, display]) },
    confirm: async () => true,
  }
  return { m, coordinator, notes, summaries, asks, runtimes, prompts, ctx, host }
}

describe('/threads in the terminal', () => {
  it('plans from a goal, starts the plan, and asks a thread\'s permission on the terminal\'s card', async () => {
    const dir = repo()
    const t = terminal([{ steps: [['confirm_required', { toolCall: { tool: 'write_file', arguments: { path: 'b.txt', content: 'b' } }, reason: 'Write b.txt' }], ['wait'], ['token', 'Wrote b.txt.']] }])
    t.ctx.cwd = dir
    expect(await threadsCommand('', t.ctx)).toMatchObject({ kind: 'info', lines: expect.arrayContaining(['No threads yet.']) })
    expect(await threadsCommand(' Add b.txt', t.ctx)).toEqual({ kind: 'planning' })
    expect(t.prompts[0][1]).toBe('/threads Add b.txt')
    expect(t.prompts[0][0]).toContain('call threads_start once')
    // The model's tool call (text mode or native, the same tool).
    await T.runThreadTool('threads_start', { threads: [{ title: 'Add b', task: 'Create b.txt' }] }, t.coordinator, t.m)
    const shown = await threadsCommand('', t.ctx)
    expect(shown).toMatchObject({ kind: 'info', lines: expect.arrayContaining(['Proposed plan, 1 thread:', '  1. Add b', '/threads start to start it, /threads drop to drop it.']) })

    expect(await threadsCommand('start', t.ctx)).toMatchObject({ kind: 'done', text: expect.stringMatching(/^Started 1 thread, 1 at once/) })
    await until(() => t.asks.length === 1, 'the card')
    expect(t.asks[0].req).toMatchObject({ agent: 'thread 1 (Add b)', title: 'write b.txt', reason: 'Write b.txt' })
    expect(t.notes).toContain('Thread 1 "Add b" waits for you.')
    t.asks[0].answer(true)
    await until(() => t.m.view(t.coordinator)!.state === 'done', 'the thread')
    expect(t.runtimes[0][0].confirms).toEqual([[true, false]])
    // The model sums up, labelled as not the user's.
    expect(t.summaries[0]).toContain('Report: Wrote b.txt.')
    const detail = await threadsCommand('1', t.ctx)
    expect(detail).toMatchObject({ kind: 'info', title: 'thread 1', lines: expect.arrayContaining(['**1. Add b**  done', 'Agent: LocalCode, branch localcode/add-b', 'Report:', '  Wrote b.txt.']) })
    expect((detail as any).lines).toContain('> Create b.txt')
  }, 30_000)

  it('stops, drops and refuses what does not fit', async () => {
    const dir = repo()
    const t = terminal([{ steps: [['wait'], ['token', 'x']] }])
    t.ctx.cwd = dir
    expect(await threadsCommand('start', t.ctx)).toMatchObject({ kind: 'error', text: expect.stringContaining('/threads <goal>') })
    await threadsCommand('Two things', t.ctx)
    // The terminal has no chats with other agents: such a plan is refused.
    expect(await T.runThreadTool('threads_start', { threads: [{ task: 'x', agent: 'codex' }] }, t.coordinator, t.m)).toMatchObject({ success: false, error: expect.stringContaining('desktop app') })
    await T.runThreadTool('threads_start', { threads: [{ title: 'One', task: '1' }, { title: 'Two', task: '2' }] }, t.coordinator, t.m)
    expect(await threadsCommand('drop', t.ctx)).toMatchObject({ kind: 'done' })
    expect(t.m.view(t.coordinator)!.plan).toBeNull()
    await T.runThreadTool('threads_start', { threads: [{ title: 'One', task: '1' }, { title: 'Two', task: '2' }] }, t.coordinator, t.m)
    await threadsCommand('start', t.ctx)
    await until(() => t.runtimes[0]?.[0]?.runs.length === 1, 'thread 1')
    expect(await threadsCommand('9', t.ctx)).toEqual({ kind: 'error', text: 'There is no thread 9.' })
    expect(await threadsCommand('stop', t.ctx)).toEqual({ kind: 'done', text: 'Stopping every thread.' })
    await until(() => t.m.view(t.coordinator)!.state === 'done', 'every thread to stop')
    expect(t.m.view(t.coordinator)!.threads.map((x) => x.status)).toEqual(['cancelled', 'cancelled'])
    // A goal that starts like a word of the command is still a goal.
    expect(await threadsCommand('stop the flicker in the sidebar', t.ctx)).toEqual({ kind: 'planning' })
  }, 30_000)

  it('draws the board on the thread', () => {
    const view: any = {
      coordinator: 'c_x', goal: 'Ship it', cwd: '', state: 'running', paused: false, parallel: 1, plan: null, agents: ['localcode'],
      threads: [
        { index: 1, title: 'API', task: 'a', agent: 'localcode', status: 'running', chatId: 'c_1', branch: 'localcode/api', lastStep: 'edit server.ts' },
        { index: 2, title: 'Docs', task: 'd', agent: 'localcode', status: 'waiting', chatId: 'c_2' },
        { index: 3, title: 'Tests', task: 't', agent: 'localcode', status: 'queued', chatId: null },
      ],
    }
    expect(boardLines(view)).toEqual([
      '**Ship it**', '',
      '├─ ● 1  API  running  localcode/api', '│     edit server.ts',
      '├─ ◆ 2  Docs  waits for you',
      '└─ ○ 3  Tests  queued',
      '', '1 at once (setting "threads at once").',
    ])
    expect(threadsRows(view)).toBe(4)
    expect(threadsSummary(view)).toBe('1 running · 1 waits for you · 1 queued')
    expect(threadsRows({ ...view, state: 'done' })).toBe(1)
    expect(threadsRows(null)).toBe(0)
  })
})
