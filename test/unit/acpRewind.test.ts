import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeScript } from './fakeRuntime'

// ConfigManager fixes its directory at import time, so the home must be set first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-acp-rewind-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { checkpoints } = await import('../../src/agent/checkpoints')
const { newAgentChatId } = await import('../../src/acp/agentChats')

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

function setup(...scripts: FakeScript[]) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => new ChatSession({ ...o, compactor: null, createRuntime: fakeRuntimes(...scripts).create }),
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: Update[] = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  return { client, updates }
}

/** What the file tools of one run would do, for chat `owner`. */
async function agentWrites(owner: string, file: string, content: string | null) {
  checkpoints.beginTask(owner)
  await checkpoints.record(file, owner)
  if (content === null) rmSync(file, { force: true })
  else writeFileSync(file, content)
  checkpoints.settle(owner)
}

const say = (text: string): FakeScript => ({ steps: [['token', text]] })
const prompt = (client: InstanceType<typeof RpcPeer>, sessionId: string, text: string) =>
  client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })

describe('_localcode/rewind', () => {
  it('previews, then takes the chat and the files back to before a message', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'lc-acp-rw-'))
    const file = join(cwd, 'a.txt')
    writeFileSync(file, 'a0')
    const { client } = setup(say('one done'), say('two done'))
    const s: any = await client.request('session/new', { cwd })
    await prompt(client, s.sessionId, 'one')
    await agentWrites(s.sessionId, file, 'a1')
    await prompt(client, s.sessionId, 'two')
    await agentWrites(s.sessionId, file, 'a2')

    const preview: any = await client.request('_localcode/rewind', { sessionId: s.sessionId, turn: 1, mode: 'all', dryRun: true })
    expect(preview).toEqual({ turn: 1, text: 'two', tracked: true, incomplete: false, files: [{ path: 'a.txt', action: 'restore', changed: false }] })
    expect(readFileSync(file, 'utf8')).toBe('a2')

    const r: any = await client.request('_localcode/rewind', { sessionId: s.sessionId, turn: 1, mode: 'all' })
    expect(r).toMatchObject({ turn: 1, text: 'two', mode: 'all', files: [{ path: 'a.txt', outcome: 'restored' }] })
    expect(readFileSync(file, 'utf8')).toBe('a1')

    // Opened again, the chat ends before "two"; each of your messages carries its number.
    const second = setup()
    await second.client.request('session/load', { sessionId: s.sessionId, cwd })
    const users = second.updates.filter((u) => u.update.sessionUpdate === 'user_message_chunk')
    expect(users.map((u) => [u.update.content.text, u.update._meta?.localcode?.turn])).toEqual([['one', 0]])
  })

  it('keeps files you changed since unless overwrite', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'lc-acp-rw-'))
    const file = join(cwd, 'a.txt')
    writeFileSync(file, 'a0')
    const { client } = setup(say('ok'))
    const s: any = await client.request('session/new', { cwd })
    await prompt(client, s.sessionId, 'change it')
    await agentWrites(s.sessionId, file, 'a1')
    writeFileSync(file, 'yours')

    const preview: any = await client.request('_localcode/rewind', { sessionId: s.sessionId, turn: 0, dryRun: true })
    expect(preview.files).toEqual([{ path: 'a.txt', action: 'restore', changed: true }])
    const kept: any = await client.request('_localcode/rewind', { sessionId: s.sessionId, turn: 0, mode: 'files' })
    expect(kept.files).toEqual([{ path: 'a.txt', outcome: 'kept' }])
    expect(readFileSync(file, 'utf8')).toBe('yours')
  })

  it('overwrite takes your changes back too', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'lc-acp-rw-'))
    const file = join(cwd, 'a.txt')
    writeFileSync(file, 'a0')
    const { client } = setup(say('ok'))
    const s: any = await client.request('session/new', { cwd })
    await prompt(client, s.sessionId, 'change it')
    await agentWrites(s.sessionId, file, 'a1')
    writeFileSync(file, 'yours')
    const r: any = await client.request('_localcode/rewind', { sessionId: s.sessionId, turn: 0, mode: 'files', overwrite: true })
    expect(r.files).toEqual([{ path: 'a.txt', outcome: 'restored' }])
    expect(readFileSync(file, 'utf8')).toBe('a0')
  })

  it('refuses bad requests, and chats with other agents', async () => {
    const { client } = setup(say('ok'))
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    await prompt(client, s.sessionId, 'hi')
    const bad = { code: -32602 }
    await expect(client.request('_localcode/rewind', { sessionId: s.sessionId, turn: 0, mode: 'everything' })).rejects.toMatchObject(bad)
    await expect(client.request('_localcode/rewind', { sessionId: s.sessionId, turn: -1 })).rejects.toMatchObject(bad)
    await expect(client.request('_localcode/rewind', { sessionId: s.sessionId, turn: '0' })).rejects.toMatchObject(bad)
    await expect(client.request('_localcode/rewind', { sessionId: s.sessionId, turn: 3 })).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/no message 4/) })
    await expect(client.request('_localcode/rewind', { sessionId: newAgentChatId(), turn: 0 })).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/other agents/) })
    await expect(client.request('_localcode/rewind', { sessionId: 'c_nothere00000', turn: 0 })).rejects.toBeTruthy()
  })

  it('refuses while a turn runs', async () => {
    const { client } = setup({ steps: [['hang']] })
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    void prompt(client, s.sessionId, 'slow')
    await new Promise((r) => setTimeout(r, 30))
    await expect(client.request('_localcode/rewind', { sessionId: s.sessionId, turn: 0 })).rejects.toMatchObject({ message: expect.stringMatching(/Stop the running task/) })
    client.notify('session/cancel', { sessionId: s.sessionId })
  })
})
