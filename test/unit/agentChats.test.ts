// Chats with other agents in the desktop app: `session/new` with
// `_meta.localcode.agent` opens a chat backed by that agent's ACP adapter (here
// the fake one in test/fixtures/fake-acp-agent.mjs).

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-agentchat-'))
const { Presence } = await import('../../src/hub/presence')
const { stopAllForeign } = await import('../../src/hub/foreign')
const { HubClient } = await import('../../src/hub/client')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { agentChatsDir } = await import('../../src/acp/agentChats')
const { fromAgent } = await import('../../src/shared/prompts')
type Presence = InstanceType<typeof Presence>
type HubClient = Awaited<ReturnType<typeof HubClient.connect>>

const FIXTURE = join(__dirname, '..', 'fixtures', 'fake-acp-agent.mjs')
const FAKE = { command: process.execPath, args: [FIXTURE] }
const firstHome = process.env.LOCALCODE_HOME
let presences: Presence[] = []
let clients: HubClient[] = []
let servers: Array<{ shutdown(): void }> = []
let cwd = ''

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-agentchat-'))
  cwd = mkdtempSync(join(tmpdir(), 'lc-agentchat-work-'))
  ConfigManager.getInstance().set({ agents: { commands: { claude: FAKE } }, hub: { enabled: true } })
})
afterEach(async () => {
  for (const s of servers) s.shutdown()
  await stopAllForeign()
  await Promise.all(clients.map((c) => c.close()))
  await Promise.all(presences.map((p) => p.close()))
  servers = []
  clients = []
  presences = []
  delete process.env.FAKE_ACP_LOAD
  process.env.LOCALCODE_HOME = firstHome
})

/** The desktop app: an ACP client on a server of its own. */
function app(answer: (q: any) => any = () => ({ outcome: { outcome: 'selected', optionId: 'yes' } })) {
  const presence = new Presence({ enabled: () => true })
  presences.push(presence)
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  servers.push(startAcpServer(toServer, toClient, { presence }))
  const peer = new RpcPeer(toClient, toServer)
  const updates: any[] = []
  const turns: any[] = []
  const asked: any[] = []
  peer.onNotification('session/update', (u: any) => updates.push(u))
  peer.onNotification('_localcode/turn', (t: any) => turns.push(t))
  peer.onRequest('session/request_permission', (q: any) => { asked.push(q); return answer(q) })
  const text = (id: string, kind = 'agent_message_chunk') => updates
    .filter((u) => u.sessionId === id && u.update.sessionUpdate === kind)
    .map((u) => u.update.content.text).join('')
  return { peer, updates, turns, asked, text, presence }
}

const until = async (pred: () => boolean, ms = 8000) => {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

const newAgentChat = (peer: any, agent = 'claude') => peer.request('session/new', { cwd, mcpServers: [], _meta: { localcode: { agent } } }) as Promise<any>
const prompt = (peer: any, sessionId: string, text: string) => peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }) as Promise<any>

describe('agent chats', () => {
  it('opens a chat with the agent, streams its answer under the chat id and lists it', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    expect(s.sessionId).toMatch(/^a_[a-z0-9]{12}$/)
    expect(s.modes.availableModes.map((m: any) => m.id)).toEqual(['build'])
    expect(await prompt(a.peer, s.sessionId, 'hello there')).toEqual({ stopReason: 'end_turn' })
    expect(a.text(s.sessionId)).toBe('Got: hello there')
    // The human's words go to the agent unchanged, not as another agent's message.
    expect(a.text(s.sessionId)).not.toContain('Message from the agent')
    const list: any[] = await a.peer.request('_localcode/chats/list')
    expect(list.find((c) => c.id === s.sessionId)).toMatchObject({ agent: 'claude', kind: 'code', cwd, title: 'hello there' })
  })

  it('gives the agent the hub as MCP tools under its hub name, so it can talk to the others', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'mcpservers')
    const servers = JSON.parse(a.text(s.sessionId))
    expect(servers).toHaveLength(1)
    expect(servers[0]).toMatchObject({ name: 'localcode-agents', command: process.execPath, args: [expect.any(String), 'agents', 'mcp'] })
    expect(servers[0].env).toContainEqual({ name: 'LOCALCODE_AGENT_NAME', value: 'claude' })
  })

  it('works in the chat folder', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'whoami')
    expect(a.text(s.sessionId).split('|')[0]).toBe(cwd)
  })

  it('hands the agent permission requests to the app with all its options', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'needs-permission')
    expect(a.asked).toHaveLength(1)
    expect(a.asked[0].sessionId).toBe(s.sessionId)
    expect(a.asked[0].options.map((o: any) => o.optionId)).toEqual(['yes-always', 'yes', 'no'])
    expect(a.text(s.sessionId)).toBe('permission: yes')
  })

  it('never passes on an answer that was not offered', async () => {
    const a = app(() => ({ outcome: { outcome: 'selected', optionId: 'made-up' } }))
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'needs-permission')
    expect(a.text(s.sessionId)).toBe('permission: cancelled')
  })

  it('cancels a running turn', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'warm up')
    const running = prompt(a.peer, s.sessionId, 'slow')
    await new Promise((r) => setTimeout(r, 100))
    a.peer.notify('session/cancel', { sessionId: s.sessionId })
    expect(await running).toEqual({ stopReason: 'cancelled' })
  })

  it('says why it cannot start', async () => {
    ConfigManager.getInstance().set({ agents: { commands: { claude: { command: 'surely-not-a-program-xyz', args: [] } } } })
    const a = app()
    const s = await newAgentChat(a.peer)
    await expect(prompt(a.peer, s.sessionId, 'hi')).rejects.toMatchObject({ message: expect.stringContaining('Could not start Claude Code: surely-not-a-program-xyz was not found.') })
  })

  it('refuses an unknown agent', async () => {
    const a = app()
    await expect(newAgentChat(a.peer, 'nobody')).rejects.toMatchObject({ message: expect.stringContaining('Unknown agent "nobody"') })
  })

  it('keeps the chat: a new connection replays it, and the agent starts a new session that says so', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'first message')
    expect(existsSync(join(agentChatsDir(), `${s.sessionId}.json`))).toBe(true)
    servers[0].shutdown()
    await stopAllForeign()

    const b = app()
    await b.peer.request('session/load', { sessionId: s.sessionId, cwd, mcpServers: [] })
    expect(b.text(s.sessionId, 'user_message_chunk')).toBe('first message')
    expect(b.text(s.sessionId)).toBe('Got: first message')
    await prompt(b.peer, s.sessionId, 'second')
    const said = b.updates.filter((u) => u.sessionId === s.sessionId).map((u) => JSON.stringify(u.update))
    expect(said.some((x) => x.includes('does not remember the messages above'))).toBe(true)
  })

  it('picks the conversation up again where the agent can load it, without its replay', async () => {
    process.env.FAKE_ACP_LOAD = '1'
    const a = app()
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'first')
    servers[0].shutdown()
    await stopAllForeign()
    const b = app()
    await b.peer.request('session/load', { sessionId: s.sessionId, cwd, mcpServers: [] })
    await prompt(b.peer, s.sessionId, 'again')
    const said = b.updates.filter((u) => u.sessionId === s.sessionId).map((u) => JSON.stringify(u.update)).join('\n')
    expect(said).not.toContain('replayed')
    expect(said).not.toContain('does not remember')
    expect(b.text(s.sessionId)).toBe('Got: firstGot: again')
  })

  it('renames and deletes', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'hello')
    await a.peer.request('_localcode/chats/rename', { id: s.sessionId, title: 'Renamed' })
    expect(JSON.parse(readFileSync(join(agentChatsDir(), `${s.sessionId}.json`), 'utf-8')).title).toBe('Renamed')
    await a.peer.request('_localcode/chats/delete', { id: s.sessionId })
    expect(existsSync(join(agentChatsDir(), `${s.sessionId}.json`))).toBe(false)
    const list: any[] = await a.peer.request('_localcode/chats/list')
    expect(list.some((c) => c.id === s.sessionId)).toBe(false)
  })

  it('lists the agents and whether they can start', async () => {
    const a = app()
    const kinds: any[] = await a.peer.request('_localcode/agents/kinds')
    expect(kinds.map((k) => k.kind)).toEqual(['claude', 'codex', 'gemini', 'opencode'])
    expect(kinds[0]).toMatchObject({ title: 'Claude Code', available: true })
    ConfigManager.getInstance().set({ agents: { commands: { codex: { command: 'surely-not-a-program-xyz', args: [] } } } })
    expect((await a.peer.request<any[]>('_localcode/agents/kinds'))[1].available).toBe(false)
  })

  it('is on the hub: another agent message shows as its turn, and its answer goes back with "always" never offered', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await until(() => !!a.presence.agentId('p1'))
    const self: any = await a.peer.request('_localcode/agents/list')
    const hubId = self.self[s.sessionId]
    expect(hubId).toBeTruthy()
    const c = await HubClient.connect()
    clients.push(c)
    const r = await c.prompt(hubId, 'hello from afar', { from: 'tester', waitMs: 5000 })
    expect(r.answer).toBe(`Got: ${fromAgent('tester', 'hello from afar')}`)
    expect(a.turns.filter((t) => t.sessionId === s.sessionId).map((t) => t.state)).toEqual(['start', 'end'])
    const shown = a.updates.find((u) => u.sessionId === s.sessionId && u.update.sessionUpdate === 'user_message_chunk')
    expect(shown.update).toMatchObject({ content: { text: 'hello from afar' }, _meta: { localcode: { from: 'tester' } } })
    await c.prompt(hubId, 'needs-permission', { from: 'tester', waitMs: 5000 })
    expect(a.asked.at(-1).options.map((o: any) => o.optionId)).toEqual(['yes', 'no'])
  })

  it('names a chat another agent started after its message, without the note for the model, and keeps that name', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await until(() => !!a.presence.agentId('p1'))
    const hubId = (await a.peer.request<any>('_localcode/agents/list')).self[s.sessionId]
    const c = await HubClient.connect()
    clients.push(c)
    const title = async () => (await a.peer.request<any[]>('_localcode/chats/list')).find((x) => x.id === s.sessionId)?.title
    await c.prompt(hubId, fromAgent('relay', 'Please review   the login\nflow before Friday'), { from: 'tester', waitMs: 5000 })
    expect(await title()).toBe('Please review the login flow before Friday')
    await c.prompt(hubId, 'Something else entirely', { from: 'tester', waitMs: 5000 })
    expect(await title()).toBe('Please review the login flow before Friday')
  })

  it('keeps a chat you named or wrote in first under its name when another agent writes', async () => {
    const a = app()
    const s = await newAgentChat(a.peer)
    await prompt(a.peer, s.sessionId, 'Fix the flaky test')
    await until(() => !!a.presence.agentId('p1'))
    const hubId = (await a.peer.request<any>('_localcode/agents/list')).self[s.sessionId]
    const c = await HubClient.connect()
    clients.push(c)
    await c.prompt(hubId, 'Unrelated request', { from: 'tester', waitMs: 5000 })
    expect((await a.peer.request<any[]>('_localcode/chats/list')).find((x) => x.id === s.sessionId)?.title).toBe('Fix the flaky test')
  })
})

afterEach(() => { try { rmSync(cwd, { recursive: true, force: true }) } catch { /* in use on Windows */ } })
