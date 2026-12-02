import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes } from './fakeRuntime'

// ConfigManager fixes its directory at import time, so the home must be set
// before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-acp-usage-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { loadChat } = await import('../../src/core/chatStore')
const { RPC } = await import('../../src/acp/rpc')

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

function setup() {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => {
      const fakes = fakeRuntimes({
        steps: [['usage', { contextTokens: 900 }], ['token', 'hello']],
        done: { response: 'hello', tokenCount: 40, tokensPerSec: 18, inputTokens: 860, model: 'qwen3-test' },
      })
      return new ChatSession({ ...o, createRuntime: fakes.create, compactor: null })
    },
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: any[] = []
  client.onNotification('session/update', (p: any) => updates.push(p))
  return { client, updates }
}

describe('ACP usage', () => {
  it('a turn keeps when it ended, its model and the prompt tokens; _localcode/usage counts it', async () => {
    const { client } = setup()
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const before = Date.now()
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    await vi.waitFor(() => expect(loadChat(s.sessionId)?.transcript.some((e) => e.kind === 'done')).toBe(true))
    const done = loadChat(s.sessionId)!.transcript.find((e) => e.kind === 'done') as any
    expect(done).toMatchObject({ tokenCount: 40, tokensPerSec: 18, inputTokens: 860, model: 'qwen3-test' })
    expect(done.at).toBeGreaterThanOrEqual(before)

    const r: any = await client.request('_localcode/usage', { range: 'today', timeZone: 'UTC' })
    expect(r).toMatchObject({ range: 'today', timeZone: 'UTC', totals: { turns: 1, tokensOut: 40, tokensIn: 860 } })
    expect(r.models).toEqual([{ model: 'qwen3-test', turns: 1, tokensOut: 40, medianTokensPerSec: 18 }])
    expect(r.chats.code).toBe(1)
    expect(r.days).toHaveLength(1)
    // Without a range: the last 7 days, in this computer's zone.
    const week: any = await client.request('_localcode/usage', {})
    expect(week.range).toBe('7d')
    expect(week.days).toHaveLength(7)
  })

  it('refuses an unknown range or zone', async () => {
    const { client } = setup()
    await expect(client.request('_localcode/usage', { range: 'year' })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    await expect(client.request('_localcode/usage', { range: '7d', timeZone: 'Nowhere/../x' })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
  })

  it('/usage answers in the chat as text, in a quick chat too, and is offered as a command', async () => {
    const { client, updates } = setup()
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const cmds = updates.find((u) => u.update.sessionUpdate === 'available_commands_update')
    if (cmds) expect(cmds.update.availableCommands.map((c: any) => c.name)).toContain('usage')
    const r: any = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/usage 30d' }] })
    expect(r.stopReason).toBe('end_turn')
    const said = updates.filter((u) => u.sessionId === s.sessionId && u.update.sessionUpdate === 'agent_message_chunk').map((u) => u.update.content.text).join('')
    expect(said).toContain('Usage  Last 30 days')
    const bad: any = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/usage forever' }] })
    expect(bad.stopReason).toBe('end_turn')
    const all = updates.filter((u) => u.update.sessionUpdate === 'agent_message_chunk').map((u) => u.update.content.text).join('')
    expect(all).toContain('Usage: /usage today, /usage 7d or /usage 30d.')
  })
})
