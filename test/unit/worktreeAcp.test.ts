import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeScript } from './fakeRuntime'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-wt-acp-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { loadChat } = await import('../../src/core/chatStore')
const { worktreesRoot } = await import('../../src/agent/worktree')

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

function setup(...perSession: FakeScript[][]) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  let n = 0
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => new ChatSession({ ...o, compactor: null, createRuntime: fakeRuntimes(...(perSession[n++] ?? [])).create }),
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: Update[] = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  return { client, updates }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-wt-acp-repo-'))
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
const notices = (u: Update[]) => u.filter((x) => x.update.sessionUpdate === 'agent_thought_chunk' || x.update.sessionUpdate === 'notice')
  .map((x) => x.update.title ?? x.update.content?.text)

describe('ACP worktree', () => {
  it('creates, reviews, merges and discards a branch for a chat', async () => {
    const r = repo()
    const { client, updates } = setup([{ steps: [['token', 'ok']] }])
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const s: any = await client.request('session/new', { cwd: r, mcpServers: [] })

    expect(await client.request('_localcode/worktree/status', { sessionId: s.sessionId })).toMatchObject({ available: true })
    const made: any = await client.request('_localcode/worktree/create', { sessionId: s.sessionId, name: 'Add a feature' })
    expect(made.worktree).toMatchObject({ branch: 'localcode/add-feature', base: 'main', exists: true, changed: 0, ahead: 0 })
    expect(same(made.worktree.project, r)).toBe(true)
    const path = made.worktree.path
    expect(path.toLowerCase().startsWith(worktreesRoot().toLowerCase())).toBe(true)
    // A new chat has its branch in the header, not as a line before its first message.
    expect(notices(updates).some((t) => /Working on branch/.test(t))).toBe(false)

    // The next turn runs in the worktree.
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'go' }] })
    // The stored chat and the list know where it works and where it belongs.
    expect(same(loadChat(s.sessionId)!.cwd, path)).toBe(true)
    const list: any[] = await client.request('_localcode/chats/list')
    expect(list.find((c) => c.id === s.sessionId).worktree).toMatchObject({ branch: 'localcode/add-feature', base: 'main' })
    expect(same(list.find((c) => c.id === s.sessionId).worktree.project, r)).toBe(true)

    writeFileSync(join(path, 'feature.txt'), 'feature\n')
    const review: any = await client.request('_localcode/worktree/review', { sessionId: s.sessionId })
    expect(review.files).toEqual([{ path: 'feature.txt', status: 'added', added: 1, removed: 0 }])
    expect(review.diff).toContain('+feature')

    const merged: any = await client.request('_localcode/worktree/merge', { sessionId: s.sessionId })
    expect(merged).toMatchObject({ merged: true, message: 'Merged localcode/add-feature into main.' })
    expect(readFileSync(join(r, 'feature.txt'), 'utf-8')).toBe('feature\n')

    const gone: any = await client.request('_localcode/worktree/discard', { sessionId: s.sessionId })
    expect(gone).toMatchObject({ available: true })
    expect(gone.worktree).toBeUndefined()
    expect(same(gone.cwd, r)).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(git(r, 'branch', '--list', 'localcode/*')).toBe('')
    expect(same(loadChat(s.sessionId)!.cwd, r)).toBe(true)
    expect(notices(updates).some((t) => /Discarded branch localcode\/add-feature/.test(t))).toBe(true)
  }, 30_000)

  it('keeps the branch and moves the chat back', async () => {
    const r = repo()
    const { client } = setup()
    const s: any = await client.request('session/new', { cwd: r, mcpServers: [] })
    const made: any = await client.request('_localcode/worktree/create', { sessionId: s.sessionId })
    expect(made.worktree.branch).toBe('localcode/chat')
    writeFileSync(join(made.worktree.path, 'x.txt'), 'x\n')
    await client.request('_localcode/worktree/keep', { sessionId: s.sessionId })
    expect(git(r, 'show', 'localcode/chat:x.txt')).toBe('x')
    expect(existsSync(made.worktree.path)).toBe(false)
    expect(same(loadChat(s.sessionId)!.cwd, r)).toBe(true)
  }, 30_000)

  it('says so in a chat that has a conversation, and reports a conflict without merging', async () => {
    const r = repo()
    const { client, updates } = setup([{ steps: [['token', 'ok']] }])
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const s: any = await client.request('session/new', { cwd: r, mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'look around' }] })
    const made: any = await client.request('_localcode/worktree/create', { sessionId: s.sessionId, name: 'clash' })
    expect(notices(updates).some((t) => /Working on branch localcode.clash in a separate folder/.test(t))).toBe(true)
    writeFileSync(join(made.worktree.path, 'a.txt'), 'branch\n')
    writeFileSync(join(r, 'a.txt'), 'main\n')
    git(r, 'commit', '-q', '-am', 'main')
    const res: any = await client.request('_localcode/worktree/merge', { sessionId: s.sessionId })
    expect(res).toMatchObject({ merged: false, conflicts: ['a.txt'] })
    expect(readFileSync(join(r, 'a.txt'), 'utf-8')).toBe('main\n')
    expect(res.worktree.ahead).toBe(1)
  }, 30_000)

  it('is not offered outside a git repository, in a quick chat or with another agent', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'lc-wt-acp-plain-'))
    const { client } = setup()
    const s: any = await client.request('session/new', { cwd: plain, mcpServers: [] })
    expect(await client.request('_localcode/worktree/status', { sessionId: s.sessionId }))
      .toMatchObject({ available: false, reason: 'This folder is not a git repository.' })
    await expect(client.request('_localcode/worktree/create', { sessionId: s.sessionId })).rejects.toMatchObject({ message: 'This folder is not a git repository.' })
    expect(await client.request('_localcode/worktree/status', { cwd: plain })).toMatchObject({ available: false })

    const q: any = await client.request('session/new', { mcpServers: [], _meta: { localcode: { kind: 'chat' } } })
    await expect(client.request('_localcode/worktree/create', { sessionId: q.sessionId })).rejects.toMatchObject({ message: /no folder/ })

    expect(await client.request('_localcode/worktree/status', { sessionId: 'a_abcdefghijkl' }))
      .toEqual({ available: false, reason: 'A separate branch works in LocalCode chats only.', cwd: '' })
    await expect(client.request('_localcode/worktree/create', { sessionId: 'a_abcdefghijkl' })).rejects.toMatchObject({ message: /LocalCode chats only/ })
    await expect(client.request('_localcode/worktree/merge', { sessionId: s.sessionId })).rejects.toMatchObject({ message: /does not work on a separate branch/ })
    await expect(client.request('_localcode/worktree/status', { cwd: 'relative/path' })).rejects.toMatchObject({ message: /absolute/ })
  })

  it('waits for a running turn', async () => {
    const r = repo()
    const { client } = setup([{ steps: [['hang']] }])
    const s: any = await client.request('session/new', { cwd: r, mcpServers: [] })
    void client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'long' }] }).catch(() => undefined)
    await new Promise((res) => setTimeout(res, 30))
    await expect(client.request('_localcode/worktree/create', { sessionId: s.sessionId })).rejects.toMatchObject({ message: 'Wait until the turn ends.' })
    expect(git(r, 'branch', '--list', 'localcode/*')).toBe('')
  })
})
