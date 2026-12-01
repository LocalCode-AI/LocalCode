import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'events'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager fixes its directory at import time: set the home first, and give each test a hub of its own.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-hubtools-'))
const { Presence } = await import('../../src/hub/presence')
const { runHubTool } = await import('../../src/hub/tools')
const { AgentRuntime } = await import('../../src/agent/AgentRuntime')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { systemPrompt } = await import('../../src/shared/prompts')
type PresenceTarget = import('../../src/hub/presence').PresenceTarget
type Presence = InstanceType<typeof Presence>

const firstHome = process.env.LOCALCODE_HOME
let presences: Presence[] = []
beforeEach(() => { process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-hubtools-')) })
afterEach(async () => {
  await Promise.all(presences.map((p) => p.close()))
  presences = []
  process.env.LOCALCODE_HOME = firstHome
})

function newPresence(): Presence {
  const p = new Presence({ enabled: () => true })
  presences.push(p)
  return p
}

interface Fake { target: PresenceTarget; hopsNow: number }

/** A chat whose delivered turns run `onTurn`; its hops are those of the delivery it runs. */
function fake(chatId: string, name: string, onTurn: (text: string, from: string, self: Fake) => Promise<string>): Fake {
  const events = new EventEmitter()
  const f: Fake = {
    hopsNow: 0,
    target: {
      chatId,
      name: () => name,
      cwd: () => `/work/${name}`,
      running: () => false,
      waitingForPermission: () => false,
      hops: () => f.hopsNow,
      lastAnswer: () => null,
      on: (e, fn) => { events.on(e, fn) },
      deliver: async (text, from, hops) => {
        f.hopsNow = hops
        try { return await onTurn(text, from, f) } finally { f.hopsNow = 0 }
      },
    },
  }
  return f
}

const idOf = async (p: Presence, key: string) => {
  await vi.waitFor(() => expect(p.agentId(key)).toBeTruthy())
  return p.agentId(key)!
}

describe('hub tools', () => {
  it('list marks self', async () => {
    const p = newPresence()
    const a = p.add(fake('chatA', 'backend', async () => '').target)
    const b = p.add(fake('chatB', 'frontend', async () => '').target)
    const [ida, idb] = [await idOf(p, a), await idOf(p, b)]
    const r = await runHubTool('agents_list', {}, 'chatA', { presence: p })
    expect(r.success).toBe(true)
    const lines = r.output.split('\n')
    expect(lines).toHaveLength(2)
    expect(lines.find((l) => l.startsWith(ida))).toBe(`${ida}  backend  localcode  idle  /work/backend  (you)`)
    expect(lines.find((l) => l.startsWith(idb))).toBe(`${idb}  frontend  localcode  idle  /work/frontend`)
  })

  it('send wait returns the answer, and agent_read says no answer yet before one', async () => {
    const p = newPresence()
    const seen: string[] = []
    p.add(fake('chatA', 'a', async () => '').target)
    const b = p.add(fake('chatB', 'b', async (text, from) => { seen.push(`${from}: ${text}`); return 'pong' }).target)
    const idb = await idOf(p, b)
    expect((await runHubTool('agent_read', { id: idb }, 'chatA', { presence: p })).output).toBe('No answer yet.')
    const r = await runHubTool('agent_send', { id: idb, text: 'ping', wait: true }, 'chatA', { presence: p })
    expect(r).toMatchObject({ success: true, output: 'pong' })
    expect(seen).toEqual(['a: ping'])
    const quick = await runHubTool('agent_send', { id: idb, text: 'again' }, 'chatA', { presence: p })
    expect(quick.output).toBe('Sent.')
  })

  it('send wait gives up with a failed result', async () => {
    const p = newPresence()
    p.add(fake('chatA', 'a', async () => '').target)
    const b = p.add(fake('chatB', 'b', () => new Promise<string>(() => {})).target)
    const idb = await idOf(p, b)
    const r = await runHubTool('agent_send', { id: idb, text: 'x', wait: true }, 'chatA', { presence: p, waitMs: 300 })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/^No answer within /)
  })

  it('a waiting send stops at once when cancelled', async () => {
    const p = newPresence()
    p.add(fake('chatA', 'a', async () => '').target)
    const b = p.add(fake('chatB', 'b', () => new Promise<string>(() => {})).target)
    const idb = await idOf(p, b)
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(), 100)
    const start = Date.now()
    const r = await runHubTool('agent_send', { id: idb, text: 'x', wait: true }, 'chatA', { presence: p, signal: ctl.signal })
    expect(r).toMatchObject({ success: false, error: 'Cancelled.' })
    expect(Date.now() - start).toBeLessThan(2000)
    // Already cancelled: no wait at all.
    const again = await runHubTool('agent_send', { id: idb, text: 'y', wait: true }, 'chatA', { presence: p, signal: ctl.signal })
    expect(again.error).toBe('Cancelled.')
  })

  it('a chat called "you" sends as "you (chat)": only the person at the computer is "you"', async () => {
    const p = newPresence()
    const a = p.add(fake('chatA', 'You', async () => '').target)
    const froms: string[] = []
    const b = p.add(fake('chatB', 'b', async (_text, from) => { froms.push(from); return 'ok' }).target)
    await idOf(p, a)
    expect(await p.send(a, await idOf(p, b), 'hi', 3000)).toEqual({ answer: 'ok' })
    expect(froms).toEqual(['You (chat)'])
  })

  it('loop guard: the third delivery is refused and every turn ends', async () => {
    const p = newPresence()
    const results: Array<{ who: string; ok: boolean; error?: string }> = []
    let idA = ''
    let idB = ''
    const hop = (owner: string, to: () => string) => async () => {
      const r = await runHubTool('agent_send', { id: to(), text: 'ping' }, owner, { presence: p })
      results.push({ who: owner, ok: r.success, error: r.error })
      return 'done'
    }
    const a = fake('chatA', 'a', hop('chatA', () => idB))
    const b = fake('chatB', 'b', hop('chatB', () => idA))
    const ka = p.add(a.target)
    const kb = p.add(b.target)
    idA = await idOf(p, ka)
    idB = await idOf(p, kb)
    // The human asks A (hops 0): A to B (1), B to A (2), A to B (3, refused).
    await a.target.deliver('start', 'human', 0)
    await vi.waitFor(() => expect(results).toHaveLength(3), { timeout: 3000 })
    expect(results.map((r) => r.ok)).toEqual([true, true, false])
    expect(results.find((r) => !r.ok)).toMatchObject({ error: 'Too many agent hops.' })
  })
})

describe('hub tools in the agent loop', () => {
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
    const dir = mkdtempSync(join(tmpdir(), 'lc-hubtools-work-'))
    const cm = ConfigManager.getInstance()
    cm.set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' }, hub: { enabled: hub } })
    const agent = new AgentRuntime()
    const confirms: string[] = []
    agent.on('confirm_required', (c: any) => { confirms.push(c.reason); setTimeout(() => agent.confirm(true, false), 5) })
    const done = new Promise<any>((r) => agent.on('done', r))
    await agent.run('go', dir, [], mode, [], 'chatA')
    await done
    srv.close()
    return { confirms, bodies: srv.bodies }
  }

  /** The default presence, with three chats on it; the first is the caller. */
  async function threeChats() {
    const p = Presence.get()
    p.add(fake('chatA', 'a', async () => '').target)
    const b = p.add(fake('chatB', 'b', async () => 'ok').target)
    const c = p.add(fake('chatC', 'c', async () => 'ok').target)
    return { idb: await idOf(p, b), idc: await idOf(p, c) }
  }

  afterEach(async () => { await Presence.get().close() })

  it('send asks once per chat and target', async () => {
    const { idb, idc } = await threeChats()
    const { confirms } = await runWith([
      call('s1', 'agent_send', { id: idb, text: 'hi' }),
      call('s2', 'agent_send', { id: idb, text: 'again' }),
      call('s3', 'agent_send', { id: idc, text: 'hi' }),
      finish,
    ], 'build')
    expect(confirms).toEqual(['Send a message to b', 'Send a message to c'])
  })

  it('a stray path argument cannot borrow the trust of another folder', async () => {
    const { idb } = await threeChats()
    const other = mkdtempSync(join(tmpdir(), 'lc-hubtools-trusted-'))
    ConfigManager.getInstance().trustPath(other)
    const { confirms } = await runWith([
      call('s1', 'agent_send', { id: idb, text: 'hi', path: other, from: other }),
      finish,
    ], 'build')
    expect(confirms).toEqual(['Send a message to b'])
  })

  it('read-only tools need no permission in plan mode, and sending is not offered', async () => {
    const { idb } = await threeChats()
    const { confirms, bodies } = await runWith([
      call('l', 'agents_list', {}), call('r', 'agent_read', { id: idb }), finish,
    ], 'plan')
    expect(confirms).toEqual([])
    const names = bodies[0].tools.map((t: any) => t.function.name)
    expect(names).toContain('agents_list')
    expect(names).toContain('agent_read')
    expect(names).not.toContain('agent_send')
    expect(bodies[1].messages.at(-1).content).toContain('(you)')
  })

  it('the tools and the prompt section appear only when the hub is on', async () => {
    const off = await runWith([finish], 'build', false)
    const names = off.bodies[0].tools.map((t: any) => t.function.name)
    expect(names.some((n: string) => n.startsWith('agent'))).toBe(false)
    expect(off.bodies[0].messages[0].content).not.toContain('## Other agents')
    const on = await runWith([finish], 'build', true)
    expect(on.bodies[0].tools.map((t: any) => t.function.name)).toEqual(expect.arrayContaining(['agents_list', 'agent_read', 'agent_send']))
    expect(on.bodies[0].messages[0].content).toContain('## Other agents')
    expect(systemPrompt('build', { native: false, hub: true })).toContain('"tool": "agent_send"')
    expect(systemPrompt('build', { native: false })).not.toContain('agent_send')
    const plan = systemPrompt('plan', { native: false, hub: true })
    expect(plan).toContain('"tool": "agents_list"')
    expect(plan).not.toContain('"tool": "agent_send"')
  })
})
