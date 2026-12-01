// `localcode agents mcp`: the hub as MCP tools for the agents LocalCode starts,
// so Claude Code, Codex and the others can talk to each other.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-mcp-'))
const { Presence } = await import('../../src/hub/presence')
const { runHubMcp, hubMcpServer } = await import('../../src/hub/mcp')
const { RpcPeer } = await import('../../src/acp/rpc')
type Presence = InstanceType<typeof Presence>
type PresenceTarget = import('../../src/hub/presence').PresenceTarget

const firstHome = process.env.LOCALCODE_HOME
let presences: Presence[] = []

beforeEach(() => { process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-mcp-')) })
afterEach(async () => {
  await Promise.all(presences.map((p) => p.close()))
  presences = []
  process.env.LOCALCODE_HOME = firstHome
})

/** An agent on the hub that answers every message with "pong: <text>" and keeps who sent it. */
function codex() {
  const events = new EventEmitter()
  const got: Array<{ text: string; from: string; hops: number }> = []
  let last: string | null = null
  const target: PresenceTarget = {
    kind: 'foreign',
    name: () => 'codex',
    cwd: () => '/work',
    running: () => false,
    waitingForPermission: () => false,
    hops: () => 0,
    lastAnswer: () => last,
    on: (e, fn) => { events.on(e, fn) },
    deliver: async (text, from, hops) => { got.push({ text, from, hops }); last = `pong: ${text}`; events.emit('state'); return last },
  }
  return { target, got }
}

async function setup() {
  const p = new Presence({ enabled: () => true })
  presences.push(p)
  const other = codex()
  const key = p.add(other.target)
  await p.registration(key)
  const toServer = new PassThrough(), toClient = new PassThrough()
  void runHubMcp(toServer, toClient, 'claude')
  const mcp = new RpcPeer(toClient, toServer)
  const call = (name: string, args: unknown = {}) => mcp.request<any>('tools/call', { name, arguments: args })
  return { mcp, call, other, end: () => toServer.end() }
}

describe('the hub as MCP tools', () => {
  it('introduces itself and offers agents_list, agent_send and agent_read', async () => {
    const { mcp, end } = await setup()
    const init: any = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code' } })
    expect(init).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'localcode-agents' } })
    expect(init.instructions).toContain('agent_send')
    const { tools }: any = await mcp.request('tools/list', {})
    expect(tools.map((t: any) => t.name)).toEqual(['agents_list', 'agent_send', 'agent_read'])
    end()
  })

  it('lets one agent message another under its own name and returns the answer', async () => {
    const { call, other, end } = await setup()
    const list = await call('agents_list')
    expect(list.content[0].text).toMatch(/codex\s+foreign\s+idle\s+\/work/)
    const r = await call('agent_send', { target: 'codex', text: 'review src/app.ts' })
    expect(r.isError).toBeUndefined()
    expect(r.content[0].text).toBe('codex answered:\n\npong: review src/app.ts')
    expect(other.got).toEqual([{ text: 'review src/app.ts', from: 'claude', hops: 0 }])
    const read = await call('agent_read', { target: 'codex' })
    expect(read.content[0].text).toContain('pong: review src/app.ts')
    end()
  })

  it('says what went wrong as a tool error, never as a crash', async () => {
    const { call, end } = await setup()
    const r = await call('agent_send', { target: 'nobody', text: 'hi' })
    expect(r).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('No agent "nobody"') }] })
    expect((await call('agent_send', { target: 'codex', text: ' ' })).isError).toBe(true)
    expect((await call('nope')).isError).toBe(true)
    end()
  })

  it('is handed to an agent as this program\'s `agents mcp`, under the agent\'s hub name', () => {
    expect(hubMcpServer('claude 2')).toEqual({
      name: 'localcode-agents', command: process.execPath, args: [process.argv[1], 'agents', 'mcp'],
      env: [{ name: 'LOCALCODE_AGENT_NAME', value: 'claude 2' }, { name: 'LOCALCODE_HOME', value: process.env.LOCALCODE_HOME }],
    })
  })
})
