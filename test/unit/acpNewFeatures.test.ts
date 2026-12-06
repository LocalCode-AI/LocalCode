// The ACP methods added in December 2026, through the real server: accept edits (wired into the
// permission flow), the connection test, the advent gifts and subagents made in the app.
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-acp-new-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { ConfigManager } = await import('../../src/config/ConfigManager')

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
      return new ChatSession({ ...o, createRuntime: fakes.create })
    },
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  client.onNotification('session/update', () => {})
  return { client, made }
}

const step = (toolCall: { tool: string; arguments: Record<string, unknown> }): FakeScript => ({
  steps: [
    ['confirm_required', { toolCall, reason: 'x', dangerous: false }],
    ['wait'],
    ['tool_call', { toolCall }],
    ['tool_result', { toolCall, result: { success: true, output: 'ok' } }],
  ],
  done: { response: 'ok', aborted: false },
})

async function run(script: FakeScript, accept: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), 'lc-acp-new-proj-'))
  const { client, made } = setup([script])
  const asked: any[] = []
  client.onRequest('session/request_permission', (p: any) => { asked.push(p); return { outcome: { outcome: 'selected', optionId: 'deny' } } })
  const s: any = await client.request('session/new', { cwd })
  const set: any = await client.request('_localcode/acceptEdits', { sessionId: s.sessionId, on: accept })
  expect(set).toEqual({ on: accept })
  expect(await client.request('_localcode/acceptEdits', { sessionId: s.sessionId })).toEqual({ on: accept })
  await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'go' }] })
  return { asked, confirms: made[0][0].confirms }
}

describe('accept edits over ACP', () => {
  it('lets a file change in the folder through without asking', async () => {
    const { asked, confirms } = await run(step({ tool: 'write_file', arguments: { path: 'src/a.ts', content: 'x' } }), true)
    expect(asked).toHaveLength(0)
    expect(confirms[0][0]).toBe(true)
  })

  it('still asks for a command, and for an edit when it is off', async () => {
    const cmd = await run(step({ tool: 'run_shell', arguments: { command: 'npm test' } }), true)
    expect(cmd.asked).toHaveLength(1)
    expect(cmd.confirms[0][0]).toBe(false)
    const off = await run(step({ tool: 'write_file', arguments: { path: 'a.ts', content: 'x' } }), false)
    expect(off.asked).toHaveLength(1)
  })

  it('refuses an unknown chat and a value that is not true or false', async () => {
    const { client } = setup()
    await expect(client.request('_localcode/acceptEdits', { sessionId: 'nope', on: true })).rejects.toBeTruthy()
    const s: any = await client.request('session/new', { cwd: mkdtempSync(join(tmpdir(), 'lc-acp-new-p2-')) })
    await expect(client.request('_localcode/acceptEdits', { sessionId: s.sessionId, on: 'yes' })).rejects.toMatchObject({ message: /true or false/ })
  })
})

describe('the connection test over ACP', () => {
  it('reports each server: whether it answers, its models and whether it has the chosen one', async () => {
    const real = globalThis.fetch
    globalThis.fetch = (async (input: any) => {
      const url = String(input)
      if (url.startsWith('http://off:1')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }, { name: 'x' }] }), { status: 200 })
      return new Response('{}', { status: 404 })
    }) as any
    try {
      ConfigManager.getInstance().setLLM({ provider: 'ollama', model: 'qwen3:8b', baseURL: 'http://on:2', servers: ['http://off:1'] })
      const { client } = setup()
      const r: any = await client.request('_localcode/server/test', {})
      expect(r.model).toBe('qwen3:8b')
      expect(r.servers.map((s: any) => [s.url, s.ok, s.models, s.hasModel])).toEqual([['http://on:2', true, 2, true], ['http://off:1', false, 0, false]])
    } finally {
      globalThis.fetch = real
      ConfigManager.getInstance().setLLM({ servers: undefined, baseURL: undefined })
    }
  })

  it('refuses a more servers value that is no address, with the reason', async () => {
    const { client } = setup()
    await expect(client.request('_localcode/settings/set', { id: 'servers', value: 'mac-mini' })).rejects.toMatchObject({ message: /not an address/ })
    const ok: any = await client.request('_localcode/settings/set', { id: 'servers', value: 'http://mac-mini.local:11434' })
    expect(ok.settings.find((s: any) => s.id === 'servers').value).toBe('http://mac-mini.local:11434')
    await client.request('_localcode/settings/set', { id: 'servers', value: '' })
  })
})

describe('advent gifts and subagents over ACP', () => {
  it('installs a gift only when the client says it asked, and never an unknown one', async () => {
    const { client } = setup()
    await expect(client.request('_localcode/advent/install', { gift: 'threads-two' })).rejects.toMatchObject({ message: /confirmed must be true/ })
    await expect(client.request('_localcode/advent/install', { gift: 'rm', confirmed: true })).rejects.toMatchObject({ message: /Unknown gift/ })
    expect(await client.request('_localcode/advent/install', { gift: 'threads-two', confirmed: true })).toMatchObject({ done: expect.stringMatching(/Two threads/) })
    expect(ConfigManager.getInstance().get().threads?.parallel).toBe(2)
  })

  it('lists the built-in subagents, saves one of yours and deletes it', async () => {
    const { client } = setup()
    const before: any = await client.request('_localcode/subagents/list', {})
    expect(before.agents.map((a: any) => a.name)).toEqual(expect.arrayContaining(['explore', 'general']))
    await client.request('_localcode/subagents/save', { name: 'docs', description: 'Writes docs', tools: 'all', prompt: 'Write the docs.' })
    const after: any = await client.request('_localcode/subagents/list', {})
    expect(after.agents.find((a: any) => a.name === 'docs')).toMatchObject({ tools: 'all', source: 'user' })
    await client.request('_localcode/subagents/delete', { name: 'docs' })
    const gone: any = await client.request('_localcode/subagents/list', {})
    expect(gone.agents.some((a: any) => a.name === 'docs')).toBe(false)
  })
})
