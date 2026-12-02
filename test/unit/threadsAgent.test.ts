// Threads with the real agent loop (a fake model server) and with another
// agent (the fake ACP agent in test/fixtures/fake-acp-agent.mjs).

import { describe, it, expect, afterEach } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-threads-agent-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { Presence } = await import('../../src/hub/presence')
const { stopAllForeign } = await import('../../src/hub/foreign')
const T = await import('../../src/agent/threads')

const FIXTURE = join(__dirname, '..', 'fixtures', 'fake-acp-agent.mjs')
const servers: Array<{ shutdown(): void }> = []
const closers: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const s of servers.splice(0)) s.shutdown()
  await stopAllForeign()
  for (const c of closers.splice(0)) await c()
})

/** A fake LM Studio answering each chat request with the next scripted turn. */
async function fakeModel(turns: unknown[][]) {
  const bodies: any[] = []
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'm' }] }))
    }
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
  closers.push(() => { server.closeAllConnections?.(); server.close() })
  const { port } = server.address() as AddressInfo
  ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: `http://127.0.0.1:${port}/v1`, toolMode: 'native' } })
  return bodies
}

const call = (id: string, name: string, args: unknown) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]
const say = (text: string) => [{ choices: [{ delta: { content: text } }] }]

function setup() {
  const presence = new Presence({ enabled: () => false })
  closers.push(() => presence.close())
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const server = startAcpServer(toServer, toClient, { presence, createSession: (o) => new ChatSession({ ...o, compactor: null }) })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: any[] = []
  const asks: any[] = []
  client.onNotification('session/update', (p: any) => updates.push(p))
  client.onRequest('session/request_permission', (p: any) => new Promise((done) => asks.push({ p, done })))
  return { client, updates, asks }
}

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

const toolNames = (body: any) => (body.tools ?? []).map((t: any) => t.function?.name ?? t.name)

describe('threads with the agent loop', () => {
  it('gives the coordinator its tools, and its model proposes the plan', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-threads-agent-cwd-'))
    const bodies = await fakeModel([
      // A plain project chat first: no thread tools.
      say('DONE: Hello.'),
      // The coordinator: it proposes two threads, then stops.
      call('c1', 'threads_start', { threads: [{ title: 'Parser', task: 'Write the parser' }, { title: 'Docs', task: 'Document it', agent: 'localcode' }] }),
      say('DONE: I proposed two threads. Confirm the plan to start them.'),
    ])
    const { client } = setup()
    const plain: any = await client.request('session/new', { cwd: dir, mcpServers: [] })
    await client.request('session/prompt', { sessionId: plain.sessionId, prompt: [{ type: 'text', text: 'Explain the layout please' }] })
    expect(toolNames(bodies[0])).not.toContain('threads_start')

    const s: any = await client.request('session/new', { cwd: dir, mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/threads Build a parser with docs' }] })
    expect(toolNames(bodies[1])).toEqual(expect.arrayContaining(['threads_start', 'threads_status', 'thread_result', 'thread_send']))
    expect(bodies[1].messages[0].content).toContain('## Threads')
    const view = T.threads.view(s.sessionId)!
    expect(view.state).toBe('proposed')
    expect(view.plan).toEqual([{ title: 'Parser', task: 'Write the parser', agent: 'localcode' }, { title: 'Docs', task: 'Document it', agent: 'localcode' }])
    // The plan waits: no thread chat was made.
    expect(view.threads).toEqual([])
    // The user drops it instead.
    const dropped: any = await client.request('_localcode/threads/drop', { sessionId: s.sessionId })
    expect(dropped).toMatchObject({ state: 'planning', plan: null })
  }, 30_000)

  it('runs a thread with another agent in the project folder and tells the coordinator it waits', async () => {
    ConfigManager.getInstance().set({ agents: { commands: { claude: { command: process.execPath, args: [FIXTURE] } } } })
    const dir = mkdtempSync(join(tmpdir(), 'lc-threads-agent-cwd-'))
    await fakeModel([say('DONE: Planning.'), say('DONE: Claude Code edited the README.')])
    const { client, updates, asks } = setup()
    const s: any = await client.request('session/new', { cwd: dir, mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/threads Update the docs' }] })
    expect(await T.runThreadTool('threads_start', { threads: [{ title: 'Readme', task: 'Edit the README, needs-permission', agent: 'claude' }] }, s.sessionId)).toMatchObject({ success: true })
    await client.request('_localcode/threads/start', { sessionId: s.sessionId })

    await until(() => asks.length === 1, 'the agent to ask')
    const t = T.threads.view(s.sessionId)!.threads[0]
    expect(t.agent).toBe('claude')
    expect(t.chatId).toMatch(/^a_/)
    expect(t.branch).toBeUndefined()
    expect(t.note).toMatch(/works in your folder/)
    expect(asks[0].p.sessionId).toBe(t.chatId)
    // Your plan's task: the card offers what the agent offers.
    expect(asks[0].p.options.map((o: any) => o.optionId)).toContain('yes-always')
    await until(() => T.threads.view(s.sessionId)!.threads[0].status === 'waiting', 'the waiting state')
    const notes = () => updates.filter((u) => u.sessionId === s.sessionId && u.update.sessionUpdate === 'agent_thought_chunk').map((u) => u.update.content.text)
    expect(notes()).toContain('Thread 1 "Readme" waits for you.')
    expect(T.threads.view(s.sessionId)!.threads[0].lastStep).toBe('Edit README.md')
    asks[0].done({ outcome: { outcome: 'selected', optionId: 'yes' } })
    await until(() => T.threads.view(s.sessionId)!.state === 'done', 'the thread to end')
    expect(T.threads.view(s.sessionId)!.threads[0]).toMatchObject({ status: 'done', result: 'permission: yes' })
    const list: any[] = await client.request('_localcode/chats/list')
    expect(list.find((c) => c.id === t.chatId)).toMatchObject({ agent: 'claude', thread: { coordinator: s.sessionId, index: 1 } })
    expect(resolve(list.find((c) => c.id === t.chatId).cwd).toLowerCase()).toBe(resolve(dir).toLowerCase())

    // The coordinator's own message to it: another agent's, so its card never offers "always".
    void T.runThreadTool('thread_send', { thread: 1, text: 'needs-permission again' }, s.sessionId)
    await until(() => asks.length === 2, 'the second ask')
    expect(asks[1].p.options.map((o: any) => o.optionId)).not.toContain('yes-always')
    asks[1].done({ outcome: { outcome: 'selected', optionId: 'no' } })
    await until(() => T.threads.view(s.sessionId)!.threads[0].status === 'done', 'its answer')
  }, 30_000)
})
