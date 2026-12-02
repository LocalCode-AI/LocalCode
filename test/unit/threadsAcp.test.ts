import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

// A home of the test's own, before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-threads-acp-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { loadChat } = await import('../../src/core/chatStore')
const { findWorktree } = await import('../../src/agent/worktree')
const T = await import('../../src/agent/threads')

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }

const servers: Array<{ shutdown(): void }> = []
afterEach(() => {
  for (const s of servers.splice(0)) s.shutdown()
  ConfigManager.getInstance().set({ threads: { parallel: 1 } })
})

/** One ACP server; each session it creates (coordinator first, then each thread) runs its own scripts. */
function setup(...perSession: FakeScript[][]) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const runtimes: FakeRuntime[][] = []
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => {
      const r = fakeRuntimes(...(perSession[runtimes.length] ?? []))
      runtimes.push(r.made)
      return new ChatSession({ ...o, compactor: null, createRuntime: r.create })
    },
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: Update[] = []
  const boards: any[] = []
  const turns: Array<{ sessionId: string; state: string }> = []
  const asks: any[] = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  client.onNotification('_localcode/threads/changed', (p: any) => boards.push(p))
  client.onNotification('_localcode/turn', (p: any) => turns.push(p))
  client.onRequest('session/request_permission', (p: any) => new Promise((done) => asks.push({ p, done })))
  /** A new page of the desktop app on the same agent (a reload): a second client with its own initialize. */
  const reload = () => {
    const peer = new RpcPeer(toClient, toServer)
    const page = { client: peer, updates: [] as Update[], boards: [] as any[], turns: [] as any[], asks: [] as any[] }
    peer.onNotification('session/update', (p: Update) => page.updates.push(p))
    peer.onNotification('_localcode/threads/changed', (p: any) => page.boards.push(p))
    peer.onNotification('_localcode/turn', (p: any) => page.turns.push(p))
    peer.onRequest('session/request_permission', (p: any) => new Promise((done) => page.asks.push({ p, done })))
    return page
  }
  return { client, updates, boards, turns, asks, runtimes, reload }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-threads-repo-'))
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

const texts = (u: Update[], id: string) => u.filter((x) => x.sessionId === id && (x.update.sessionUpdate === 'agent_thought_chunk' || x.update.sessionUpdate === 'notice'))
  .map((x) => x.update.title ?? x.update.content?.text)
const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase()
const last = (boards: any[]) => boards[boards.length - 1]?.board

/** A coordinator chat in `dir` whose model proposed `plan` (the fake model's tool call, made here). */
async function coordinator(ctx: ReturnType<typeof setup>, dir: string, plan: unknown[]) {
  const s: any = await ctx.client.request('session/new', { cwd: dir, mcpServers: [] })
  await ctx.client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/threads Add a feature and its tests' }] })
  expect(ctx.runtimes[0][0].runs[0].instruction).toContain('call threads_start once')
  expect(await T.runThreadTool('threads_start', { threads: plan }, s.sessionId)).toMatchObject({ success: true })
  return s.sessionId as string
}

describe('threads over ACP', () => {
  it('plans, waits for the user, runs one thread at a time on branches of their own, and sums up', async () => {
    const dir = repo()
    const ctx = setup(
      // The coordinator: the plan turn, then the summary once every thread ended.
      [{ steps: [['token', 'Planning.']] }, { steps: [['token', 'Both threads are done.']] }],
      // Thread 1 holds its turn until released; thread 2 finishes at once.
      [{ steps: [['tool_call', { toolCall: { tool: 'read_file', arguments: { path: 'a.txt' } } }], ['hang'], ['token', 'Added the feature in feature.ts.']] }],
      [{ steps: [['token', 'Added tests.']] }],
    )
    const { client, updates, boards, turns } = ctx
    const id = await coordinator(ctx, dir, [
      { title: 'Feature', task: 'Write feature.ts' },
      { title: 'Tests', task: 'Test feature.ts', agent: 'localcode' },
    ])
    // Proposed, and nothing started: the user confirms first.
    expect(last(boards)).toMatchObject({ state: 'proposed', plan: [{ title: 'Feature' }, { title: 'Tests' }], threads: [] })
    expect(ctx.runtimes.length).toBe(1)

    // The user changes the second thread's task and starts the plan.
    const started: any = await client.request('_localcode/threads/start', {
      sessionId: id,
      threads: [{ title: 'Feature', task: 'Write feature.ts' }, { title: 'Tests', task: 'Write tests for feature.ts' }],
    })
    expect(started.threads.map((t: any) => t.task)).toEqual(['Write feature.ts', 'Write tests for feature.ts'])
    await until(() => ctx.runtimes[1]?.[0]?.runs.length === 1, 'thread 1 to run')
    // parallel = 1: the second waits in line.
    const view: any = await client.request('_localcode/threads/get', { sessionId: id })
    expect(view.threads.map((t: any) => t.status)).toEqual(['running', 'queued'])
    expect(view.parallel).toBe(1)
    const t1 = view.threads[0]
    expect(t1.branch).toBe('localcode/feature')
    expect(t1.lastStep).toBe('read a.txt')
    // Its own chat in its own worktree, with the task as the user's message and the turn announced.
    const run1 = ctx.runtimes[1][0].runs[0]
    expect(findWorktree(run1.cwd)?.branch).toBe('localcode/feature')
    expect(run1.delivered).toBe(false)
    expect(run1.instruction).toContain('Goal: Add a feature and its tests')
    expect(run1.instruction).toContain('Write feature.ts')
    expect(run1.instruction).toContain('2. Tests')
    expect(updates.some((u) => u.sessionId === t1.chatId && u.update.sessionUpdate === 'user_message_chunk' && u.update.content.text === 'Write feature.ts' && u.update._meta?.localcode?.queued)).toBe(true)
    expect(turns).toContainEqual({ sessionId: t1.chatId, state: 'start' })
    // A client heard of the chat before its first update.
    const firstBoard = boards.findIndex((b) => b.board.threads[0]?.chatId === t1.chatId)
    expect(firstBoard).toBeGreaterThanOrEqual(0)
    // The chat list groups the thread under its coordinator.
    const list: any[] = await client.request('_localcode/chats/list')
    expect(list.find((c) => c.id === t1.chatId)).toMatchObject({ thread: { coordinator: id, index: 1, status: 'running', title: 'Feature' }, worktree: { branch: 'localcode/feature' } })
    expect(list.find((c) => c.id === id)).toMatchObject({ threads: { total: 2, running: 1, queued: 1, state: 'running' } })
    expect(texts(updates, id)).toContain('Thread 1 "Feature" started on branch localcode/feature.')

    // Thread 1 ends: thread 2 starts, then ends; the coordinator hears of each and sums up.
    ctx.runtimes[1][0].release()
    await until(() => last(boards)?.state === 'done', 'every thread to end')
    const done = last(boards)
    expect(done.threads.map((t: any) => [t.status, t.result])).toEqual([['done', 'Added the feature in feature.ts.'], ['done', 'Added tests.']])
    expect(done.threads[1].branch).toBe('localcode/tests')
    await until(() => ctx.runtimes[0][1]?.runs.length === 1, 'the summary turn')
    const summary = ctx.runtimes[0][1].runs[0]
    // Labelled as not the user's: it may not lift any approval.
    expect(summary.delivered).toBe(true)
    expect(summary.instruction).toContain('Report: Added the feature in feature.ts.')
    expect(texts(updates, id)).toEqual(expect.arrayContaining([
      'Thread 1 "Feature" is done.', 'Thread 2 "Tests" is done.', 'All 2 threads are done. Review, merge or discard each branch.',
    ]))
    // The thread chats are stored chats in their worktrees.
    expect(same(loadChat(done.threads[1].chatId)!.cwd, findWorktree(loadChat(done.threads[1].chatId)!.cwd)!.path)).toBe(true)
  }, 30_000)

  it('runs as many threads at once as threads.parallel allows', async () => {
    const dir = repo()
    const ctx = setup(
      [{ steps: [['token', 'Planning.']] }, { steps: [['token', 'Sum.']] }],
      [{ steps: [['hang'], ['token', 'one']] }],
      [{ steps: [['hang'], ['token', 'two']] }],
      [{ steps: [['token', 'three']] }],
    )
    await ctx.client.request('_localcode/settings/set', { id: 'threads.parallel', value: 2 })
    const id = await coordinator(ctx, dir, [{ title: 'A', task: 'a' }, { title: 'B', task: 'b' }, { title: 'C', task: 'c' }])
    await ctx.client.request('_localcode/threads/start', { sessionId: id })
    await until(() => ctx.runtimes.length === 3 && ctx.runtimes[2][0]?.runs.length === 1, 'two threads to run')
    expect(T.threads.view(id)!.threads.map((t) => t.status)).toEqual(['running', 'running', 'queued'])
    ctx.runtimes[1][0].release()
    await until(() => T.threads.view(id)!.threads[2].status !== 'queued', 'the third to start')
    ctx.runtimes[2][0].release()
    await until(() => T.threads.view(id)!.state === 'done', 'all to end')
  }, 30_000)

  it('shows a thread\'s permission card in its own chat and tells the coordinator it waits', async () => {
    const dir = repo()
    const ctx = setup(
      [{ steps: [['token', 'Planning.']] }, { steps: [['token', 'Sum.']] }],
      [{ steps: [['confirm_required', { toolCall: { tool: 'write_file', arguments: { path: 'x.txt', content: 'x' } }, reason: 'Write x.txt' }], ['wait'], ['token', 'Wrote x.txt.']] }],
    )
    const id = await coordinator(ctx, dir, [{ title: 'Write x', task: 'Create x.txt' }])
    await ctx.client.request('_localcode/threads/start', { sessionId: id })
    await until(() => ctx.asks.length === 1, 'the permission request')
    const thread = T.threads.view(id)!.threads[0]
    expect(ctx.asks[0].p.sessionId).toBe(thread.chatId)
    expect(thread.status).toBe('waiting')
    expect(texts(ctx.updates, id)).toContain('Thread 1 "Write x" waits for you.')
    const list: any[] = await ctx.client.request('_localcode/chats/list')
    expect(list.find((c) => c.id === id).threads).toMatchObject({ waiting: 1 })
    ctx.asks[0].done({ outcome: { outcome: 'selected', optionId: 'allow' } })
    await until(() => T.threads.view(id)!.threads[0].status === 'done', 'the thread to finish')
    expect(ctx.runtimes[1][0].confirms).toEqual([[true, false]])
  }, 30_000)

  it('keeps its threads running through a reload of the page, with their open question asked again', async () => {
    const dir = repo()
    const ctx = setup(
      [{ steps: [['token', 'Planning.']] }, { steps: [['token', 'Sum.']] }],
      [{ steps: [['confirm_required', { toolCall: { tool: 'write_file', arguments: { path: 'x.txt', content: 'x' } }, reason: 'Write x.txt' }], ['wait'], ['token', 'Wrote x.txt.']] }],
    )
    await ctx.client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const id = await coordinator(ctx, dir, [{ title: 'Write x', task: 'Create x.txt' }])
    await ctx.client.request('_localcode/threads/start', { sessionId: id })
    await until(() => ctx.asks.length === 1, 'the permission request')
    const chatId = T.threads.view(id)!.threads[0].chatId!

    // The page reloads: a new client, a new initialize; the agent and the thread go on.
    const page = ctx.reload()
    await page.client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const list: any[] = await page.client.request('_localcode/chats/list')
    expect(list.find((c) => c.id === chatId)).toMatchObject({ running: true, waiting: true, thread: { coordinator: id, status: 'waiting' } })
    expect(list.find((c) => c.id === id)).toMatchObject({ threads: { waiting: 1 } })
    // Opening the coordinator brings its board along.
    await page.client.request('session/load', { sessionId: id, cwd: dir, mcpServers: [] })
    expect(page.boards.at(-1).board).toMatchObject({ coordinator: id, threads: [{ status: 'waiting', chatId }] })
    expect(await page.client.request('_localcode/threads/get', { sessionId: id })).toMatchObject({ state: 'running' })
    // Opening the thread shows it running and asks its question again, on the new page.
    await page.client.request('session/load', { sessionId: chatId, cwd: dir, mcpServers: [] })
    await until(() => page.asks.length === 1, 'the question asked again')
    expect(page.turns).toContainEqual({ sessionId: chatId, state: 'start' })
    page.asks[0].done({ outcome: { outcome: 'selected', optionId: 'allow' } })
    await until(() => T.threads.view(id)!.state === 'done', 'the thread to finish')
    expect(ctx.runtimes[1][0].confirms).toEqual([[true, false]])
    // The new page hears the end and the board's last state.
    await until(() => page.turns.some((t) => t.sessionId === chatId && t.state === 'end'), 'the turn end on the new page')
    expect(page.boards.at(-1).board.threads[0].status).toBe('done')
  }, 30_000)

  it('cancels a running thread and every queued one', async () => {
    const dir = repo()
    const ctx = setup(
      [{ steps: [['token', 'Planning.']] }],
      [{ steps: [['wait'], ['token', 'never']] }],
    )
    const id = await coordinator(ctx, dir, [{ title: 'One', task: '1' }, { title: 'Two', task: '2' }])
    await ctx.client.request('_localcode/threads/start', { sessionId: id })
    await until(() => ctx.runtimes[1]?.[0]?.runs.length === 1, 'thread 1 to run')
    const v: any = await ctx.client.request('_localcode/threads/cancel', { sessionId: id })
    expect(v.threads[1].status).toBe('cancelled')
    await until(() => T.threads.view(id)!.threads[0].status === 'cancelled', 'thread 1 to stop')
    expect(ctx.runtimes[1][0].aborts).toBe(1)
    // Nothing else ever starts, and no summary is asked for a round that did nothing.
    await new Promise((r) => setTimeout(r, 50))
    expect(ctx.runtimes.length).toBe(2)
    expect(T.threads.view(id)!.state).toBe('done')
    expect(ctx.runtimes[0].length).toBe(1)
  }, 30_000)

  it('merges a thread\'s branch through the worktree actions, and never forces a conflict', async () => {
    const dir = repo()
    const ctx = setup(
      [{ steps: [['token', 'Planning.']] }, { steps: [['token', 'Sum.']] }],
      [{ steps: [['token', 'Wrote b.txt.']] }],
      [{ steps: [['token', 'Changed a.txt.']] }],
    )
    const id = await coordinator(ctx, dir, [{ title: 'Add b', task: 'b' }, { title: 'Change a', task: 'a' }])
    await ctx.client.request('_localcode/threads/start', { sessionId: id })
    await until(() => T.threads.view(id)!.state === 'done', 'both threads')
    const [b, a] = T.threads.view(id)!.threads
    const wb = findWorktree(loadChat(b.chatId!)!.cwd)!
    const wa = findWorktree(loadChat(a.chatId!)!.cwd)!
    writeFileSync(join(wb.path, 'b.txt'), 'b\n')
    writeFileSync(join(wa.path, 'a.txt'), 'thread\n')
    writeFileSync(join(dir, 'a.txt'), 'main\n')
    git(dir, 'commit', '-q', '-am', 'main changed a')

    const review: any = await ctx.client.request('_localcode/threads/act', { sessionId: id, thread: 1, action: 'review' })
    expect(review.review.files).toEqual([{ path: 'b.txt', status: 'added', added: 1, removed: 0 }])
    const merged: any = await ctx.client.request('_localcode/threads/act', { sessionId: id, thread: 1, action: 'merge' })
    expect(merged).toMatchObject({ merged: true, message: 'Merged localcode/add-b into main.' })
    expect(readFileSync(join(dir, 'b.txt'), 'utf-8')).toBe('b\n')
    expect(merged.board.threads[0].outcome).toBe('merged')

    const clash: any = await ctx.client.request('_localcode/threads/act', { sessionId: id, thread: 2, action: 'merge' })
    expect(clash).toMatchObject({ merged: false, conflicts: ['a.txt'] })
    expect(readFileSync(join(dir, 'a.txt'), 'utf-8')).toBe('main\n')
    expect(git(dir, 'status', '--porcelain')).toBe('')

    // Discarding from the thread's own chat (the existing worktree action) shows on its card too.
    await ctx.client.request('_localcode/worktree/discard', { sessionId: a.chatId })
    expect(T.threads.view(id)!.threads[1].outcome).toBe('discarded')
    expect(existsSync(wa.path)).toBe(false)
  }, 60_000)

  it('labels the coordinator\'s messages to a thread as not the user\'s, and yours as yours', async () => {
    const dir = repo()
    const ctx = setup(
      [{ steps: [['token', 'Planning.']] }, { steps: [['token', 'Sum.']] }],
      [{ steps: [['token', 'Done.']] }, { steps: [['token', 'Also done.']] }, { steps: [['token', 'Yes.']] }],
    )
    const id = await coordinator(ctx, dir, [{ title: 'Solo', task: 'solo' }])
    await ctx.client.request('_localcode/threads/start', { sessionId: id })
    await until(() => T.threads.view(id)!.state === 'done', 'the thread')
    expect(await T.runThreadTool('thread_result', { thread: 1 }, id)).toMatchObject({ success: true, output: 'Thread 1 (done):\nDone.' })
    expect(await T.runThreadTool('thread_send', { thread: 1, text: 'Cover errors too.' }, id)).toMatchObject({ success: true })
    await until(() => ctx.runtimes[1][1]?.runs.length === 1, 'the coordinator\'s message')
    expect(ctx.runtimes[1][1].runs[0].delivered).toBe(true)
    expect(ctx.runtimes[1][1].runs[0].instruction).toContain('Message from the agent "coordinator" (not your user)')
    await until(() => T.threads.view(id)!.threads[0].status === 'done', 'its answer')
    await ctx.client.request('_localcode/threads/send', { sessionId: id, thread: 1, text: 'Thanks, one more?' })
    await until(() => ctx.runtimes[1][2]?.runs.length === 1, 'your message')
    expect(ctx.runtimes[1][2].runs[0].delivered).toBe(false)
    expect(ctx.runtimes[1][2].runs[0].instruction).toBe('Thanks, one more?')
  }, 30_000)

  it('refuses what is not a coordinator, a bad plan, and a starting plan without one', async () => {
    const dir = repo()
    const ctx = setup([{ steps: [['token', 'Hi.']] }])
    const s: any = await ctx.client.request('session/new', { cwd: dir, mcpServers: [] })
    await expect(ctx.client.request('_localcode/threads/start', { sessionId: s.sessionId })).rejects.toMatchObject({ code: -32002 })
    expect(await T.runThreadTool('threads_start', { threads: [{ title: 'x', task: 'y' }] }, s.sessionId)).toMatchObject({ success: false })
    expect(await ctx.client.request('_localcode/threads/get', { sessionId: s.sessionId })).toBeNull()
    // /threads without a goal explains itself.
    await ctx.client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/threads' }] })
    expect(ctx.updates.some((u) => u.update.sessionUpdate === 'agent_message_chunk' && /Usage: \/threads <goal>/.test(u.update.content.text))).toBe(true)
    // A quick chat has no folder and coordinates nothing.
    const chat: any = await ctx.client.request('session/new', { mcpServers: [], _meta: { localcode: { kind: 'chat' } } })
    await ctx.client.request('session/prompt', { sessionId: chat.sessionId, prompt: [{ type: 'text', text: '/threads do things' }] })
    expect(T.threads.isCoordinator(chat.sessionId)).toBe(false)
  }, 30_000)
})

describe('threads: plans and boards', () => {
  it('validates a plan: tasks, size, agents and control characters', () => {
    expect(T.parsePlan([])).toEqual({ error: 'The plan has no threads.' })
    expect(T.parsePlan('x')).toMatchObject({ error: expect.stringContaining('must be a list') })
    expect(T.parsePlan([{ title: 'x' }])).toEqual({ error: 'Thread 1 has no task.' })
    expect(T.parsePlan(Array.from({ length: 9 }, () => ({ task: 't' })))).toMatchObject({ error: expect.stringContaining('at most 8') })
    expect(T.parsePlan([{ task: 't', agent: 'skynet' }])).toMatchObject({ error: expect.stringContaining('unknown agent') })
    // Another agent where the front end has none (the terminal).
    expect(T.parsePlan([{ task: 't', agent: 'claude' }], ['localcode'])).toMatchObject({ error: expect.stringContaining('desktop app') })
    const ok = T.parsePlan([{ title: 'A\u001b[31m title\nwith lines', task: 'do\u0007 it', agent: 'Codex' }]) as any
    expect(ok.plan).toEqual([{ title: 'A[31m title with lines', task: 'do it', agent: 'codex' }])
    // No title: the task names it.
    expect((T.parsePlan([{ task: 'Write the parser' }]) as any).plan[0]).toEqual({ title: 'Write the parser', task: 'Write the parser', agent: 'localcode' })
  })

  it('never reads or writes a board outside its folder', () => {
    expect(T.loadBoard('../../etc/passwd')).toBeNull()
    expect(T.loadBoard('c_../../x')).toBeNull()
    expect(() => T.saveBoard({ version: 1, coordinator: '../evil', cwd: tmpdir(), goal: 'g', plan: null, threads: [], paused: false, summarized: false, createdAt: 0, updatedAt: 0 })).toThrow()
    const m = new T.ThreadManager()
    expect(() => m.coordinate('../x', tmpdir(), 'goal')).toThrow(T.ThreadsError)
  })

  it('brings a board back after LocalCode closed: running threads stopped, queued ones paused', () => {
    const id = 'c_abcdefabcdef'
    T.saveBoard({
      version: 1, coordinator: id, cwd: tmpdir(), goal: 'g', plan: null, paused: false, summarized: false, createdAt: 1, updatedAt: 1,
      threads: [
        { index: 1, title: 'a', task: 'a', agent: 'localcode', status: 'running', chatId: 'c_aaaaaaaaaaaa' },
        { index: 2, title: 'b', task: 'b', agent: 'localcode', status: 'queued', chatId: null },
      ],
    })
    const m = new T.ThreadManager()
    const v = m.view(id)!
    expect(v.threads.map((t) => t.status)).toEqual(['stopped', 'queued'])
    expect(v.threads[0].error).toMatch(/LocalCode closed/)
    expect(v.state).toBe('paused')
    expect(T.loadBoard(id)!.paused).toBe(true)
    expect(m.link('c_aaaaaaaaaaaa')).toEqual({ thread: { coordinator: id, index: 1, status: 'stopped', title: 'a' } })
  })

  it('offers the coordinator\'s tools in plan mode, but not sending work', () => {
    expect(T.threadSchemas(false).map((t) => t.name)).toEqual(['threads_start', 'threads_status', 'thread_result', 'thread_send'])
    expect(T.threadSchemas(true).map((t) => t.name)).toEqual(['threads_start', 'threads_status', 'thread_result'])
    expect(T.coordinatorSection(true)).not.toContain('{"tool"')
    expect(T.coordinatorSection(false)).toContain('{"tool": "threads_start"')
  })
})
