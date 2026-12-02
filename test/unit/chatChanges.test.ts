import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeScript } from './fakeRuntime'

// ConfigManager fixes its directory at import time, so the home must be set first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-changes-'))
const { chatChanges, revertChange, commentsMessage, summarize, ChangesError, MAX_DIFF_BYTES } = await import('../../src/agent/chatChanges')
const { checkpoints } = await import('../../src/agent/checkpoints')
const { fileHistory } = await import('../../src/agent/fileHistory')
const { createWorktree, discardWorktree, findWorktree } = await import('../../src/agent/worktree')
const { diffCommand, changesLines, parseTarget, pendingComments } = await import('../../src/hooks/diffCommand')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { newAgentChatId } = await import('../../src/acp/agentChats')

let ownerSeq = 0
const newOwner = () => `c_${String(++ownerSeq).padStart(12, '0')}`
const folder = () => mkdtempSync(join(tmpdir(), 'lc-changes-cwd-'))

/** What the file tools of one turn would do for chat `owner`. */
async function agentWrites(owner: string, files: Array<[string, string | null]>) {
  checkpoints.beginTask(owner)
  for (const [file, content] of files) {
    await checkpoints.record(file, owner)
    if (content === null) rmSync(file, { force: true })
    else { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content) }
    checkpoints.settle(owner)
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-changes-repo-'))
  git(dir, 'init', '-q', '-b', 'main')
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(dir, 'config', k, v)
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
  writeFileSync(join(dir, 'gone.txt'), 'bye\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}

/** Twenty lines, so two changes far apart stay two hunks. */
const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'

describe('what the agent changed in a chat', () => {
  it('lists added, changed and deleted files with their hunks and counts; untouched ones not at all', async () => {
    const cwd = folder()
    const owner = newOwner()
    writeFileSync(join(cwd, 'a.txt'), 'one\ntwo\n')
    writeFileSync(join(cwd, 'old.txt'), 'old\n')
    writeFileSync(join(cwd, 'same.txt'), 'same\n')
    await agentWrites(owner, [[join(cwd, 'a.txt'), 'one\nTWO\n'], [join(cwd, 'src', 'new.ts'), 'export const x = 1\n']])
    await agentWrites(owner, [[join(cwd, 'old.txt'), null], [join(cwd, 'same.txt'), 'other\n']])
    // Back to how it was: no change to show.
    writeFileSync(join(cwd, 'same.txt'), 'same\n')
    fileHistory.reset()

    const c = await chatChanges(owner, cwd)
    expect(c.source).toBe('chat')
    expect(c.files.map((f) => [f.path, f.status, f.added, f.removed])).toEqual([
      ['a.txt', 'modified', 1, 1],
      ['old.txt', 'deleted', 0, 1],
      ['src/new.ts', 'added', 1, 0],
    ])
    expect(c.files[0].hunks).toHaveLength(1)
    expect(c.files[0].hunks[0]).toMatchObject({ oldStart: 2, newStart: 2, oldLines: ['two'], newLines: ['TWO'] })
    expect(c.files[0].hash).toMatch(/^[0-9a-f]{64}$/)
    expect(c.files[1].hash).toBe('none')
    expect(summarize(c)).toEqual({ files: 3, added: 2, removed: 2 })
  })

  it('has nothing for a chat without checkpoints, or an id that is no chat id', async () => {
    expect((await chatChanges(newOwner(), folder())).files).toEqual([])
    expect((await chatChanges('../../etc', folder())).files).toEqual([])
    expect((await chatChanges(undefined, folder())).files).toEqual([])
  })

  it('reverts a whole file: changed content back, a new file away, a deleted one back', async () => {
    const cwd = folder()
    const owner = newOwner()
    writeFileSync(join(cwd, 'a.txt'), 'a0\n')
    writeFileSync(join(cwd, 'b.txt'), 'b0\n')
    await agentWrites(owner, [[join(cwd, 'a.txt'), 'a1\n'], [join(cwd, 'n.txt'), 'new\n'], [join(cwd, 'b.txt'), null]])
    const c = await chatChanges(owner, cwd)
    const hash = (p: string) => c.files.find((f) => f.path === p)!.hash

    expect(await revertChange(owner, cwd, { path: 'a.txt', hash: hash('a.txt') })).toEqual({ path: 'a.txt', what: 'file', action: 'restored' })
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n')
    expect(await revertChange(owner, cwd, { path: 'n.txt', hash: hash('n.txt') })).toMatchObject({ action: 'removed' })
    expect(existsSync(join(cwd, 'n.txt'))).toBe(false)
    expect(await revertChange(owner, cwd, { path: 'b.txt', hash: 'none' })).toMatchObject({ action: 'restored' })
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b0\n')
    expect((await chatChanges(owner, cwd)).files).toEqual([])
  })

  it('reverts one hunk and keeps the others; a later rewind does not take the revert for your change', async () => {
    const cwd = folder()
    const owner = newOwner()
    const file = join(cwd, 'l.txt')
    writeFileSync(file, LINES)
    await agentWrites(owner, [[file, LINES.replace('line 2\n', 'LINE 2\n').replace('line 18\n', 'LINE 18\n')]])
    const c = await chatChanges(owner, cwd)
    expect(c.files[0].hunks).toHaveLength(2)
    expect(c.files[0].hunkRevert).toBe(true)

    expect(await revertChange(owner, cwd, { path: 'l.txt', hash: c.files[0].hash, hunk: 1 })).toEqual({ path: 'l.txt', what: 'hunk', action: 'reverted' })
    expect(readFileSync(file, 'utf8')).toBe(LINES.replace('line 2\n', 'LINE 2\n'))
    const after = await chatChanges(owner, cwd)
    expect(after.files[0].hunks.map((h) => h.newLines)).toEqual([['LINE 2']])
    // The revert is LocalCode's own write: going back to the start restores without asking about it.
    expect(fileHistory.plan(owner, 0).files).toEqual([{ path: file, action: 'restore', changed: false }])
  })

  it('a file with one change goes back as a whole when that change is reverted', async () => {
    const cwd = folder()
    const owner = newOwner()
    await agentWrites(owner, [[join(cwd, 'only.txt'), 'made\n']])
    const c = await chatChanges(owner, cwd)
    expect(await revertChange(owner, cwd, { path: 'only.txt', hash: c.files[0].hash, hunk: 0 })).toMatchObject({ what: 'hunk', action: 'removed' })
    expect(existsSync(join(cwd, 'only.txt'))).toBe(false)
  })

  it('never writes a file that changed since you saw it, nor one that is not on the list', async () => {
    const cwd = folder()
    const owner = newOwner()
    const file = join(cwd, 'a.txt')
    writeFileSync(file, 'a0\n')
    await agentWrites(owner, [[file, 'a1\n']])
    const c = await chatChanges(owner, cwd)
    writeFileSync(file, 'yours\n')
    await expect(revertChange(owner, cwd, { path: 'a.txt', hash: c.files[0].hash })).rejects.toThrow(/changed since you opened/)
    expect(readFileSync(file, 'utf8')).toBe('yours\n')

    const outside = join(folder(), 'secret.txt')
    writeFileSync(outside, 'keep\n')
    for (const path of ['../secret.txt', outside, 'b.txt', '']) {
      await expect(revertChange(owner, cwd, { path, hash: 'none' })).rejects.toBeInstanceOf(ChangesError)
    }
    expect(readFileSync(outside, 'utf8')).toBe('keep\n')
  })

  it('refuses a hunk out of range, hunks of a file that cannot be split, and content that was not kept', async () => {
    const cwd = folder()
    const owner = newOwner()
    const bin = join(cwd, 'b.bin')
    writeFileSync(bin, Buffer.from([1, 0, 2]))
    const txt = join(cwd, 't.txt')
    writeFileSync(txt, 'x\n')
    await agentWrites(owner, [[bin, 'now text\n'], [txt, 'y\n']])
    const c = await chatChanges(owner, cwd)
    const b = c.files.find((f) => f.path === 'b.bin')!
    expect(b).toMatchObject({ note: 'binary', hunks: [], hunkRevert: false })
    await expect(revertChange(owner, cwd, { path: 'b.bin', hash: b.hash, hunk: 0 })).rejects.toThrow(/no change 1/)
    const t = c.files.find((f) => f.path === 't.txt')!
    await expect(revertChange(owner, cwd, { path: 't.txt', hash: t.hash, hunk: 5 })).rejects.toThrow(/no change 6/)
    // A binary file still goes back as a whole.
    await revertChange(owner, cwd, { path: 'b.bin', hash: b.hash })
    expect(readFileSync(bin)).toEqual(Buffer.from([1, 0, 2]))

    // Too large to keep: listed, but it cannot be reverted.
    const big = join(cwd, 'big.txt')
    writeFileSync(big, 'x'.repeat(6 * 1024 * 1024))
    await agentWrites(owner, [[big, 'small\n']])
    const u = (await chatChanges(owner, cwd)).files.find((f) => f.path === 'big.txt')!
    expect(u.note).toBe('unavailable')
    await expect(revertChange(owner, cwd, { path: 'big.txt', hash: u.hash })).rejects.toThrow(/was not kept/)
  })

  it('lists a large text file without its lines', async () => {
    const cwd = folder()
    const owner = newOwner()
    const file = join(cwd, 'large.txt')
    writeFileSync(file, 'a\n')
    await agentWrites(owner, [[file, 'b\n'.repeat(MAX_DIFF_BYTES)]])
    const f = (await chatChanges(owner, cwd)).files[0]
    expect(f).toMatchObject({ note: 'large', hunks: [], hunkRevert: false })
  })

  it('in a chat on a branch of its own: everything the branch changed, also what a shell wrote, reverted to the base', async () => {
    const r = repo()
    const made = await createWorktree(r, 'changes')
    try {
      const wt = made.cwd
      writeFileSync(join(wt, 'a.txt'), 'one\nTWO\nthree\n')
      writeFileSync(join(wt, 'shell.txt'), 'from a shell\n')
      rmSync(join(wt, 'gone.txt'))
      const c = await chatChanges(newOwner(), wt)
      expect(c).toMatchObject({ source: 'branch', branch: made.info.branch, base: 'main' })
      expect(c.files.map((f) => [f.path, f.status])).toEqual([['a.txt', 'modified'], ['gone.txt', 'deleted'], ['shell.txt', 'added']])

      const owner = newOwner()
      await revertChange(owner, wt, { path: 'a.txt', hash: c.files[0].hash })
      expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n')
      await revertChange(owner, wt, { path: 'gone.txt', hash: 'none' })
      expect(readFileSync(join(wt, 'gone.txt'), 'utf8')).toBe('bye\n')
      await revertChange(owner, wt, { path: 'shell.txt', hash: c.files[2].hash })
      expect(existsSync(join(wt, 'shell.txt'))).toBe(false)
      expect((await chatChanges(owner, wt)).files).toEqual([])
      // Your folder was never touched.
      expect(readFileSync(join(r, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n')
    } finally {
      await discardWorktree(findWorktree(made.cwd)!).catch(() => undefined)
    }
  }, 30_000)
})

describe('comments as a message', () => {
  it('names file and lines, quotes the snippet in a fence longer than any backticks in it, then the comment', () => {
    const text = commentsMessage([
      { path: 'src/a.ts', line: 12, snippet: ['+const x = 1'], text: ' Name it better. ' },
      { path: 'b.md', line: 3, end: 5, snippet: ['```js', 'x', '```'], text: 'Drop this block.' },
    ])
    expect(text).toBe([
      'Comments on your changes:',
      '',
      'src/a.ts, line 12:\n```\n+const x = 1\n```\nName it better.',
      '',
      'b.md, lines 3 to 5:\n````\n```js\nx\n```\n````\nDrop this block.',
    ].join('\n'))
  })
})

describe('/diff in the TUI', () => {
  function ctx(over: Partial<Parameters<typeof diffCommand>[1]> = {}) {
    const said: string[] = []
    const errors: string[] = []
    const info: string[][] = []
    const sent: string[] = []
    const asked: string[] = []
    let answer = true
    const c = {
      owner: newOwner(), cwd: folder(), running: false,
      say: (_t: string, lines: string[]) => said.push(lines.join('\n')),
      error: (t: string) => errors.push(t),
      info: (_t: string, lines: string[]) => info.push(lines),
      ask: async (q: string) => { asked.push(q); return answer },
      send: (t: string) => sent.push(t),
      ...over,
    }
    return { c, said, errors, info, sent, asked, answer: (v: boolean) => { answer = v } }
  }

  it('shows the chat\'s changes, each change numbered, with new line numbers', async () => {
    const t = ctx()
    const file = join(t.c.cwd, 'l.txt')
    writeFileSync(file, LINES)
    await agentWrites(t.c.owner, [[file, LINES.replace('line 2\n', 'LINE 2\n')]])
    await diffCommand('', t.c)
    const lines = t.info[0]
    expect(lines[0]).toMatch(/1 file changed by the agent in this chat: \+1 -1/)
    expect(lines).toContain('diff --git l.txt  modified  +1 -1')
    expect(lines).toContain('@@ change 1, line 2 @@')
    expect(lines).toContain('-       line 2')
    expect(lines).toContain('+    2  LINE 2')
    expect(lines).toContain('     1  line 1')
  })

  it('says so when nothing changed, and points at /diff git', async () => {
    const t = ctx()
    await diffCommand('', t.c)
    expect(t.said[0]).toMatch(/changed no files in this chat yet[\s\S]*\/diff git/)
  })

  it('collects comments on lines and sends them as one message', async () => {
    const t = ctx()
    const file = join(t.c.cwd, 'l.txt')
    writeFileSync(file, LINES)
    await agentWrites(t.c.owner, [[file, LINES.replace('line 2\n', 'LINE 2\n')]])
    await diffCommand('comment l.txt:2 Why upper case?', t.c)
    await diffCommand('comment l.txt:3-4 And these?', t.c)
    expect(pendingComments(t.c.owner)).toHaveLength(2)
    expect(t.said[1]).toMatch(/2 comments waiting/)
    await diffCommand('comments', t.c)
    expect(t.said[2]).toBe('  l.txt:2  Why upper case?\n  l.txt:3-4  And these?')
    await diffCommand('send', t.c)
    expect(t.sent).toEqual([commentsMessage([
      { path: 'l.txt', line: 2, end: 2, snippet: ['LINE 2'], text: 'Why upper case?' },
      { path: 'l.txt', line: 3, end: 4, snippet: ['line 3', 'line 4'], text: 'And these?' },
    ])])
    expect(pendingComments(t.c.owner)).toEqual([])
    await diffCommand('send', t.c)
    expect(t.errors.at(-1)).toMatch(/No comments to send/)
  })

  it('refuses comments on files that are not among the changes, past the end, or without text', async () => {
    const t = ctx()
    const file = join(t.c.cwd, 'l.txt')
    writeFileSync(file, 'a\n')
    await agentWrites(t.c.owner, [[file, 'b\n']])
    await diffCommand('comment other.txt:1 hm', t.c)
    await diffCommand('comment l.txt:9 hm', t.c)
    await diffCommand('comment l.txt:1', t.c)
    await diffCommand('comment ../../etc/passwd:1 hm', t.c)
    expect(t.errors).toEqual([
      expect.stringMatching(/not among the changes/),
      expect.stringMatching(/has 1 line\./),
      expect.stringMatching(/^Usage/),
      expect.stringMatching(/not among the changes/),
    ])
    expect(pendingComments(t.c.owner)).toEqual([])
  })

  it('reverts a file or one change after asking; No leaves it; not while a turn runs', async () => {
    const t = ctx()
    const file = join(t.c.cwd, 'l.txt')
    writeFileSync(file, LINES)
    const changed = LINES.replace('line 2\n', 'LINE 2\n').replace('line 18\n', 'LINE 18\n')
    await agentWrites(t.c.owner, [[file, changed]])
    t.answer(false)
    await diffCommand('revert l.txt 2', t.c)
    expect(t.asked).toEqual(['Revert change 2 in l.txt?'])
    expect(readFileSync(file, 'utf8')).toBe(changed)
    t.answer(true)
    await diffCommand('revert l.txt 2', t.c)
    expect(readFileSync(file, 'utf8')).toBe(LINES.replace('line 2\n', 'LINE 2\n'))
    expect(t.said.at(-1)).toMatch(/Reverted one change in l.txt/)
    await diffCommand('revert l.txt 3', t.c)
    expect(t.errors.at(-1)).toMatch(/has 1 change;/)
    await diffCommand('revert l.txt', t.c)
    expect(t.asked.at(-1)).toBe('Revert l.txt to how it was before this chat?')
    expect(readFileSync(file, 'utf8')).toBe(LINES)

    const busy = ctx({ running: true })
    await diffCommand('revert l.txt', busy.c)
    expect(busy.errors).toEqual(['Wait until the turn ends.'])
  })

  it('parses targets, Windows drive letters included', () => {
    expect(parseTarget('src/a.ts:12')).toEqual({ path: 'src/a.ts', line: 12, end: 12 })
    expect(parseTarget('C:\\x\\a.ts:3-5')).toEqual({ path: 'C:/x/a.ts', line: 3, end: 5 })
    expect(parseTarget('a.ts')).toBeNull()
    expect(parseTarget('a.ts:0')).toBeNull()
    expect(parseTarget('a.ts:5-3')).toBeNull()
  })

  it('keeps the old view under /diff git, and gives usage for an unknown word', async () => {
    const t = ctx()
    await diffCommand('git', t.c)
    expect(t.errors[0]).toMatch(/not a git repository/)
    await diffCommand('everything', t.c)
    expect(t.errors[1]).toMatch(/^Usage: \/diff/)
  })

  it('takes control characters out of file names it shows', () => {
    const lines = changesLines({
      source: 'chat', added: 1, removed: 0, incomplete: false, truncated: false,
      files: [{ path: 'evil\u001b[31m.txt', status: 'added', added: 1, removed: 0, hash: 'none', hunkRevert: false, hunks: [] }],
    })
    expect(lines.join('\n')).not.toMatch(/\u001b/)
  })
})

describe('_localcode/changes', () => {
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
  const prompt = (client: InstanceType<typeof RpcPeer>, sessionId: string, text: string) =>
    client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })

  it('lists, sums up and reverts, and the chat says what went back', async () => {
    const cwd = folder()
    const file = join(cwd, 'a.txt')
    writeFileSync(file, 'a0\n')
    const { client, updates } = setup({ steps: [['token', 'done']] })
    const s: any = await client.request('session/new', { cwd })
    await prompt(client, s.sessionId, 'change it')
    await agentWrites(s.sessionId, [[file, 'a1\nmore\n']])

    const list: any = await client.request('_localcode/changes/list', { sessionId: s.sessionId })
    expect(list).toMatchObject({ source: 'chat', added: 2, removed: 1, files: [{ path: 'a.txt', status: 'modified' }] })
    expect(await client.request('_localcode/changes/summary', { sessionId: s.sessionId })).toEqual({ files: 1, added: 2, removed: 1 })

    const after: any = await client.request('_localcode/changes/revert', { sessionId: s.sessionId, path: 'a.txt', hash: list.files[0].hash })
    expect(after.files).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe('a0\n')
    // A notice for a client that shows them, else a thought.
    const said = updates.map((u) => u.update.title ?? u.update.content?.text ?? '')
    expect(said.some((t: string) => /Reverted a\.txt to how it was before this chat changed it\./.test(t))).toBe(true)
  })

  it('refuses bad requests, other agents\' chats and a stale hash', async () => {
    const cwd = folder()
    const file = join(cwd, 'a.txt')
    writeFileSync(file, 'a0\n')
    const { client } = setup({ steps: [['token', 'ok']] })
    const s: any = await client.request('session/new', { cwd })
    await prompt(client, s.sessionId, 'hi')
    await agentWrites(s.sessionId, [[file, 'a1\n']])
    const bad = { code: -32602 }
    await expect(client.request('_localcode/changes/list', { sessionId: newAgentChatId() })).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/LocalCode chats only/) })
    await expect(client.request('_localcode/changes/list', {})).rejects.toMatchObject(bad)
    await expect(client.request('_localcode/changes/list', { sessionId: 'c_nothere00000' })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/changes/revert', { sessionId: s.sessionId, path: 'a.txt', hash: 'x' })).rejects.toMatchObject(bad)
    await expect(client.request('_localcode/changes/revert', { sessionId: s.sessionId, path: 'a.txt', hash: 'none', hunk: -1 })).rejects.toMatchObject(bad)
    await expect(client.request('_localcode/changes/revert', { sessionId: s.sessionId, hash: 'none' })).rejects.toMatchObject(bad)
    await expect(client.request('_localcode/changes/revert', { sessionId: s.sessionId, path: 'a.txt', hash: 'none' })).rejects.toMatchObject({ message: expect.stringMatching(/changed since/) })
    expect(readFileSync(file, 'utf8')).toBe('a1\n')
  })

  it('does not revert while a turn runs', async () => {
    const cwd = folder()
    const file = join(cwd, 'a.txt')
    writeFileSync(file, 'a0\n')
    const { client } = setup({ steps: [['hang']] })
    const s: any = await client.request('session/new', { cwd })
    await agentWrites(s.sessionId, [[file, 'a1\n']])
    const list: any = await client.request('_localcode/changes/list', { sessionId: s.sessionId })
    void prompt(client, s.sessionId, 'slow')
    await new Promise((r) => setTimeout(r, 30))
    await expect(client.request('_localcode/changes/revert', { sessionId: s.sessionId, path: 'a.txt', hash: list.files[0].hash })).rejects.toMatchObject({ message: 'Wait until the turn ends.' })
    expect(readFileSync(file, 'utf8')).toBe('a1\n')
    client.notify('session/cancel', { sessionId: s.sessionId })
  })

  it('a quick chat without a folder has no changes', async () => {
    const { client } = setup()
    const s: any = await client.request('session/new', { cwd: folder(), _meta: { localcode: { kind: 'chat' } } })
    expect(await client.request('_localcode/changes/summary', { sessionId: s.sessionId })).toEqual({ files: 0, added: 0, removed: 0 })
  })
})
