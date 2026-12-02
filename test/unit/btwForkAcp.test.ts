import { describe, it, expect, afterEach, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeScript } from './fakeRuntime'

// git is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-btwfork-acp-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { loadChat } = await import('../../src/core/chatStore')
const { newAgentChatId } = await import('../../src/acp/agentChats')
const { findWorktree, discardWorktree } = await import('../../src/agent/worktree')
type Message = import('../../src/shared/types').Message
type BtwAsker = import('../../src/core/btw').BtwAsker

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

/** A fake model for side questions: answers with `reply(messages)`, in two pieces. */
function fakeAsker(reply: (m: Message[]) => string, opts: { gate?: Promise<void> } = {}) {
  const asked: Message[][] = []
  const asker: BtwAsker = async (messages, onText, signal) => {
    asked.push(messages)
    const text = reply(messages)
    const half = text.slice(0, Math.ceil(text.length / 2))
    onText(half)
    if (opts.gate) await Promise.race([opts.gate, new Promise((r) => signal.addEventListener('abort', r, { once: true }))])
    if (signal.aborted) throw new Error('aborted')
    onText(text)
    return text
  }
  return { asker, asked }
}

function setup(scripts: FakeScript[] = [], asker?: BtwAsker) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => new ChatSession({ ...o, compactor: null, createRuntime: fakeRuntimes(...scripts).create }),
    btwAsker: asker ? () => asker : undefined,
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: Update[] = []
  const btwUpdates: any[] = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  client.onNotification('_localcode/btw/update', (p: any) => btwUpdates.push(p))
  return { client, updates, btwUpdates }
}

const say = (text: string): FakeScript => ({ steps: [['token', text]] })
const prompt = (client: InstanceType<typeof RpcPeer>, sessionId: string, text: string) =>
  client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })

describe('_localcode/btw', () => {
  it('answers from the chat, streams, and keeps nothing in the chat', async () => {
    const { asker, asked } = fakeAsker(() => 'It is 42.')
    const { client, btwUpdates } = setup([say('The answer is 42')], asker)
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await prompt(client, s.sessionId, 'what is the answer?')
    const before = loadChat(s.sessionId)!

    const r: any = await client.request('_localcode/btw', { sessionId: s.sessionId, question: 'what number?', id: 'q1' })
    expect(r).toEqual({ id: 'q1', question: 'what number?', answer: 'It is 42.' })
    // The model saw the conversation and the question.
    const sent = asked[0].map((m) => m.content).join('\n')
    expect(sent).toContain('what is the answer?')
    expect(sent).toContain('The answer is 42')
    expect(sent).toContain('what number?')
    expect(btwUpdates.length).toBeGreaterThan(0)
    expect(btwUpdates.every((u) => u.sessionId === s.sessionId && u.id === 'q1')).toBe(true)

    // Not in the chat: the next request does not see it, a reload does not show it.
    const after = loadChat(s.sessionId)!
    expect(after.history).toEqual(before.history)
    expect(after.transcript).toEqual(before.transcript)
    expect(JSON.stringify(after)).not.toContain('what number?')
  })

  it('lets a follow-up see the earlier side question; lists them', async () => {
    const { asker, asked } = fakeAsker((m) => `answer ${m.length}`)
    const { client } = setup([], asker)
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await client.request('_localcode/btw', { sessionId: s.sessionId, question: 'first?' })
    await client.request('_localcode/btw', { sessionId: s.sessionId, question: 'and then?' })
    expect(asked[1].map((m) => m.content).join('\n')).toContain('first?')
    const list: any = await client.request('_localcode/btw/list', { sessionId: s.sessionId })
    expect(list.items.map((x: any) => x.question)).toEqual(['first?', 'and then?'])
  })

  it('stops on cancel; a new side question stops the one still coming', async () => {
    let open!: () => void
    const gate = new Promise<void>((r) => { open = r })
    const { asker } = fakeAsker(() => 'slow answer', { gate })
    const { client } = setup([], asker)
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    const pending = client.request('_localcode/btw', { sessionId: s.sessionId, question: 'slow?', id: 'a' })
    await new Promise((r) => setTimeout(r, 20))
    const second = client.request('_localcode/btw', { sessionId: s.sessionId, question: 'again?', id: 'b' })
    expect(await pending).toMatchObject({ id: 'a', cancelled: true, answer: '' })
    // A cancel names the one it means: an old id does not stop the new one.
    await client.request('_localcode/btw/cancel', { sessionId: s.sessionId, id: 'a' })
    await new Promise((r) => setTimeout(r, 20))
    await client.request('_localcode/btw/cancel', { sessionId: s.sessionId })
    expect(await second).toMatchObject({ id: 'b', cancelled: true })
    open()
    const list: any = await client.request('_localcode/btw/list', { sessionId: s.sessionId })
    expect(list.items).toEqual([])
  })

  it('refuses agent chats, empty questions and bad ids; a model failure is an error', async () => {
    const failing: BtwAsker = async () => { throw new Error('connection refused') }
    const { client } = setup([], failing)
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await expect(client.request('_localcode/btw', { sessionId: newAgentChatId(), question: 'x' })).rejects.toMatchObject({ message: /LocalCode chats only/ })
    await expect(client.request('_localcode/btw', { sessionId: s.sessionId, question: '  ' })).rejects.toMatchObject({ message: /question is required/ })
    await expect(client.request('_localcode/btw', { sessionId: s.sessionId, question: 'x', id: '../x' })).rejects.toMatchObject({ message: /id takes/ })
    await expect(client.request('_localcode/btw', { sessionId: 'c_nonexistent00', question: 'x' })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/btw', { sessionId: s.sessionId, question: 'x' })).rejects.toMatchObject({ message: /could not answer: connection refused/ })
  })

  it('answers "/btw" sent as a prompt as message chunks the chat does not keep', async () => {
    const { asker } = fakeAsker(() => 'Side answer.')
    const { client, updates } = setup([say('main answer')], asker)
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await prompt(client, s.sessionId, 'hello')
    const r: any = await prompt(client, s.sessionId, '/btw quick one?')
    expect(r.stopReason).toBe('end_turn')
    const chunks = updates.filter((u) => u.update.sessionUpdate === 'agent_message_chunk').map((u) => u.update.content.text).join('')
    expect(chunks).toContain('Side answer.')
    expect(JSON.stringify(loadChat(s.sessionId))).not.toContain('quick one')
    expect(JSON.stringify(loadChat(s.sessionId))).not.toContain('Side answer')
  })

  it('offers /btw and /fork in the command menu, in a chat too', async () => {
    const { client, updates } = setup()
    const chat: any = await client.request('session/new', { _meta: { localcode: { kind: 'chat' } } })
    await new Promise((r) => setTimeout(r, 20))
    const cmds = updates.find((u) => u.sessionId === chat.sessionId && u.update.sessionUpdate === 'available_commands_update')
    expect(cmds?.update.availableCommands.map((c: any) => c.name)).toEqual(expect.arrayContaining(['btw', 'fork']))
  })
})

describe('_localcode/chats/fork', () => {
  it('copies the chat into a new one; the original stays', async () => {
    const { client } = setup([say('A1'), say('A2')])
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await prompt(client, s.sessionId, 'one')
    await prompt(client, s.sessionId, 'two')
    const original = loadChat(s.sessionId)!

    const f: any = await client.request('_localcode/chats/fork', { sessionId: s.sessionId })
    expect(f.id).not.toBe(s.sessionId)
    expect(f.title).toBe('one (fork)')
    const fork = loadChat(f.id)!
    expect(fork.history).toEqual(original.history)
    expect(fork.transcript.filter((e) => e.kind === 'user').map((e: any) => e.text)).toEqual(['one', 'two'])
    expect(fork.transcript.at(-1)).toEqual({ kind: 'notice', text: 'Forked from "one".' })
    expect(loadChat(s.sessionId)!.transcript).toEqual(original.transcript)

    // It opens and goes on by itself; the original does not change.
    await client.request('session/load', { sessionId: f.id, cwd: tmpdir() })
    await prompt(client, f.id, 'three')
    // (Each session's fake model starts its script from the top.)
    expect(loadChat(f.id)!.history.map((m) => m.content)).toEqual(['one', 'A1', 'two', 'A2', 'three', 'A1'])
    expect(loadChat(s.sessionId)!.history).toHaveLength(4)
    const list: any[] = await client.request('_localcode/chats/list', {})
    expect(list.map((c) => c.id)).toEqual(expect.arrayContaining([s.sessionId, f.id]))
  })

  it('forks up to one of your messages and its answer, also a saved chat that is not open', async () => {
    const { client } = setup([say('A1'), say('A2')])
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await prompt(client, s.sessionId, 'one')
    await prompt(client, s.sessionId, 'two')
    const second = setup()
    const f: any = await second.client.request('_localcode/chats/fork', { sessionId: s.sessionId, turn: 0 })
    const fork = loadChat(f.id)!
    expect(fork.history.map((m) => m.content)).toEqual(['one', 'A1'])
    expect(fork.transcript.filter((e) => e.kind === 'user')).toHaveLength(1)
  })

  it('refuses agent chats and bad turns; while a turn runs it copies what is finished', async () => {
    const { client } = setup([say('A1'), { steps: [['hang']] }])
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await expect(client.request('_localcode/chats/fork', { sessionId: newAgentChatId() })).rejects.toMatchObject({ message: /other agents/ })
    await expect(client.request('_localcode/chats/fork', { sessionId: s.sessionId })).rejects.toMatchObject({ message: /nothing to fork/ })
    await prompt(client, s.sessionId, 'one')
    await expect(client.request('_localcode/chats/fork', { sessionId: s.sessionId, turn: 5 })).rejects.toMatchObject({ message: /no message 6/ })
    await expect(client.request('_localcode/chats/fork', { sessionId: s.sessionId, turn: 1.5 })).rejects.toMatchObject({ message: /turn must be/ })
    await expect(client.request('_localcode/chats/fork', { sessionId: 'c_doesnotexist' })).rejects.toMatchObject({ code: -32002 })
    void prompt(client, s.sessionId, 'two')
    await new Promise((r) => setTimeout(r, 30))
    const whole: any = await client.request('_localcode/chats/fork', { sessionId: s.sessionId })
    const copy = loadChat(whole.id)!
    expect(copy.history.map((m) => m.content)).toEqual(['one', 'A1'])
    expect(copy.transcript.filter((e) => e.kind === 'user').map((e: any) => e.text)).toEqual(['one'])
    expect(copy.transcript.at(-1)).toMatchObject({ kind: 'notice', text: 'The turn still running stays in the original.' })
    await expect(client.request('_localcode/chats/fork', { sessionId: s.sessionId, turn: 1 })).rejects.toMatchObject({ message: /still being answered/ })
    // The original's turn goes on untouched.
    const live = await client.request<any[]>('_localcode/chats/list', {})
    expect(live.find((c) => c.id === s.sessionId)).toBeTruthy()
    const f: any = await client.request('_localcode/chats/fork', { sessionId: s.sessionId, turn: 0 })
    expect(loadChat(f.id)!.history.map((m) => m.content)).toEqual(['one', 'A1'])
    void client.request('session/cancel', { sessionId: s.sessionId }).catch(() => {})
  })

  it('"/fork" sent as a prompt makes the fork and says so in the chat', async () => {
    const { client, updates } = setup([say('A1')])
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await prompt(client, s.sessionId, 'one')
    const known = new Set((await client.request<any[]>('_localcode/chats/list', {})).map((c) => c.id))
    await prompt(client, s.sessionId, '/branch')
    const text = updates.filter((u) => u.update.sessionUpdate === 'agent_message_chunk').map((u) => u.update.content.text).join('')
    expect(text).toContain('Forked into a new chat: one (fork).')
    const forks = (await client.request<any[]>('_localcode/chats/list', {})).filter((c) => !known.has(c.id))
    expect(forks.map((c) => c.title)).toEqual(['one (fork)'])
    // The fork does not hold the reply about itself.
    expect(JSON.stringify(loadChat(forks[0].id))).not.toContain('Forked into a new chat')
  })
})

// ── a chat on a branch of its own ────────────────────────────────────────────

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-fork-acp-repo-'))
  git(dir, 'init', '-q', '-b', 'main')
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(dir, 'config', k, v)
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}
// Links resolved: on macOS the temp folder /var is /private/var, which git reports.
const { canonical: canonicalPath } = await import('../../src/agent/worktree')
const same = (a: string, b: string) => canonicalPath(a).toLowerCase() === canonicalPath(b).toLowerCase()

describe('fork of a chat with a worktree', () => {
  it('works in the project folder by default, or on a new branch of its own', async () => {
    const r = repo()
    const { client } = setup([say('A1')])
    const s: any = await client.request('session/new', { cwd: r })
    const made: any = await client.request('_localcode/worktree/create', { sessionId: s.sessionId, name: 'feature' })
    writeFileSync(join(made.worktree.path, 'a.txt'), 'changed\n')
    await prompt(client, s.sessionId, 'one')

    const plain: any = await client.request('_localcode/chats/fork', { sessionId: s.sessionId })
    expect(same(plain.cwd, r)).toBe(true)
    expect(plain.worktree).toBeUndefined()
    expect(loadChat(plain.id)!.transcript.at(-1)).toMatchObject({ kind: 'notice', text: expect.stringContaining('works in your project folder') })

    const own: any = await client.request('_localcode/chats/fork', { sessionId: s.sessionId, worktree: true })
    expect(own.worktree).toMatchObject({ branch: 'localcode/one-fork', base: 'main' })
    expect(same(own.worktree.project, r)).toBe(true)
    expect(readFileSync(join(own.cwd, 'a.txt'), 'utf8')).toBe('changed\n')
    // The original keeps its own worktree.
    expect(same(findWorktree(loadChat(s.sessionId)!.cwd)!.path, made.worktree.path)).toBe(true)
    expect(existsSync(made.worktree.path)).toBe(true)

    await discardWorktree(findWorktree(own.cwd)!)
    await discardWorktree(findWorktree(made.worktree.path)!)
  })

  it('refuses a worktree for a fork of a chat without one', async () => {
    const { client } = setup([say('A1')])
    const s: any = await client.request('session/new', { cwd: tmpdir() })
    await prompt(client, s.sessionId, 'one')
    await expect(client.request('_localcode/chats/fork', { sessionId: s.sessionId, worktree: true })).rejects.toMatchObject({ message: /does not work on a separate branch/ })
  })
})
