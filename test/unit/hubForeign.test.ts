// Foreign agents over ACP: LocalCode starts another coding agent (here a fake
// one, test/fixtures/fake-acp-agent.mjs), puts it on the hub, relays prompts to
// it and hands its permission requests to the human.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'events'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { spawn } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

// ConfigManager fixes its directory at import time: set the home first, and give each test a hub of its own.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-foreign-'))
const { Presence, sessionTarget } = await import('../../src/hub/presence')
const { DEFAULT_COMMANDS, startForeign, stopAllForeign } = await import('../../src/hub/foreign')
const { runHubTool } = await import('../../src/hub/tools')
const { runAgentsCli } = await import('../../src/hub/cli')
const { HubClient } = await import('../../src/hub/client')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { ChatSession } = await import('../../src/core/ChatSession')
const { AgentRuntime } = await import('../../src/agent/AgentRuntime')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { fromAgent } = await import('../../src/shared/prompts')
type Presence = InstanceType<typeof Presence>
type HubClient = InstanceType<typeof HubClient>
type PresenceTarget = import('../../src/hub/presence').PresenceTarget
type PermissionAsk = import('../../src/hub/types').PermissionAsk

const FIXTURE = join(__dirname, '..', 'fixtures', 'fake-acp-agent.mjs')
const FAKE = { command: process.execPath, args: [FIXTURE] }

const firstHome = process.env.LOCALCODE_HOME
let presences: Presence[] = []
let clients: HubClient[] = []
let cwd = ''

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-foreign-'))
  cwd = mkdtempSync(join(tmpdir(), 'lc-foreign-work-'))
  ConfigManager.getInstance().set({ agents: { commands: { claude: FAKE } }, hub: { enabled: true } })
})
afterEach(async () => {
  await stopAllForeign()
  await Promise.all(clients.map((c) => c.close()))
  await Promise.all(presences.map((p) => p.close()))
  clients = []
  presences = []
  process.env.LOCALCODE_HOME = firstHome
})

function newPresence(): Presence {
  const p = new Presence({ enabled: () => true })
  presences.push(p)
  return p
}

async function newClient(): Promise<HubClient> {
  const c = await HubClient.connect()
  clients.push(c)
  return c
}

/** The human: answers every permission request with `answer` and keeps them. */
function human(answer: 'allow' | 'deny' | 'never') {
  const asked: PermissionAsk[] = []
  return {
    asked,
    askPermission: (req: PermissionAsk) => {
      asked.push(req)
      return answer === 'never' ? new Promise<'allow' | 'deny'>(() => {}) : Promise.resolve(answer)
    },
  }
}

/** A LocalCode chat on the hub that answers permission cards with `allow`; `id.now` is its chat id (the TUI's changes with /new). */
function chat(chatId: string, allow: boolean) {
  const events = new EventEmitter()
  const asked: PermissionAsk[] = []
  const id = { now: chatId }
  const target: PresenceTarget = {
    get chatId() { return id.now },
    name: () => chatId,
    cwd: () => cwd,
    running: () => false,
    waitingForPermission: () => false,
    hops: () => 0,
    lastAnswer: () => null,
    on: (e, fn) => { events.on(e, fn) },
    deliver: async () => '',
    ask: async (req) => { asked.push(req); return allow },
  }
  return { target, asked, id }
}

describe('foreign agents', () => {
  it('fetches the default adapters at a fixed major version, so a new major never runs unasked', () => {
    expect(DEFAULT_COMMANDS.claude.args).toEqual(['-y', '@agentclientprotocol/claude-agent-acp@0'])
    expect(DEFAULT_COMMANDS.codex.args).toEqual(['-y', '@agentclientprotocol/codex-acp@2'])
  })

  it('start registers foreign agent', async () => {
    const p = newPresence()
    const a = await startForeign('claude', cwd, human('deny'), { presence: p })
    const b = await startForeign('claude', cwd, human('deny'), { presence: p })
    expect(a.id).toMatch(/^a_[0-9a-z]{6}$/)
    const list = await p.list()
    expect(list.find((x) => x.id === a.id)).toMatchObject({ name: 'claude', kind: 'foreign', cwd, state: 'idle' })
    expect(list.find((x) => x.id === b.id)).toMatchObject({ name: 'claude 2', kind: 'foreign' })
    // The agent was started in its folder and knows its name on the hub.
    const c = await newClient()
    expect((await c.prompt(b.id, 'whoami', { from: 'tester', waitMs: 5000 })).answer).toBe(`${cwd}|claude 2`)
    await b.stop()
    await vi.waitFor(async () => expect((await p.list()).map((x) => x.id)).not.toContain(b.id))
    expect((await p.list()).map((x) => x.id)).toContain(a.id)
  })

  it('delivery round trip', async () => {
    const p = newPresence()
    const a = await startForeign('claude', cwd, human('deny'), { presence: p })
    const seen: string[] = []
    a.on('delivery', (d: { from: string; text: string }) => seen.push(`in ${d.from}: ${d.text}`))
    a.on('answer', (d: { text: string }) => seen.push(`out ${d.text}`))
    const c = await newClient()
    const r = await c.prompt(a.id, 'hello there', { from: 'tester', waitMs: 5000 })
    // The answer is the streamed chunks; the prompt reached it marked as another agent's.
    const answer = `Got: ${fromAgent('tester', 'hello there')}`
    expect(r.answer).toBe(answer)
    expect(seen).toEqual(['in tester: hello there', `out ${answer}`])
    await vi.waitFor(async () => expect(await c.read(a.id)).toEqual({ answer, state: 'done' }))
  })

  it('permission goes to owner', async () => {
    const p = newPresence()
    const c = await newClient()
    // Denied: the agent hears a reject.
    const no = human('deny')
    const a = await startForeign('claude', cwd, no, { presence: p })
    expect((await c.prompt(a.id, 'needs-permission', { from: 'tester', waitMs: 5000 })).answer).toBe('permission: no')
    expect(no.asked).toHaveLength(1)
    expect(no.asked[0]).toMatchObject({ agent: 'claude', title: 'Edit README.md', reason: 'claude wants to: Edit README.md' })
    // Allowed: once, never "always".
    const yes = human('allow')
    const b = await startForeign('claude', cwd, yes, { presence: p })
    expect((await c.prompt(b.id, 'needs-permission', { from: 'tester', waitMs: 5000 })).answer).toBe('permission: yes')
    // Nobody answers: the agent is blocked meanwhile, and rejected after the time is up.
    const away = human('never')
    const d = await startForeign('claude', cwd, away, { presence: p, permissionTimeoutMs: 400 })
    const pending = c.prompt(d.id, 'needs-permission', { from: 'tester', waitMs: 5000 })
    await vi.waitFor(async () => expect((await p.list()).find((x) => x.id === d.id)?.state).toBe('blocked'))
    expect((await pending).answer).toBe('permission: no')
  })

  it('a delivery whose agent dies mid-prompt fails with "<name> stopped."', async () => {
    const p = newPresence()
    const a = await startForeign('claude', cwd, human('deny'), { presence: p })
    const c = await newClient()
    await expect(c.prompt(a.id, 'die', { from: 'tester', waitMs: 5000 })).rejects.toMatchObject({ code: -32004, message: 'claude stopped.' })
    await vi.waitFor(async () => expect((await p.list()).map((x) => x.id)).not.toContain(a.id))
    // The next sender hears it is gone, and nothing is left pending.
    await expect(c.prompt(a.id, 'hi', { from: 'tester' })).rejects.toMatchObject({ code: -32001 })
  })

  it("a foreign agent's reply through the CLI counts one hop further than the delivery it runs", async () => {
    const p = newPresence()
    const k = p.add(chat('chatA', false).target)
    const chatAgent = await p.registration(k)
    const away = human('never')
    const a = await startForeign('claude', cwd, away, { presence: p })
    const c = await newClient()
    const quiet = { out: () => {}, err: () => {} }
    // Idle, its CLI sends start from zero.
    expect(await runAgentsCli(['send', chatAgent, 'hello', '--from', 'claude'], quiet)).toBe(0)
    // A delivery at hops 2 keeps it busy: its permission request waits for the human.
    const pending = c.prompt(a.id, 'needs-permission', { from: 'tester', hops: 2, waitMs: 5000 })
    pending.catch(() => {})
    await vi.waitFor(async () => expect((await p.list()).find((x) => x.id === a.id)?.state).toBe('blocked'))
    // Its reply, sent the way `localcode agents send` does (no hops), is the third hop.
    const err: string[] = []
    expect(await runAgentsCli(['send', chatAgent, 'answer', '--from', 'claude'], { out: () => {}, err: (s) => err.push(s) })).toBe(1)
    expect(err.join('')).toBe('Too many agent hops.\n')
    await expect(c.prompt(chatAgent, 'answer', { from: 'claude' })).rejects.toMatchObject({ code: -32004, message: 'Too many agent hops.' })
    // Stopping it closes its open permission request and fails the delivery.
    await a.stop()
    expect(away.asked[0].signal?.aborted).toBe(true)
    await expect(pending).rejects.toMatchObject({ message: 'claude stopped.' })
  })

  it('missing command', async () => {
    ConfigManager.getInstance().set({ agents: { commands: { claude: { command: 'localcode-no-such-agent', args: [] } } } })
    const p = newPresence()
    await expect(startForeign('claude', cwd, human('deny'), { presence: p }))
      .rejects.toThrow('Could not start claude: localcode-no-such-agent was not found.')
    const r = await runHubTool('agent_start', { agent: 'claude' }, 'chatA', { presence: p, cwd })
    expect(r).toMatchObject({ success: false, error: 'Could not start claude: localcode-no-such-agent was not found.' })
    const out: string[] = []
    const err: string[] = []
    const code = await runAgentsCli(['start', 'claude', '--cwd', cwd], { out: (s) => out.push(s), err: (s) => err.push(s) })
    expect(code).toBe(1)
    expect(err.join('')).toBe('Could not start claude: localcode-no-such-agent was not found.\n')
    expect((await p.list()).filter((x) => x.kind === 'foreign')).toEqual([])
  })

  it('agent_start puts the agent on the hub and its permission requests on the chat that started it', async () => {
    const p = newPresence()
    const owner = chat('chatA', true)
    p.add(owner.target)
    const r = await runHubTool('agent_start', { agent: 'claude' }, 'chatA', { presence: p, cwd })
    expect(r.success).toBe(true)
    expect(r.output).toMatch(/^a_[0-9a-z]{6}$/)
    // /new in the TUI gives the chat a new id; the agent still asks that chat.
    owner.id.now = 'chatA-new'
    const c = await newClient()
    expect((await c.prompt(r.output, 'needs-permission', { from: 'tester', waitMs: 5000 })).answer).toBe('permission: yes')
    expect(owner.asked.map((a) => a.reason)).toEqual(['claude wants to: Edit README.md'])
    // Started by a chat that is gone: denied, never allowed by itself.
    const orphan = await runHubTool('agent_start', { agent: 'claude' }, 'chatGone', { presence: p, cwd })
    expect((await c.prompt(orphan.output, 'needs-permission', { from: 'tester', waitMs: 5000 })).answer).toBe('permission: no')
    // Bad arguments.
    expect(await runHubTool('agent_start', { agent: 'vim' }, 'chatA', { presence: p, cwd }))
      .toMatchObject({ success: false, error: 'Unknown agent "vim". Use one of: claude, codex, gemini, opencode.' })
    expect(await runHubTool('agent_start', { agent: 'claude', cwd: 'no-such-dir' }, 'chatA', { presence: p, cwd }))
      .toMatchObject({ success: false, error: `No such folder: ${resolve(cwd, 'no-such-dir')}` })
  })

  it('an idle ACP chat gets the permission card, with Allow and Deny only', async () => {
    const p = newPresence()
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    let session: InstanceType<typeof ChatSession> | undefined
    startAcpServer(toServer, toClient, {
      presence: p,
      createSession: (o) => (session = new ChatSession({ ...o, persist: false })),
    })
    const client = new RpcPeer(toClient, toServer)
    const updates: any[] = []
    client.onNotification('session/update', (u: any) => updates.push(u.update))
    const asked: any[] = []
    let choice = 'deny'
    client.onRequest('session/request_permission', (q: any) => {
      asked.push(q)
      return { outcome: { outcome: 'selected', optionId: choice } }
    })
    const s: any = await client.request('session/new', { cwd })
    const r = await runHubTool('agent_start', { agent: 'claude' }, s.sessionId, { presence: p, cwd })
    expect(r.success).toBe(true)
    const c = await newClient()
    expect((await c.prompt(r.output, 'needs-permission', { from: 'tester', waitMs: 5000 })).answer).toBe('permission: no')
    expect(asked[0].options.map((o: any) => o.optionId)).toEqual(['allow', 'deny'])
    const card = updates.find((u) => u.sessionUpdate === 'tool_call')
    expect(card).toMatchObject({ status: 'pending', _meta: { localcode: { reason: 'claude wants to: Edit README.md', from: 'claude' } } })
    expect(asked[0].toolCall.toolCallId).toBe(card.toolCallId)
    expect(updates.find((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === card.toolCallId)).toMatchObject({ status: 'failed' })
    // "always" from a client that offers it anyway counts as one allow.
    choice = 'always'
    expect((await c.prompt(r.output, 'needs-permission', { from: 'tester', waitMs: 5000 })).answer).toBe('permission: yes')
    expect(session!.busy).toBe(false)

    // A card still open when the client loads the session again stays open, and the question is
    // asked again, so a reloaded page can still answer it (src/acp/reattach.ts).
    const again: any[] = []
    client.onRequest('session/request_permission', (q: any) => { again.push(q); return new Promise(() => {}) })
    const open = c.prompt(r.output, 'needs-permission', { from: 'tester', waitMs: 5000 })
    open.catch(() => {})
    await vi.waitFor(() => expect(updates.filter((u) => u.sessionUpdate === 'tool_call')).toHaveLength(3))
    const openId = updates.filter((u) => u.sessionUpdate === 'tool_call').at(-1).toolCallId
    updates.length = 0
    await client.request('session/load', { sessionId: s.sessionId, cwd })
    const replayed = updates.filter((u) => u.toolCallId === openId)
    expect(replayed.map((u) => u.status)).toEqual(['pending'])
    await vi.waitFor(() => expect(again.map((q) => q.toolCall.toolCallId)).toEqual([openId, openId]))
  })

  it('localcode agents start relays deliveries and asks in the terminal', async () => {
    const p = newPresence()
    // Someone else hosts the hub; the command joins it.
    p.add(chat('chatA', false).target)
    await p.list()
    const out: string[] = []
    const questions: string[] = []
    let stop!: () => void
    const until = new Promise<void>((r) => { stop = r })
    const code = runAgentsCli(['start', 'claude', '--cwd', cwd], {
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      ask: async (q) => { questions.push(q); return true },
      until,
    })
    await vi.waitFor(() => expect(out.join('')).toContain('Started claude'), { timeout: 5000 })
    const agent = (await p.list()).find((x) => x.kind === 'foreign')!
    const c = await newClient()
    expect((await c.prompt(agent.id, 'hi', { from: 'tester', waitMs: 5000 })).answer).toBe(`Got: ${fromAgent('tester', 'hi')}`)
    expect((await c.prompt(agent.id, 'needs-permission', { from: 'tester', waitMs: 5000 })).answer).toBe('permission: yes')
    expect(questions).toEqual(['claude wants to: Edit README.md. Allow? [y/n] '])
    const text = out.join('')
    expect(text).toContain('tester: hi\n')
    expect(text).toContain(`claude: Got: ${fromAgent('tester', 'hi')}\n`)
    stop()
    expect(await code).toBe(0)
    await vi.waitFor(async () => expect((await p.list()).some((x) => x.kind === 'foreign')).toBe(false))
  })
})

const ENTRY = join(__dirname, '..', '..', 'dist', 'localcode.js')

describe.skipIf(!existsSync(ENTRY))('the agent goes with LocalCode', () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

  // On Windows a signal is a hard kill with no handler (the agent then goes when
  // its input ends), and there is no SIGHUP to send.
  const signals = process.platform === 'win32' ? ['SIGTERM'] as const : ['SIGTERM', 'SIGHUP'] as const

  it.each(signals)('%s to `localcode agents start` kills the agent', async (signal) => {
    const home = mkdtempSync(join(tmpdir(), 'lc-foreign-sig-'))
    mkdirSync(join(home, '.localcode'), { recursive: true })
    writeFileSync(join(home, '.localcode', 'config.json'), JSON.stringify({ agents: { commands: { claude: FAKE } } }))
    const pidFile = join(home, 'agent.pid')
    // Where a handler runs, the agent ignores the end of its input: only the exit hook ends it.
    const stubborn = process.platform === 'win32' ? '0' : '1'
    const child = spawn(process.execPath, [ENTRY, 'agents', 'start', 'claude', '--cwd', cwd], {
      env: { ...process.env, LOCALCODE_HOME: home, USERPROFILE: home, HOME: home, FAKE_ACP_PID_FILE: pidFile, FAKE_ACP_STUBBORN: stubborn },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    const exited = new Promise<void>((r) => child.on('exit', () => r()))
    await vi.waitFor(() => expect(out).toContain('Started claude'), { timeout: 15000 })
    const pid = Number(readFileSync(pidFile, 'utf8'))
    expect(alive(pid)).toBe(true)
    child.kill(signal)
    await exited
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 })
  }, 30000)
})

describe('agent_start in the agent loop', () => {
  /** A fake LM Studio answering each request with the next scripted turn. */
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
  const call = (id: string, name: string, args: unknown) => [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]
  const finish = [{ choices: [{ delta: { content: 'DONE: ok' } }] }]

  async function runWith(turns: unknown[][], mode: 'build' | 'plan', hub = true) {
    const srv = await fakeServer(turns)
    ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' }, hub: { enabled: hub } })
    const agent = new AgentRuntime()
    const confirms: any[] = []
    // "Trust this folder" is ignored for agent_start.
    agent.on('confirm_required', (c: any) => { confirms.push(c); setTimeout(() => agent.confirm(true, true), 5) })
    const done = new Promise<any>((r) => agent.on('done', r))
    await agent.run('go', cwd, [], mode, [], 'chatA')
    await done
    srv.close()
    return { confirms, bodies: srv.bodies }
  }

  afterEach(async () => { await Presence.get().close() })

  it('asks every time, even in a trusted folder, with Allow and Deny only', async () => {
    ConfigManager.getInstance().trustPath(cwd)
    writeFileSync(join(cwd, 'x.txt'), 'x')
    const { confirms, bodies } = await runWith([
      call('s0', 'agent_start', { agent: 'claude in C:\\safe\n' }),
      call('s1', 'agent_start', { agent: 'claude' }),
      call('s2', 'agent_start', { agent: 'claude' }),
      finish,
    ], 'build')
    // An unknown agent fails before anyone is asked.
    expect(bodies[1].messages.at(-1).content).toMatch(/^Error: Unknown agent "claude in C:\\safe "/)
    expect(confirms.map((c) => c.reason)).toEqual([`Start claude in ${cwd}`, `Start claude in ${cwd}`])
    expect(confirms.every((c) => c.once === true)).toBe(true)
    expect(bodies[2].messages.at(-1).content).toMatch(/^a_[0-9a-z]{6}$/)
    const names = (await Presence.get().list()).filter((a) => a.kind === 'foreign').map((a) => a.name).sort()
    expect(names).toEqual(['claude', 'claude 2'])
  })

  it('is not offered in plan mode or with the hub off', async () => {
    const plan = await runWith([finish], 'plan')
    expect(plan.bodies[0].tools.map((t: any) => t.function.name)).not.toContain('agent_start')
    const off = await runWith([finish], 'build', false)
    expect(off.bodies[0].tools.map((t: any) => t.function.name)).not.toContain('agent_start')
    const on = await runWith([finish], 'build', true)
    expect(on.bodies[0].tools.map((t: any) => t.function.name)).toContain('agent_start')
  })
})
