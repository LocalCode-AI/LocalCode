// The desktop app's page can reload while the agent keeps working: the same agent process then gets
// a new `initialize` from a new client. Nothing that runs may be lost on the way: a running turn
// shows as running again, an open permission question is asked again, the turn's end is reported,
// and answers meant for the old page never reach the new one under its reused request ids.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-reattach-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { Presence } = await import('../../src/hub/presence')
const { stopAllForeign } = await import('../../src/hub/foreign')
const { ClientAsks, TurnWatch } = await import('../../src/acp/reattach')

const FIXTURE = join(__dirname, '..', 'fixtures', 'fake-acp-agent.mjs')
const servers: Array<{ shutdown(): void }> = []
const presences: Array<{ close(): Promise<void> }> = []
let cwd = ''

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'lc-reattach-work-'))
  ConfigManager.getInstance().set({ agents: { commands: { claude: { command: process.execPath, args: [FIXTURE] } } } })
})
afterEach(async () => {
  for (const s of servers.splice(0)) s.shutdown()
  await stopAllForeign()
  await Promise.all(presences.splice(0).map((p) => p.close()))
})

const until = async (pred: () => boolean, ms = 8000) => {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

const toolCall = { tool: 'write_file', arguments: { path: 'a.txt', content: 'new' } }
const permissionScript: FakeScript = {
  steps: [
    ['confirm_required', { toolCall, reason: 'writes a file', dangerous: false, diffPreview: { filePath: 'a.txt', oldLines: ['old'], newLines: ['new'] } }],
    ['wait'],
    ['tool_call', { toolCall }],
    ['tool_result', { toolCall, result: { success: true, output: 'wrote a.txt' } }],
  ],
  done: { response: 'ok', aborted: false },
}

/** One agent; `page()` is a client on it, as a page of the desktop app is. A second page is a reload. */
function agent(scripts: FakeScript[] = []) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const made: FakeRuntime[][] = []
  const presence = new Presence({ enabled: () => false })
  presences.push(presence)
  servers.push(startAcpServer(toServer, toClient, {
    presence,
    createSession: (o) => {
      const fakes = fakeRuntimes(...(made.length === 0 ? scripts : []))
      made.push(fakes.made)
      return new ChatSession({ ...o, createRuntime: fakes.create })
    },
  }))
  const page = (answer: (q: any) => unknown = () => new Promise(() => {})) => {
    const peer = new RpcPeer(toClient, toServer)
    const turns: any[] = []
    const asked: any[] = []
    const updates: any[] = []
    peer.onNotification('_localcode/turn', (t: any) => turns.push(t))
    peer.onNotification('session/update', (u: any) => updates.push(u))
    peer.onRequest('session/request_permission', (q: any) => { asked.push(q); return answer(q) })
    return { peer, turns, asked, updates }
  }
  return { page, made }
}

describe('a page that reloads while the agent works', () => {
  it('sees a LocalCode turn still running, gets its open question again and hears its end', async () => {
    const { page, made } = agent([permissionScript])
    const old = page()
    await old.peer.request('initialize', { protocolVersion: 1 })
    const s: any = await old.peer.request('session/new', { cwd })
    void old.peer.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'write' }] })
    await until(() => old.asked.length === 1)

    // The page reloads: the old one never answers, the new one starts over.
    let release!: () => void
    const answered = new Promise<void>((r) => { release = r })
    const fresh = page(async () => { await answered; return { outcome: { outcome: 'selected', optionId: 'allow' } } })
    await fresh.peer.request('initialize', { protocolVersion: 1 })
    const list: any[] = await fresh.peer.request('_localcode/chats/list')
    expect(list.find((c) => c.id === s.sessionId)).toMatchObject({ running: true, waiting: true })
    // Asked again right after the list, so the sidebar shows it waiting.
    await until(() => fresh.asked.length === 1)
    expect(fresh.asked[0].toolCall.toolCallId).toBe(old.asked[0].toolCall.toolCallId)

    // Opening the chat: it runs, and its card is not closed as failed.
    await fresh.peer.request('session/load', { sessionId: s.sessionId, cwd, mcpServers: [] })
    expect(fresh.turns).toContainEqual({ sessionId: s.sessionId, state: 'start' })
    const failed = fresh.updates.filter((u) => u.update.sessionUpdate === 'tool_call_update' && u.update.status === 'failed')
    expect(failed).toEqual([])
    await until(() => fresh.asked.length === 2)

    release()
    await until(() => fresh.turns.some((t) => t.state === 'end'))
    expect(fresh.turns.at(-1)).toEqual({ sessionId: s.sessionId, state: 'end' })
    expect(made[0][0].confirms[0][0]).toBe(true)
    const list2: any[] = await fresh.peer.request('_localcode/chats/list')
    expect(list2.find((c) => c.id === s.sessionId)).not.toHaveProperty('running')
    expect(list2.find((c) => c.id === s.sessionId)).not.toHaveProperty('waiting')
  })

  it('keeps a chat with another agent going: the new page answers its question and hears the end', async () => {
    const { page } = agent()
    const old = page()
    await old.peer.request('initialize', { protocolVersion: 1 })
    const s: any = await old.peer.request('session/new', { cwd, mcpServers: [], _meta: { localcode: { agent: 'claude' } } })
    void old.peer.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'needs-permission' }] })
    await until(() => old.asked.length === 1)

    const fresh = page(() => ({ outcome: { outcome: 'selected', optionId: 'yes' } }))
    await fresh.peer.request('initialize', { protocolVersion: 1 })
    const list: any[] = await fresh.peer.request('_localcode/chats/list')
    expect(list.find((c) => c.id === s.sessionId)).toMatchObject({ running: true, waiting: true })
    await until(() => fresh.turns.some((t) => t.state === 'end'))
    const text = fresh.updates
      .filter((u) => u.sessionId === s.sessionId && u.update.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.update.content.text).join('')
    expect(text).toBe('permission: yes')
  })

  it('a turn the same page asked for ends through its own prompt, without a second end', async () => {
    const { page } = agent([{ steps: [['token', 'hi']] }])
    const p = page()
    await p.peer.request('initialize', { protocolVersion: 1 })
    const s: any = await p.peer.request('session/new', { cwd })
    const r = await p.peer.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    expect(r).toEqual({ stopReason: 'end_turn' })
    expect(p.turns.filter((t) => t.state === 'end')).toEqual([])
  })
})

describe('the RPC line after a new client starts', () => {
  it('drops the answer to a request the old client made', async () => {
    const a = new PassThrough()
    const b = new PassThrough()
    const server = new RpcPeer(a, b, { newClientOn: 'initialize' })
    let finish!: (v: unknown) => void
    server.onRequest('slow', () => new Promise((r) => { finish = r }))
    server.onRequest('initialize', () => ({ ok: true }))
    const out: any[] = []
    b.setEncoding('utf8')
    b.on('data', (d: string) => { for (const l of d.split('\n')) if (l.trim()) out.push(JSON.parse(l)) })
    a.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'slow' }) + '\n')
    await until(() => typeof finish === 'function')
    a.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n')
    await until(() => out.some((m) => m.id === 1))
    finish("late" as never)
    await new Promise((r) => setTimeout(r, 50))
    expect(out.map((m) => m.id)).toEqual([1])
    expect(server.generation).toBe(1)
  })
})

describe('ClientAsks', () => {
  it('settles with the first answer of any client and ignores later ones', async () => {
    const sent: Array<(v: any) => void> = []
    const asks = new ClientAsks(() => new Promise((r) => sent.push(r)))
    const answer = asks.ask({ sessionId: 's', toolCall: { toolCallId: 't' } })
    expect(asks.waiting('s')).toBe(true)
    expect(asks.waiting('s', 't')).toBe(true)
    expect(asks.waiting('s', 'other')).toBe(false)
    asks.resend('s')
    expect(sent).toHaveLength(2)
    sent[1]({ outcome: { outcome: 'selected', optionId: 'yes' } })
    sent[0]({ outcome: { outcome: 'cancelled' } })
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    expect(asks.waiting('s')).toBe(false)
  })

  it('does not take a cancel from a request that a newer one replaced', async () => {
    const sent: Array<(v: any) => void> = []
    const asks = new ClientAsks(() => new Promise((r) => sent.push(r)))
    const answer = asks.ask({ sessionId: 's' })
    asks.resend('s')
    // The client drops the older request as cancelled when the same question comes again.
    sent[0]({ outcome: { outcome: 'cancelled' } })
    expect(asks.waiting('s')).toBe(true)
    sent[1]({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })

  it('drops the questions of a chat whose turn is over', async () => {
    const asks = new ClientAsks(() => new Promise(() => {}))
    const answer = asks.ask({ sessionId: 's' })
    asks.drop('s')
    expect(await answer).toEqual({ outcome: { outcome: 'cancelled' } })
  })
})

describe('TurnWatch', () => {
  it('reports the end of a turn asked by an earlier client, or one a client loaded while it ran', () => {
    let epoch = 1
    const w = new TurnWatch(() => epoch)
    const own = w.start('a')
    expect(w.end(own)).toBe(false)
    const before = w.start('a')
    epoch = 2
    expect(w.end(before)).toBe(true)
    const loaded = w.start('b')
    w.reattached('b')
    expect(w.end(loaded)).toBe(true)
  })
})

describe('a chat with another agent', () => {
  it('keeps your next message apart from one whose turn the app never finished', async () => {
    const { AgentChat } = await import('../../src/acp/agentChats')
    const shown: any[] = []
    const host = { update: (_: string, u: any) => shown.push(u), turn: () => {}, notice: () => {}, ask: async () => ({ outcome: { outcome: 'cancelled' } }) }
    // Saved while its turn ran: the app was closed before the agent answered.
    const stored = {
      version: 1 as const, id: 'a_reattachtest1', agent: 'claude' as const, title: 'ask', cwd, createdAt: 1, updatedAt: 1,
      updates: [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'ask again' } }],
    }
    const presence = new Presence({ enabled: () => false })
    presences.push(presence)
    const chat = new AgentChat(stored.id, 'claude', cwd, host as any, presence as any, stored as any)
    await chat.prompt([{ type: 'text', text: 'ask now' }])
    shown.length = 0
    chat.replay()
    const mine = shown.filter((u) => u.sessionUpdate === 'user_message_chunk')
    expect(mine.map((u) => u.content.text)).toEqual(['ask again', 'ask now'])
    // Numbered, so the client keeps them apart (its own rule for a LocalCode chat's messages).
    expect(mine.map((u) => u._meta?.localcode?.turn)).toEqual([0, 1])
    chat.dispose()
  })

  it('keeps two of your messages apart when the first one got no answer', async () => {
    const { page } = agent()
    const p = page()
    await p.peer.request('initialize', { protocolVersion: 1 })
    const s: any = await p.peer.request('session/new', { cwd, mcpServers: [], _meta: { localcode: { agent: 'claude' } } })
    // A turn stopped before the agent said anything, then the next message.
    const first = p.peer.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'slow' }] })
    await new Promise((r) => setTimeout(r, 150))
    p.peer.notify('session/cancel', { sessionId: s.sessionId })
    expect(await first).toEqual({ stopReason: 'cancelled' })
    await p.peer.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'again' }] })
    p.updates.length = 0
    await p.peer.request('session/load', { sessionId: s.sessionId, cwd, mcpServers: [] })
    const mine = p.updates.filter((u) => u.update.sessionUpdate === 'user_message_chunk').map((u) => u.update.content.text)
    expect(mine).toEqual(['slow', 'again'])
  })
})
