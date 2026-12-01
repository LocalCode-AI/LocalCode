import { describe, it, expect, beforeEach } from 'vitest'
import { EventEmitter } from 'events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { checkpoints } from '../../src/agent/checkpoints'
import { checkpointsDir, fileHistory } from '../../src/agent/fileHistory'
import { ChatSession, type RuntimeLike } from '../../src/core/ChatSession'
import { deleteChat, loadChat, newChatId } from '../../src/core/chatStore'
import { historyFromTranscript, isRewindMode, outcomeLines, rewindSummary } from '../../src/core/rewind'
import type { Attachment, Message } from '../../src/shared/types'
import type { ChatMode } from '../../src/core/events'

/** The long and the middle dash, which UI texts never use. */
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`)

let dir: string

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-rewind-home-'))
  dir = mkdtempSync(join(tmpdir(), 'lc-rewind-'))
  fileHistory.reset()
})

const read = (p: string) => readFileSync(p, 'utf8')

/** One turn of the agent as file tools do it: record, change, settle. */
async function turn(owner: string, changes: Array<[path: string, content: string | null]>) {
  checkpoints.beginTask(owner)
  for (const [p, content] of changes) {
    await checkpoints.record(p, owner)
    if (content === null) rmSync(p, { force: true })
    else writeFileSync(p, content)
    checkpoints.settle(owner)
  }
}

describe('fileHistory', () => {
  it('goes back over changed, new and deleted files', async () => {
    const owner = newChatId()
    const changed = join(dir, 'changed.txt')
    const gone = join(dir, 'gone.txt')
    const created = join(dir, 'created.txt')
    writeFileSync(changed, 'v0')
    writeFileSync(gone, 'keep me')

    const start = fileHistory.nextSeq(owner)!
    await turn(owner, [[changed, 'v1'], [gone, null], [created, 'new']])
    const second = fileHistory.nextSeq(owner)!
    await turn(owner, [[changed, 'v2']])

    // Back to before the second turn: only that turn's change goes.
    const plan2 = fileHistory.plan(owner, second)
    expect(plan2.files).toEqual([{ path: changed, action: 'restore', changed: false }])
    expect(fileHistory.restore(owner, second)).toEqual([{ path: changed, outcome: 'restored' }])
    expect(read(changed)).toBe('v1')

    // Back to the start: the first content of each file comes back.
    const plan = fileHistory.plan(owner, start)
    expect(plan.files.map((f) => [f.path, f.action])).toEqual([
      [changed, 'restore'], [created, 'remove'], [gone, 'restore'],
    ].sort((a, b) => a[0].localeCompare(b[0])))
    const out = fileHistory.restore(owner, start)
    expect(out.map((o) => o.outcome).sort()).toEqual(['removed', 'restored', 'restored'])
    expect(read(changed)).toBe('v0')
    expect(read(gone)).toBe('keep me')
    expect(existsSync(created)).toBe(false)
    // Done: going back again finds nothing.
    expect(fileHistory.plan(owner, start).files).toEqual([])
  })

  it('names files you changed since and keeps them unless told to overwrite', async () => {
    const owner = newChatId()
    const a = join(dir, 'a.txt')
    const b = join(dir, 'b.txt')
    writeFileSync(a, 'a0')
    writeFileSync(b, 'b0')
    const start = fileHistory.nextSeq(owner)!
    await turn(owner, [[a, 'a1'], [b, 'b1']])
    writeFileSync(a, 'yours') // you edit after the agent

    const plan = fileHistory.plan(owner, start)
    expect(plan.files.find((f) => f.path === a)).toEqual({ path: a, action: 'restore', changed: true })
    expect(plan.files.find((f) => f.path === b)!.changed).toBe(false)

    const kept = fileHistory.restore(owner, start)
    expect(kept.find((o) => o.path === a)!.outcome).toBe('kept')
    expect(read(a)).toBe('yours')
    expect(read(b)).toBe('b0')
  })

  it('overwrites your changes when asked, and treats an undone file as already back', async () => {
    const owner = newChatId()
    const a = join(dir, 'a.txt')
    const b = join(dir, 'b.txt')
    writeFileSync(a, 'a0')
    writeFileSync(b, 'b0')
    const start = fileHistory.nextSeq(owner)!
    await turn(owner, [[a, 'a1'], [b, 'b1']])
    writeFileSync(a, 'yours')
    writeFileSync(b, 'b0') // as before the turn (say, /undo): nothing to do, no warning

    const plan = fileHistory.plan(owner, start)
    expect(plan.files.find((f) => f.path === b)).toEqual({ path: b, action: 'none', changed: false })
    const out = fileHistory.restore(owner, start, { overwrite: true })
    expect(out).toEqual([{ path: a, outcome: 'restored' }])
    expect(read(a)).toBe('a0')
  })

  it('a file deleted by you after the agent changed it counts as changed and comes back on overwrite', async () => {
    const owner = newChatId()
    const a = join(dir, 'a.txt')
    writeFileSync(a, 'a0')
    const start = fileHistory.nextSeq(owner)!
    await turn(owner, [[a, 'a1']])
    rmSync(a)
    expect(fileHistory.plan(owner, start).files).toEqual([{ path: a, action: 'restore', changed: true }])
    expect(fileHistory.restore(owner, start, { overwrite: true })).toEqual([{ path: a, outcome: 'restored' }])
    expect(read(a)).toBe('a0')
  })

  it('survives a restart: the checkpoints are read back from disk', async () => {
    const owner = newChatId()
    const a = join(dir, 'a.txt')
    writeFileSync(a, 'before')
    const start = fileHistory.nextSeq(owner)!
    await turn(owner, [[a, 'after']])
    fileHistory.reset() // a new process
    expect(fileHistory.nextSeq(owner)).toBeGreaterThan(start)
    expect(fileHistory.restore(owner, start)).toEqual([{ path: a, outcome: 'restored' }])
    expect(read(a)).toBe('before')
    // Blobs nobody needs any more are gone with the turn.
    fileHistory.beginTurn(owner)
    expect(readdirSync(join(checkpointsDir(), owner, 'blobs'))).toEqual([])
  })

  it('keeps nothing for owners that are not chat ids, so no path can come from outside', async () => {
    const a = join(dir, 'a.txt')
    writeFileSync(a, 'x')
    for (const owner of [undefined, '../evil', 'c_../../x', 'C_ABCDEFGHIJKL']) {
      fileHistory.beginTurn(owner)
      fileHistory.record(owner, a, Buffer.from('x'))
      expect(fileHistory.nextSeq(owner)).toBeNull()
      expect(fileHistory.restore(owner, 0)).toEqual([])
    }
    expect(existsSync(checkpointsDir())).toBe(false)
  })

  it('a folder or a huge file is listed as one that cannot be restored', async () => {
    const owner = newChatId()
    const start = fileHistory.nextSeq(owner)!
    checkpoints.beginTask(owner)
    await checkpoints.record(dir, owner) // delete_file on a folder
    checkpoints.settle(owner)
    expect(fileHistory.plan(owner, start).files).toEqual([{ path: dir, action: 'unavailable', changed: false }])
    expect(fileHistory.restore(owner, start)).toEqual([{ path: dir, outcome: 'unavailable' }])
  })

  it('goes with the chat when it is deleted', async () => {
    const owner = newChatId()
    const a = join(dir, 'a.txt')
    writeFileSync(a, '0')
    await turn(owner, [[a, '1']])
    expect(existsSync(join(checkpointsDir(), owner))).toBe(true)
    deleteChat(owner)
    expect(existsSync(join(checkpointsDir(), owner))).toBe(false)
  })
})

/** A runtime that changes files like the file tools would, and answers. */
class FileRuntime extends EventEmitter implements RuntimeLike {
  constructor(private readonly changes: Array<[string, string | null]>, private readonly answer: string) { super() }
  async run(_i: string, _cwd: string, _a: Attachment[], _m: ChatMode, _h: Message[], owner?: string): Promise<void> {
    await turn(owner!, this.changes)
    this.emit('token', this.answer)
    this.emit('done', { response: this.answer, aborted: false })
  }
  abort(): void {}
  confirm(): void {}
  inject(): void {}
}

function chatWith(runs: Array<[Array<[string, string | null]>, string]>, extra: Partial<ConstructorParameters<typeof ChatSession>[0]> = {}) {
  let n = 0
  return new ChatSession({
    cwd: dir, persist: true, compactor: null,
    createRuntime: () => { const [c, a] = runs[n++]; return new FileRuntime(c, a) },
    ...extra,
  })
}

describe('ChatSession rewind', () => {
  it('lists your messages, not other agents\'', async () => {
    const s = chatWith([[[], 'one'], [[], 'two'], [[], 'three']])
    await s.prompt('first')
    await s.prompt('from b', { from: 'b' })
    await s.prompt('second')
    expect(s.ownMessages()).toEqual([{ turn: 0, text: 'first' }, { turn: 1, text: 'second' }])
  })

  it('chat and files: both go back to before the message', async () => {
    const a = join(dir, 'a.txt')
    writeFileSync(a, 'a0')
    const s = chatWith([[[[a, 'a1']], 'did one'], [[[a, 'a2']], 'did two']])
    await s.prompt('one')
    await s.prompt('two')
    expect(s.history).toHaveLength(4)

    const preview = s.previewRewind(1)
    expect(preview).toMatchObject({ turn: 1, text: 'two', tracked: true, incomplete: false })
    expect(preview.files).toEqual([{ path: 'a.txt', action: 'restore', changed: false }])

    const r = s.rewind(1, 'all')
    expect(r).toMatchObject({ text: 'two', mode: 'all', files: [{ path: 'a.txt', outcome: 'restored' }] })
    expect(read(a)).toBe('a1')
    expect(s.ownMessages().map((m) => m.text)).toEqual(['one'])
    expect(s.history).toEqual([{ role: 'user', content: 'one' }, { role: 'assistant', content: 'did one' }])
    expect(s.transcript.some((e) => e.kind === 'text' && e.delta === 'did two')).toBe(false)
  })

  it('chat only keeps the files; files only keeps the chat', async () => {
    const a = join(dir, 'a.txt')
    writeFileSync(a, 'a0')
    const s = chatWith([[[[a, 'a1']], 'did one'], [[[a, 'a2']], 'did two']])
    await s.prompt('one')
    await s.prompt('two')

    const files = s.rewind(1, 'files')
    expect(files.files).toEqual([{ path: 'a.txt', outcome: 'restored' }])
    expect(read(a)).toBe('a1')
    expect(s.ownMessages()).toHaveLength(2)
    expect(s.history).toHaveLength(4)

    const chat = s.rewind(1, 'chat')
    expect(chat.files).toEqual([])
    expect(read(a)).toBe('a1')
    expect(s.ownMessages()).toHaveLength(1)

    // A later rewind further back still takes the files back over everything since.
    s.rewind(0, 'all')
    expect(read(a)).toBe('a0')
    expect(s.transcript).toEqual([])
    expect(s.history).toEqual([])
  })

  it('names files you changed in between and keeps them unless overwrite', async () => {
    const a = join(dir, 'a.txt')
    writeFileSync(a, 'a0')
    const s = chatWith([[[[a, 'a1']], 'ok']])
    await s.prompt('change a')
    writeFileSync(a, 'yours')
    expect(s.previewRewind(0).files).toEqual([{ path: 'a.txt', action: 'restore', changed: true }])
    expect(s.rewind(0, 'files').files).toEqual([{ path: 'a.txt', outcome: 'kept' }])
    expect(read(a)).toBe('yours')
  })

  it('saves the marks and goes back after a reload', async () => {
    const a = join(dir, 'a.txt')
    writeFileSync(a, 'a0')
    const s = chatWith([[[[a, 'a1']], 'one done'], [[[a, 'a2']], 'two done']])
    await s.prompt('one')
    await s.prompt('two')
    const stored = loadChat(s.id)!
    expect(stored.turns).toHaveLength(2)

    fileHistory.reset() // and a new process
    const again = new ChatSession({ stored, persist: true, compactor: null })
    const r = again.rewind(1, 'all')
    expect(r.files).toEqual([{ path: 'a.txt', outcome: 'restored' }])
    expect(read(a)).toBe('a1')
    expect(again.history).toEqual([{ role: 'user', content: 'one' }, { role: 'assistant', content: 'one done' }])
    expect(loadChat(s.id)!.transcript.filter((e) => e.kind === 'user')).toHaveLength(1)
  })

  it('a chat saved before rewind goes back with a rebuilt history and no files', async () => {
    const s = chatWith([[[], 'A1'], [[], 'A2']])
    await s.prompt('q1')
    await s.prompt('q2')
    const { turns, historyBase, ...old } = s.toStored()
    void turns; void historyBase
    const again = new ChatSession({ stored: old, persist: false, compactor: null })
    expect(again.previewRewind(1)).toMatchObject({ tracked: false, files: [] })
    const r = again.rewind(1, 'all')
    expect(r.tracked).toBe(false)
    expect(again.history).toEqual([{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'A1' }])
  })

  it('after a compaction the history is rebuilt from the chat', async () => {
    const s = chatWith([[[], 'A1'], [[], 'A2'], [[], 'A3']])
    await s.prompt('q1')
    await s.prompt('q2')
    s.replaceHistory([{ role: 'user', content: 'summary' }])
    await s.prompt('q3')
    // Back to q3: its history is the summary.
    s.rewind(2, 'chat')
    expect(s.history).toEqual([{ role: 'user', content: 'summary' }])
    // Back to q2: from before the compaction, rebuilt.
    s.rewind(1, 'chat')
    expect(s.history).toEqual([{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'A1' }])
  })

  it('refuses while a turn runs and for a message that is not there', async () => {
    let release: () => void = () => {}
    const s = new ChatSession({
      cwd: dir, persist: false, compactor: null,
      createRuntime: () => {
        const rt = new EventEmitter() as RuntimeLike
        rt.run = () => new Promise<void>((r) => { release = () => { rt.emit('done', { response: 'x', aborted: false }); r() } })
        rt.abort = () => {}; rt.confirm = () => {}; rt.inject = () => {}
        return rt
      },
    })
    const p = s.prompt('busy')
    await new Promise((r) => setTimeout(r, 10))
    expect(() => s.rewind(0, 'all')).toThrow(/Stop the running task/)
    release()
    await p
    expect(() => s.rewind(5, 'all')).toThrow(/no message 6/)
    expect(() => s.rewind(-1, 'all')).toThrow()
    expect(() => s.rewind(0.5, 'all')).toThrow()
  })

  it('a quick chat has no files to go back to', async () => {
    const s = new ChatSession({ kind: 'chat', persist: false, compactor: null, createRuntime: () => new FileRuntime([], 'hi') })
    await s.prompt('hello')
    expect(s.previewRewind(0)).toMatchObject({ tracked: false, files: [] })
    expect(s.rewind(0, 'all')).toMatchObject({ tracked: false, files: [] })
    expect(s.transcript).toEqual([])
  })
})

describe('rewind helpers', () => {
  it('checks the mode', () => {
    expect(['all', 'chat', 'files'].every(isRewindMode)).toBe(true)
    expect(isRewindMode('everything')).toBe(false)
    expect(isRewindMode(undefined)).toBe(false)
  })

  it('rebuilds a history from a transcript, other agents labelled', () => {
    const h = historyFromTranscript([
      { kind: 'user', text: 'q' }, { kind: 'text', delta: 'a' }, { kind: 'text', delta: 'b' },
      { kind: 'tool_call', id: 't1', tool: 'x', args: {} },
      { kind: 'user', text: 'hi', from: 'bob' },
    ], 60)
    expect(h[0]).toEqual({ role: 'user', content: 'q' })
    expect(h[1]).toEqual({ role: 'assistant', content: 'ab' })
    expect(h[2].content).toMatch(/bob/)
    expect(h).toHaveLength(3)
  })

  it('never lets a file name put escape sequences on the terminal', () => {
    const [line] = outcomeLines([{ path: 'a' + String.fromCharCode(27) + '[31m.txt', outcome: 'restored' }])
    expect(line).toBe('  restored  a[31m.txt')
  })

  it('sums up what happened without dashes', () => {
    const lines = [
      rewindSummary({ mode: 'all', tracked: true, incomplete: true, files: [{ path: 'a', outcome: 'restored' }, { path: 'b', outcome: 'kept' }] }),
      rewindSummary({ mode: 'chat', tracked: false, incomplete: false, files: [] }),
      rewindSummary({ mode: 'files', tracked: false, incomplete: false, files: [] }),
    ]
    expect(lines[0]).toBe('Rewound the chat. 1 file went back. Kept 1 file you changed since. Some changes were too old to restore.')
    expect(lines[1]).toBe('Rewound the chat.')
    expect(lines[2]).toBe('No file checkpoints exist for this message.')
    for (const l of lines) expect(l).not.toMatch(DASHES)
  })
})
