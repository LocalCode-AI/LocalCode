import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

// ConfigManager fixes its directory at import time, so the home must be set
// before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-acp-queue-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }
type Queue = { sessionId: string; paused: boolean; items: Array<{ id: string; text: string; kind: string; from?: string }> }

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

function setup(...perSession: FakeScript[][]) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const made: FakeRuntime[][] = []
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => {
      const fakes = fakeRuntimes(...(perSession[made.length] ?? []))
      made.push(fakes.made)
      return new ChatSession({ ...o, createRuntime: fakes.create, compactor: null })
    },
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: Update[] = []
  const queues: Queue[] = []
  const turns: Array<{ sessionId: string; state: string }> = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  client.onNotification('_localcode/queue', (p: Queue) => queues.push(p))
  client.onNotification('_localcode/turn', (p: { sessionId: string; state: string }) => turns.push(p))
  return { client, updates, queues, turns, made, server }
}

const prompt = (client: InstanceType<typeof RpcPeer>, sessionId: string, text: string) =>
  client.request<{ stopReason: string }>('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
const users = (updates: Update[]) => updates
  .filter((u) => u.update.sessionUpdate === 'user_message_chunk')
  .map((u) => [u.update.content.text, u.update._meta?.localcode])
const tick = () => new Promise((r) => setTimeout(r, 20))

describe('ACP queue and steer', () => {
  it('a prompt during a turn waits its turn, the queue is announced, and its message is sent when it starts', async () => {
    const { client, updates, queues, turns, made } = setup([{ steps: [['token', 'one'], ['wait']] }, { steps: [['token', 'two']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const first = prompt(client, s.sessionId, 'first')
    await vi.waitFor(() => expect(made[0]).toHaveLength(1))
    const second = prompt(client, s.sessionId, 'second')
    await vi.waitFor(() => expect(queues).toHaveLength(1))
    expect(queues[0]).toEqual({ sessionId: s.sessionId, paused: false, items: [{ id: expect.any(String), text: 'second', kind: 'prompt' }] })
    made[0][0].release()
    expect(await first).toEqual({ stopReason: 'end_turn' })
    expect(await second).toEqual({ stopReason: 'end_turn' })
    expect(queues.at(-1)!.items).toEqual([])
    // Your first message is on the client's screen already; the queued one comes when it starts.
    expect(users(updates)).toEqual([['second', { queued: true }]])
    // Its turn starts on its own, so the client hears when it starts and ends.
    expect(turns).toEqual([{ sessionId: s.sessionId, state: 'start' }, { sessionId: s.sessionId, state: 'end' }])
  })

  it('cancel stops the turn and leaves the queue paused and shown; resume runs it', async () => {
    const { client, queues, made } = setup([{ steps: [['hang']] }, { steps: [['token', 'two']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const first = prompt(client, s.sessionId, 'first')
    await vi.waitFor(() => expect(made[0]).toHaveLength(1))
    const second = prompt(client, s.sessionId, 'second')
    await vi.waitFor(() => expect(queues).toHaveLength(1))
    client.notify('session/cancel', { sessionId: s.sessionId })
    expect(await first).toEqual({ stopReason: 'cancelled' })
    await tick()
    expect(queues.at(-1)).toMatchObject({ paused: true, items: [{ text: 'second', kind: 'prompt' }] })
    expect(made[0]).toHaveLength(1)
    const got: any = await client.request('_localcode/queue/get', { sessionId: s.sessionId })
    expect(got).toMatchObject({ paused: true, items: [{ text: 'second' }] })
    const resumed: any = await client.request('_localcode/queue/resume', { sessionId: s.sessionId })
    expect(resumed).toMatchObject({ paused: false })
    expect(await second).toEqual({ stopReason: 'end_turn' })
  })

  it('removes and edits a waiting message; a gone one is an error', async () => {
    const { client, queues, made } = setup([{ steps: [['wait']] }, { steps: [] }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const first = prompt(client, s.sessionId, 'first')
    await vi.waitFor(() => expect(made[0]).toHaveLength(1))
    const drop = prompt(client, s.sessionId, 'drop me')
    const edit = prompt(client, s.sessionId, 'typo')
    await vi.waitFor(() => expect(queues.at(-1)?.items).toHaveLength(2))
    const [a, b] = queues.at(-1)!.items
    await client.request('_localcode/queue/remove', { sessionId: s.sessionId, id: a.id })
    expect(await drop).toEqual({ stopReason: 'cancelled' })
    await expect(client.request('_localcode/queue/remove', { sessionId: s.sessionId, id: a.id }))
      .rejects.toMatchObject({ code: -32602, message: 'That message is not waiting any more.' })
    const edited: any = await client.request('_localcode/queue/edit', { sessionId: s.sessionId, id: b.id, text: 'fixed' })
    expect(edited.items).toEqual([{ id: b.id, text: 'fixed', kind: 'prompt' }])
    await expect(client.request('_localcode/queue/edit', { sessionId: s.sessionId, id: b.id, text: ' ' }))
      .rejects.toMatchObject({ code: -32602, message: 'text is required' })
    made[0][0].release()
    await first
    await edit
    expect(made[0][1].runs[0].instruction).toBe('fixed')
  })

  it('steer goes into the running turn and shows as a steer once the model has it', async () => {
    const { client, updates, queues, made } = setup([{ steps: [['wait'], ['deliver'], ['token', 'ok']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const turn = prompt(client, s.sessionId, 'go')
    await vi.waitFor(() => expect(made[0]).toHaveLength(1))
    const r: any = await client.request('_localcode/steer', { sessionId: s.sessionId, text: 'use b instead' })
    expect(r).toEqual({ accepted: true, id: expect.any(String) })
    expect(queues.at(-1)!.items).toEqual([{ id: r.id, text: 'use b instead', kind: 'steer' }])
    made[0][0].release()
    await turn
    expect(users(updates)).toEqual([['use b instead', { steer: true }]])
    expect(queues.at(-1)!.items).toEqual([])
    // Replayed the same way, and never numbered as one of your messages.
    const other = setup()
    await other.client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd() })
    expect(users(other.updates)).toEqual([['go', { turn: 0 }], ['use b instead', { steer: true }]])
  })

  it('steer with nothing running is not accepted; bad params and other agents are refused', async () => {
    const { client } = setup([])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    expect(await client.request('_localcode/steer', { sessionId: s.sessionId, text: 'hi' })).toEqual({ accepted: false })
    await expect(client.request('_localcode/steer', { sessionId: s.sessionId, text: '' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/steer', { sessionId: 'nope', text: 'hi' })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/queue/remove', { sessionId: s.sessionId })).rejects.toMatchObject({ code: -32602, message: 'id is required' })
  })

  it('a steer that came too late runs as its own turn, announced with _localcode/turn', async () => {
    const { client, updates, turns, made } = setup([{ steps: [['wait'], ['token', 'one']] }, { steps: [['token', 'two']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const turn = prompt(client, s.sessionId, 'go')
    await vi.waitFor(() => expect(made[0]).toHaveLength(1))
    await client.request('_localcode/steer', { sessionId: s.sessionId, text: 'and this' })
    made[0][0].release()
    await turn
    await vi.waitFor(() => expect(turns).toEqual([{ sessionId: s.sessionId, state: 'start' }, { sessionId: s.sessionId, state: 'end' }]))
    expect(users(updates)).toEqual([['and this', { queued: true, late: true }]])
    expect(made[0][1].runs[0].instruction).toBe('and this')
  })

  it('load shows what still waits; shutdown ends waiting prompts as cancelled', async () => {
    const { client, made, server } = setup([{ steps: [['hang']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    prompt(client, s.sessionId, 'first')
    await vi.waitFor(() => expect(made[0]).toHaveLength(1))
    const waiting = prompt(client, s.sessionId, 'waiting')
    await tick()
    const queues: Queue[] = []
    client.onNotification('_localcode/queue', (p: Queue) => queues.push(p))
    await client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd() })
    expect(queues).toEqual([{ sessionId: s.sessionId, paused: false, items: [{ id: expect.any(String), text: 'waiting', kind: 'prompt' }] }])
    server.shutdown()
    expect(await waiting).toEqual({ stopReason: 'cancelled' })
  })
})
