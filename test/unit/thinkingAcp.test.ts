import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

// A chat's thinking setting: kept and saved by ChatSession, handed to each run, and offered
// to ACP clients as a session config option (category thought_level) for models that can
// be told. The model server is a fake Ollama; the runs are fake runtimes.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-think-acp-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { loadChat, saveChat } = await import('../../src/core/chatStore')
const { ConfigManager } = await import('../../src/config/ConfigManager')
import type { ChatEvent } from '../../src/core/events'

// What /api/show says per model: thinking on/off, levels, or nothing.
const SHOW: Record<string, unknown> = {
  'qwen3:8b': { capabilities: ['completion', 'thinking'], thinking: { values: [true, false] } },
  'gpt-oss:20b': { capabilities: ['completion', 'thinking'], thinking: { values: ['low', 'medium', 'high'] } },
  'llama3:8b': { capabilities: ['completion', 'tools'] },
}
let ollama: Server
let base = ''
beforeAll(async () => {
  ollama = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.url === '/api/show') {
        const model = JSON.parse(body || '{}').model
        res.writeHead(SHOW[model] ? 200 : 404, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify(SHOW[model] ?? { error: 'not found' }))
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ models: Object.keys(SHOW).map((name) => ({ name })) }))
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => ollama.close(() => r())))

const useModel = (model: string, thinking?: 'auto' | 'on' | 'off') =>
  ConfigManager.getInstance().setLLM({ provider: 'ollama', baseURL: base, model, thinking, modeModels: {} })

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }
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
  const updates: Update[] = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  return { client, updates, made }
}

const until = async (ok: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}
const optionUpdates = (updates: Update[], id: string) =>
  updates.filter((u) => u.sessionId === id && u.update.sessionUpdate === 'config_option_update').map((u) => u.update.configOptions)

describe('ChatSession: thinking per chat', () => {
  it('hands its setting to each run and keeps it with the chat', async () => {
    const fakes = fakeRuntimes({ steps: [['token', 'a']] }, { steps: [['token', 'b']] })
    const s = new ChatSession({ cwd: process.cwd(), createRuntime: fakes.create, persist: false })
    await s.prompt('one')
    expect(fakes.made[0].runs[0].thinking).toBeUndefined()
    s.setThinking('off')
    await s.prompt('two')
    expect(fakes.made[1].runs[0].thinking).toBe('off')
    expect(s.toStored().thinking).toBe('off')
    const back = new ChatSession({ stored: s.toStored(), persist: false })
    expect(back.thinking).toBe('off')
    // A broken file never sends something made up.
    const odd = new ChatSession({ stored: { ...s.toStored(), thinking: 'max' as any }, persist: false })
    expect(odd.thinking).toBeUndefined()
  })

  it('never shows an empty thought (thinking off), and keeps a real one', async () => {
    const fakes = fakeRuntimes(
      { steps: [['token', '<think>\n\n</think>\n\nHello']] },
      { steps: [['token', '<think>\n'], ['token', '\n'], ['token', ' Look'], ['token', ' here</think>Done']] },
    )
    const s = new ChatSession({ cwd: process.cwd(), createRuntime: fakes.create, persist: false })
    const events: ChatEvent[] = []
    s.on('event', (e: ChatEvent) => events.push(e))
    await s.prompt('one')
    expect(events.filter((e) => e.kind === 'thought')).toEqual([])
    expect(events.filter((e) => e.kind === 'text').map((e: any) => e.delta).join('')).toContain('Hello')
    events.length = 0
    await s.prompt('two')
    expect(events.filter((e) => e.kind === 'thought').map((e: any) => e.delta).join('')).toBe('Look here')
  })
})

describe('ACP: thinking as a session config option', () => {
  it('offers it for a model that can think, and sets it for that chat only', async () => {
    useModel('qwen3:8b')
    const { client, updates, made } = setup([{ steps: [['token', 'ok']] }], [])
    const a: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await until(() => optionUpdates(updates, a.sessionId).length > 0 || !!a.configOptions)
    const opts = a.configOptions ?? optionUpdates(updates, a.sessionId)[0]
    expect(opts).toEqual([expect.objectContaining({
      id: 'thinking', category: 'thought_level', type: 'select', currentValue: 'auto',
      options: [expect.objectContaining({ value: 'auto' }), expect.objectContaining({ value: 'on' }), expect.objectContaining({ value: 'off' })],
    })])
    // Known now: the next session gets it right in its answer.
    const b: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    expect(b.configOptions?.[0]?.currentValue).toBe('auto')

    const r: any = await client.request('session/set_config_option', { sessionId: a.sessionId, configId: 'thinking', value: 'off' })
    expect(r.configOptions[0].currentValue).toBe('off')
    await client.request('session/prompt', { sessionId: a.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    expect(made[0][0].runs[0].thinking).toBe('off')
    // The other chat keeps the default.
    const again: any = await client.request('session/set_config_option', { sessionId: b.sessionId, configId: 'thinking', value: 'auto' })
    expect(again.configOptions[0].currentValue).toBe('auto')
    expect(loadChat(a.sessionId)?.thinking).toBe('off')
  })

  it('refuses what the model does not take, unknown options and other agents', async () => {
    useModel('gpt-oss:20b')
    const { client } = setup([])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const set = (value: unknown, configId = 'thinking', sessionId = s.sessionId) =>
      client.request('session/set_config_option', { sessionId, configId, value })
    await expect(set('off')).rejects.toMatchObject({ code: -32602, message: 'thinking takes one of: auto, low, medium, high' })
    await expect(set('high', 'speed')).rejects.toMatchObject({ code: -32602 })
    await expect(set(42)).rejects.toMatchObject({ code: -32602 })
    await expect(set('high', 'thinking', 'c_nosuchchat0')).rejects.toMatchObject({ code: -32002 })
    expect(((await set('high')) as any).configOptions[0].currentValue).toBe('high')
  })

  it('a model that can not be told has no option; switching models updates every chat', async () => {
    useModel('llama3:8b')
    const { client, updates } = setup([])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await new Promise((r) => setTimeout(r, 100))
    expect(s.configOptions ?? []).toEqual([])
    expect(optionUpdates(updates, s.sessionId)).toEqual([])
    await expect(client.request('session/set_config_option', { sessionId: s.sessionId, configId: 'thinking', value: 'on' }))
      .rejects.toMatchObject({ code: -32602, message: 'This model can not be told to think or not.' })

    await client.request('_localcode/models/set', { model: 'qwen3:8b' })
    await until(() => optionUpdates(updates, s.sessionId).length === 1)
    expect(optionUpdates(updates, s.sessionId)[0][0].options.map((o: any) => o.value)).toEqual(['auto', 'on', 'off'])
    await client.request('_localcode/models/set', { model: 'llama3:8b' })
    await until(() => optionUpdates(updates, s.sessionId).length === 2)
    expect(optionUpdates(updates, s.sessionId)[1]).toEqual([])
  })

  it('the default from the settings shows until the chat picks its own, and a reload sends it again', async () => {
    useModel('qwen3:8b', 'off')
    const { client, updates } = setup([])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await until(() => !!s.configOptions || optionUpdates(updates, s.sessionId).length > 0)
    expect((s.configOptions ?? optionUpdates(updates, s.sessionId)[0])[0].currentValue).toBe('off')
    await client.request('session/set_config_option', { sessionId: s.sessionId, configId: 'thinking', value: 'on' })
    const stored = loadChat(s.sessionId)
    if (stored) saveChat({ ...stored, thinking: 'on' })
    updates.length = 0
    await client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd(), mcpServers: [] })
    await until(() => optionUpdates(updates, s.sessionId).length > 0)
    expect(optionUpdates(updates, s.sessionId)[0][0].currentValue).toBe('on')
    await client.request('_localcode/settings/set', { id: 'thinking', value: 'auto' })
    expect(ConfigManager.getInstance().get().llm.thinking).toBe('auto')
  })
})
