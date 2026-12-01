import { describe, it, expect, afterEach } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeScript } from './fakeRuntime'

// ConfigManager fixes its directory at import time: the home goes first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-todo-'))
const { parseTodos, formatTodos, todoWriteTool, MAX_TODOS, MAX_TODO_CHARS } = await import('../../src/agent/tools/todo')
const { executeTool } = await import('../../src/agent/tools')
const { TOOL_SCHEMAS } = await import('../../src/agent/toolSchemas')
const { AgentRuntime, PLAN_ALLOWED_TOOLS, CHAT_TOOLS } = await import('../../src/agent/AgentRuntime')
const { systemPrompt } = await import('../../src/shared/prompts')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { ChatSession } = await import('../../src/core/ChatSession')
const { loadChat } = await import('../../src/core/chatStore')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { upsertTodoList, isTodoList, todosOf, currentTodo, todoSummary } = await import('../../src/components/TodoList')
const { transcriptItems, estimateHeight } = await import('../../src/components/HistoryItem')

type ChatEvent = import('../../src/core/events').ChatEvent
type AgentMessage = import('../../src/shared/types').AgentMessage

const list = [
  { content: 'Find the config loader', status: 'completed' },
  { content: 'Add the setting', status: 'in_progress' },
  { content: 'Run the tests', status: 'pending' },
]
const todoCall = (todos: unknown) => ({ tool: 'todo_write', arguments: { todos } })

describe('todo_write: checking the list', () => {
  it('takes the whole list', () => {
    expect(parseTodos(list)).toEqual({ ok: true, todos: list })
  })

  it('takes an empty list (clears it)', () => {
    expect(parseTodos([])).toEqual({ ok: true, todos: [] })
  })

  it('takes the array sent as a JSON string, the usual status words of small models and a missing status', () => {
    const r = parseTodos(JSON.stringify([
      { content: 'a', status: 'done' }, { content: 'b', status: 'In Progress' }, { text: 'c' }, { content: 'd', status: 'todo' },
    ]))
    expect(r).toEqual({ ok: true, todos: [
      { content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }, { content: 'd', status: 'pending' },
    ] })
  })

  it('refuses what is no list, with a message the model can act on', () => {
    for (const bad of [undefined, null, 'not json', '{"a":1}', 42, { content: 'x' }]) {
      const r = parseTodos(bad)
      expect(r.ok, String(bad)).toBe(false)
      if (!r.ok) expect(r.error).toMatch(/array/)
    }
  })

  it('refuses an entry without content, an unknown status and items that are no objects', () => {
    expect(parseTodos([{ content: '   ', status: 'pending' }])).toEqual({ ok: false, error: 'To-do 1 has no "content".' })
    expect(parseTodos([{ content: 'a', status: 'pending' }, { content: 'b', status: 'later' }]))
      .toEqual({ ok: false, error: 'To-do 2 has an unknown status "later". Use pending, in_progress or completed.' })
    expect(parseTodos(['just text'])).toMatchObject({ ok: false, error: expect.stringMatching(/To-do 1 is not an object/) })
  })

  it('allows only one step in progress', () => {
    const r = parseTodos([{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'in_progress' }])
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/Only one to-do can be in_progress/) })
  })

  it('caps the number of entries', () => {
    const many = Array.from({ length: MAX_TODOS + 1 }, (_, i) => ({ content: `step ${i}`, status: 'pending' }))
    expect(parseTodos(many)).toMatchObject({ ok: false, error: expect.stringMatching(/At most 50/) })
    expect(parseTodos(many.slice(0, MAX_TODOS)).ok).toBe(true)
  })

  it('keeps each entry one plain line: no terminal escapes, no line breaks, capped length', () => {
    const r = parseTodos([{ content: '\u001b[31mred\u001b[0m\nsecond   line\u0007', status: 'pending' }, { content: 'x'.repeat(500), status: 'pending' }])
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.todos[0].content).toBe('[31mred [0m second line')
    expect(r.todos[0].content).not.toMatch(/[\u0000-\u001f]/)
    expect(r.todos[1].content).toHaveLength(MAX_TODO_CHARS)
    expect(r.todos[1].content.endsWith('…')).toBe(true)
  })

  it('reads the list back to the model with its progress', () => {
    expect(formatTodos(list as any)).toBe([
      'Updated the to-do list (1 of 3 done):',
      '[x] Find the config loader',
      '[>] Add the setting',
      '[ ] Run the tests',
      'Keep it current: mark a step in_progress before you start it and completed as soon as it is done.',
    ].join('\n'))
    expect(formatTodos([{ content: 'a', status: 'completed' }])).toBe('All 1 to-dos are done.\n[x] a')
    expect(formatTodos([])).toBe('The to-do list is now empty.')
  })

  it('runs as a tool: success with the list, failure with the reason', async () => {
    expect(todoWriteTool({ todos: list })).toMatchObject({ success: true, output: expect.stringContaining('[>] Add the setting') })
    expect(await executeTool(todoCall(list), process.cwd())).toMatchObject({ success: true })
    expect(await executeTool(todoCall('nope'), process.cwd())).toMatchObject({ success: false, error: expect.stringMatching(/array/) })
  })
})

describe('todo_write: offered to the model', () => {
  it('has a schema that asks for it on tasks with 3 or more steps', () => {
    const schema = TOOL_SCHEMAS.find((t) => t.name === 'todo_write')!
    expect(schema.description).toMatch(/3 or more steps/)
    expect((schema.parameters as any).required).toEqual(['todos'])
    expect((schema.parameters as any).properties.todos.items.properties.status.enum).toEqual(['pending', 'in_progress', 'completed'])
  })

  it('is in build and debug mode, not in plan mode or a chat', () => {
    expect(PLAN_ALLOWED_TOOLS.has('todo_write')).toBe(false)
    expect(CHAT_TOOLS.has('todo_write')).toBe(false)
    expect(systemPrompt('build')).toContain('{"tool": "todo_write"')
    expect(systemPrompt('debug')).toContain('{"tool": "todo_write"')
    expect(systemPrompt('plan')).not.toContain('todo_write')
    // Native mode: no tool reference in the prompt, but the rule stays.
    const native = systemPrompt('build', { native: true })
    expect(native).not.toContain('{"tool": "todo_write"')
    expect(native).toContain('write a to-do list with todo_write')
  })
})

/** A fake LM Studio that answers each request with the next scripted turn. */
async function fakeServer(turns: unknown[][]) {
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      bodies.push(JSON.parse(raw))
      const chunks = turns[bodies.length - 1] ?? [{ choices: [{ delta: { content: 'DONE: out of script' } }] }]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, bodies, close: () => server.close() }
}

const nativeCall = (id: string, name: string, args: string) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: args } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]

describe('todo_write in the agent loop', () => {
  it('runs without asking, even in a folder that is not trusted, and gives the model the list back', async () => {
    const srv = await fakeServer([
      nativeCall('c1', 'todo_write', JSON.stringify({ todos: list })),
      [{ choices: [{ delta: { content: 'DONE: planned' } }] }],
    ])
    try {
      const dir = mkdtempSync(join(tmpdir(), 'lc-todo-run-'))
      ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' } })
      const agent = new AgentRuntime()
      const asked: unknown[] = []
      agent.on('confirm_required', (e) => { asked.push(e); agent.confirm(false) })
      const results: any[] = []
      agent.on('tool_result', (e) => results.push(e))
      const done = new Promise<any>((r) => agent.on('done', r))
      await agent.run('do three things', dir)
      expect((await done).response).toBe('planned')
      expect(asked).toEqual([])
      expect(results[0].result).toMatchObject({ success: true })
      expect(srv.bodies[0].tools.some((t: any) => t.function.name === 'todo_write')).toBe(true)
      const msgs = srv.bodies[1].messages
      expect(msgs.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1', content: expect.stringContaining('[>] Add the setting') })
    } finally {
      srv.close()
    }
  })

  it('is not offered in plan mode', async () => {
    const srv = await fakeServer([[{ choices: [{ delta: { content: 'DONE: plan' } }] }]])
    try {
      ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' } })
      const agent = new AgentRuntime()
      const done = new Promise((r) => agent.on('done', r))
      await agent.run('plan the work', mkdtempSync(join(tmpdir(), 'lc-todo-plan-')), [], 'plan')
      await done
      expect(srv.bodies[0].tools.some((t: any) => t.function.name === 'todo_write')).toBe(false)
    } finally {
      srv.close()
    }
  })
})

const of = <K extends ChatEvent['kind']>(events: ChatEvent[], kind: K) =>
  events.filter((e): e is Extract<ChatEvent, { kind: K }> => e.kind === kind)

const ok = (todos: unknown) => ({ toolCall: todoCall(todos), result: todoWriteTool({ todos }) })

function session(scripts: FakeScript[], persist = false) {
  const fakes = fakeRuntimes(...scripts)
  const s = new ChatSession({ cwd: process.cwd(), createRuntime: fakes.create, persist })
  const events: ChatEvent[] = []
  s.on('event', (e: ChatEvent) => events.push(e))
  return { s, events }
}

describe('ChatSession: the to-do list', () => {
  it('becomes a plan event, not a step, and the model keeps the call in its history', async () => {
    const first = ok(list)
    const second = ok([{ content: 'Find the config loader', status: 'completed' }, { content: 'Add the setting', status: 'completed' }])
    const { s, events } = session([{
      steps: [
        ['tool_call', { toolCall: first.toolCall }], ['tool_result', first],
        ['tool_call', { toolCall: second.toolCall }], ['tool_result', second],
      ],
      done: { response: 'done' },
    }])
    expect(s.plan).toBeNull()
    await s.prompt('do it')
    expect(of(events, 'tool_call')).toEqual([])
    expect(of(events, 'tool_result')).toEqual([])
    expect(of(events, 'plan').map((e) => e.entries.map((x) => x.status))).toEqual([
      ['completed', 'in_progress', 'pending'], ['completed', 'completed'],
    ])
    expect(s.plan).toEqual(second.toolCall.arguments.todos)
    expect(s.history.filter((m) => m.content.startsWith('Tool "todo_write" result:'))).toHaveLength(2)
  })

  it('shows a list the tool refused as a failed step', async () => {
    const bad = { toolCall: todoCall('nope'), result: todoWriteTool({ todos: 'nope' }) }
    const { s, events } = session([{ steps: [['tool_call', { toolCall: bad.toolCall }], ['tool_result', bad]], done: { response: 'x' } }])
    await s.prompt('go')
    expect(of(events, 'plan')).toEqual([])
    expect(of(events, 'tool_call')).toEqual([{ kind: 'tool_call', id: 't1', tool: 'todo_write', args: { todos: 'nope' } }])
    expect(of(events, 'tool_result')[0]).toMatchObject({ id: 't1', success: false, error: expect.stringMatching(/array/) })
  })

  it('is saved with the chat and comes back with it', async () => {
    const { s } = session([{ steps: [['tool_call', { toolCall: ok(list).toolCall }], ['tool_result', ok(list)]], done: { response: 'ok' } }], true)
    await s.prompt('plan it')
    const stored = loadChat(s.id)!
    expect(stored.transcript.some((e) => e.kind === 'plan')).toBe(true)
    const again = new ChatSession({ stored, persist: false })
    expect(again.plan).toEqual(list)
  })
})

describe('ACP: the to-do list as a plan', () => {
  const servers: Array<{ shutdown(): void }> = []
  afterEach(() => { for (const x of servers.splice(0)) x.shutdown() })

  function setup(...perSession: FakeScript[][]) {
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    let n = 0
    const server = startAcpServer(toServer, toClient, {
      createSession: (o) => new ChatSession({ ...o, createRuntime: fakeRuntimes(...(perSession[n++] ?? [])).create }),
    })
    servers.push(server)
    const client = new RpcPeer(toClient, toServer)
    const updates: any[] = []
    client.onNotification('session/update', (p: any) => updates.push(p.update))
    return { client, updates }
  }

  const plans = (updates: any[]) => updates.filter((u) => u.sessionUpdate === 'plan')

  it('sends session/update plan live, and again when the session is loaded', async () => {
    const step = ok(list)
    const { client, updates } = setup([{ steps: [['tool_call', { toolCall: step.toolCall }], ['tool_result', step]], done: { response: 'ok' } }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'go' }] })
    const expected = {
      sessionUpdate: 'plan',
      entries: list.map((x) => ({ ...x, priority: 'medium' })),
    }
    expect(plans(updates)).toEqual([expected])
    // No tool call for it: the plan is the whole view.
    expect(updates.some((u) => u.sessionUpdate === 'tool_call')).toBe(false)

    const second = setup()
    await second.client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd(), mcpServers: [] })
    expect(plans(second.updates)).toEqual([expected])
  })
})

describe('TUI: the to-do list in the transcript', () => {
  const msg = (m: Partial<AgentMessage>): AgentMessage => ({ id: m.id ?? String(Math.random()), type: 'text', content: '', timestamp: 1, ...m })
  const listMsg = (todos: unknown) => ({ call: todoCall(todos), result: todoWriteTool({ todos }) })

  it('adds the turn\'s first list at the end and ticks it off in place afterwards', () => {
    const a = listMsg(list)
    let msgs: AgentMessage[] = [msg({ id: 'u', content: '> do it' })]
    msgs = upsertTodoList(msgs, a.call, a.result)
    msgs = [...msgs, msg({ id: 'r', type: 'tool_call', content: 'read_file', toolCall: { tool: 'read_file', arguments: { path: 'a' } } })]
    const firstId = msgs[1].id
    const b = listMsg(list.map((x) => ({ ...x, status: 'completed' })))
    msgs = upsertTodoList(msgs, b.call, b.result)
    expect(msgs).toHaveLength(3)
    expect(isTodoList(msgs[1])).toBe(true)
    expect(todosOf(msgs[1]).every((t) => t.status === 'completed')).toBe(true)
    // A new id: the row remounts and glows as updated.
    expect(msgs[1].id).not.toBe(firstId)
  })

  it('starts a new list in the next turn, leaving the last turn\'s as it ended', () => {
    const a = listMsg(list)
    let msgs: AgentMessage[] = upsertTodoList([msg({ content: '> one' })], a.call, a.result)
    msgs = [...msgs, msg({ type: 'done', content: 'done' }), msg({ content: '> two' })]
    const b = listMsg([{ content: 'new', status: 'pending' }])
    msgs = upsertTodoList(msgs, b.call, b.result)
    expect(msgs.filter(isTodoList).map((m) => todosOf(m).length)).toEqual([3, 1])
  })

  it('draws the list as one entry with a row per step, and a refused one as a failed step', () => {
    const a = listMsg(list)
    const items = transcriptItems(upsertTodoList([msg({ content: '> go' })], a.call, a.result))
    expect(items).toHaveLength(2)
    // The blank thread row after your message, the header, a row per step.
    expect(estimateHeight(items[1], 80)).toBe(1 + 1 + 3)
    expect(currentTodo(todosOf(items[1].msg))).toBe('Add the setting')
    expect(todoSummary(todosOf(items[1].msg))).toBe('1 of 3')
    expect(todoSummary([{ content: 'a', status: 'completed' }])).toBe('all done')
    const refused = msg({ type: 'tool_result', toolCall: todoCall('x'), toolResult: todoWriteTool({ todos: 'x' }) })
    expect(isTodoList(refused)).toBe(false)
  })
})
