import { describe, it, expect, afterEach } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

// A home of the test's own, before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-sub-acp-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { ConfigManager } = await import('../../src/config/ConfigManager')

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }

const servers: Array<{ shutdown(): void }> = []
const closers: Array<() => void> = []
afterEach(() => {
  for (const s of servers.splice(0)) s.shutdown()
  for (const c of closers.splice(0)) c()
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
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const server = startAcpServer(toServer, toClient, {
    // The real agent loop, against the fake model.
    createSession: (o) => new ChatSession({ ...o, compactor: null }),
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: Update[] = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  return { client, updates }
}

const calls = (updates: Update[]) => updates.filter((u) => u.update.sessionUpdate === 'tool_call').map((u) => u.update)

describe('subagents over ACP', () => {
  it('send the subagent\'s steps as tool calls with _meta.localcode.parent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-sub-acp-cwd-'))
    writeFileSync(join(dir, 'a.txt'), 'alpha\n')
    ConfigManager.getInstance().trustPath(dir)
    const bodies = await fakeModel([
      call('m1', 'task', { agent: 'explore', description: 'read a.txt', prompt: 'What is in a.txt?' }),
      call('s1', 'read_file', { path: 'a.txt' }),
      say('DONE: a.txt says alpha.'),
      say('It says alpha.'),
    ])
    const { client, updates } = setup()
    const s: any = await client.request('session/new', { cwd: dir, mcpServers: [] })
    const r = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'what is in a.txt?' }] })
    expect(r).toEqual({ stopReason: 'end_turn' })

    const [task, step] = calls(updates)
    expect(task).toMatchObject({ title: 'agent explore: read a.txt', kind: 'think', _meta: { localcode: { subagent: 'explore' } } })
    expect(step).toMatchObject({ title: 'read a.txt', kind: 'read', _meta: { localcode: { parent: task.toolCallId } } })
    const done = updates.filter((u) => u.update.sessionUpdate === 'tool_call_update' && u.update.status === 'completed').map((u) => u.update)
    expect(done.map((d) => d.toolCallId)).toEqual([step.toolCallId, task.toolCallId])
    expect(done[1].rawOutput).toEqual({ output: 'a.txt says alpha.' })
    expect(bodies).toHaveLength(4)

    // The next prompt's history has the report, never the subagent's steps.
    const next = await fakeModel([say('ok')])
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'thanks, and now?' }] })
    const history = JSON.stringify(next[0].messages.slice(1))
    expect(history).toContain('a.txt says alpha.')
    expect(history).toContain('"tool\\":\\"task')
    expect(history).not.toContain('read_file')
  })

  it('ask for a subagent\'s step with its parent and name, and route the answer to it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-sub-acp-cwd-'))
    const bodies = await fakeModel([
      call('m1', 'task', { agent: 'general', prompt: 'write b.txt' }),
      call('s1', 'write_file', { path: 'b.txt', content: 'beta' }),
      say('DONE: wrote b.txt'),
      say('Done.'),
    ])
    const { client, updates } = setup()
    const asked: any[] = []
    client.onRequest('session/request_permission', (p: any) => {
      asked.push(p)
      return { outcome: { outcome: 'selected', optionId: 'allow' } }
    })
    const s: any = await client.request('session/new', { cwd: dir, mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'write b please' }] })
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('beta')
    const [task, step] = calls(updates)
    expect(step).toMatchObject({ status: 'pending', _meta: { localcode: { parent: task.toolCallId, subagent: 'general' } } })
    expect(asked).toHaveLength(1)
    expect(asked[0].toolCall.toolCallId).toBe(step.toolCallId)
    expect(bodies).toHaveLength(4)
  })
})
