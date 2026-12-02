// Rewind for files: what LocalCode's file tools changed, turn by turn, kept on
// disk per chat so a chat opened again later can still go back.
//
// Each turn of a chat (one run of the agent) records, for every file a file
// tool touched, the content before the turn's first change and a hash of what
// LocalCode left behind. Going back to a message restores the content from
// before the first turn at or after it. A file whose content differs from
// what LocalCode left was changed by someone else since: it is never
// overwritten without being named first (planRewind lists it, and
// restoreFiles keeps it unless told to overwrite).
//
// Layout: <home>/.localcode/checkpoints/<chat id>/log.json and blobs/<sha256>.
// Shell commands are not covered, as with /undo.

import { createHash } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { localcodeHome } from '../shared/home'

/** Chat ids (chatStore's newChatId); nothing else ever becomes part of a path here. */
const OWNER_RE = /^c_[a-z0-9]{12}$/
const HASH_RE = /^[0-9a-f]{64}$/
/** Larger files are not kept (the change is listed as one that cannot be restored). */
export const MAX_FILE_BYTES = 5 * 1024 * 1024
/** Bigger than this, a file on disk is not even hashed: it counts as changed. */
const MAX_HASH_BYTES = 64 * 1024 * 1024
/** The oldest turns of a chat fall off past these. */
const MAX_TURNS = 200
const MAX_BYTES = 256 * 1024 * 1024
/** A chat's checkpoints untouched this long are removed (once per process, on first use). */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

interface FileEntry {
  path: string
  /** sha256 of the content before the turn's first change; null: the file did not exist. */
  before: string | null
  /** The file was too large or no file at all (a folder): its old content was not kept. */
  skipped?: true
  /**
   * What LocalCode left: a hash, null when it left no file. Missing while a
   * tool is still at work, and after a crash in the middle of one.
   */
  after?: string | null
}

interface TurnLog { seq: number; at: number; files: FileEntry[] }

interface Log {
  version: 1
  /** The seq the next turn gets; saved with every turn, so it only ever grows. */
  next: number
  /** Turns with file changes, oldest first. */
  turns: TurnLog[]
  /** Turns below this seq fell off (caps): going back further is incomplete. */
  dropped: number
}

/** What going back would do to one file. */
export interface FilePlan {
  path: string
  /**
   * restore: write the old content back (also for a file LocalCode deleted);
   * remove: LocalCode created it; none: it is as it was already;
   * unavailable: its old content was not kept (too large, a folder, lost).
   */
  action: 'restore' | 'remove' | 'none' | 'unavailable'
  /** Its content is not what LocalCode left: someone changed it since. */
  changed: boolean
}

export interface RewindPlan {
  files: FilePlan[]
  /** Changes this far back fell off: some files may not be restored. */
  incomplete: boolean
}

export interface FileOutcome {
  path: string
  outcome: 'restored' | 'removed' | 'kept' | 'unavailable' | 'failed'
  error?: string
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const keyOf = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)

export function checkpointsDir(): string {
  return path.join(localcodeHome(), 'checkpoints')
}

function ownerDir(owner: string): string {
  return path.join(checkpointsDir(), owner)
}

function writeAtomic(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

/** The hash of a file now: null when there is none, 'big' when it is too large to read. */
function hashNow(p: string): string | null {
  let st: fs.Stats
  try { st = fs.statSync(p) } catch { return null }
  if (!st.isFile()) return 'dir'
  if (st.size > MAX_HASH_BYTES) return 'big'
  try { return sha(fs.readFileSync(p)) } catch { return 'unreadable' }
}

function validLog(o: unknown): o is Log {
  const l = o as Log | null
  return !!l && l.version === 1 && Number.isInteger(l.next) && Array.isArray(l.turns) && Number.isInteger(l.dropped)
}

class FileHistory {
  private logs = new Map<string, Log>()
  /** The turn each chat runs now. */
  private current = new Map<string, number>()
  /** Files recorded whose after-state is not taken yet, by chat. */
  private pending = new Map<string, FileEntry[]>()
  private pruned = false

  private log(owner: string): Log {
    let l = this.logs.get(owner)
    if (l) return l
    this.prune()
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(ownerDir(owner), 'log.json'), 'utf-8'))
      if (validLog(parsed)) l = parsed
    } catch { /* none yet */ }
    l ??= { version: 1, next: 1, turns: [], dropped: 0 }
    this.logs.set(owner, l)
    return l
  }

  private save(owner: string): void {
    writeAtomic(path.join(ownerDir(owner), 'log.json'), JSON.stringify(this.log(owner)))
  }

  /** The seq the chat's next turn will get: a message remembers it, to go back to. */
  nextSeq(owner: string | undefined): number | null {
    if (!owner || !OWNER_RE.test(owner)) return null
    try { return this.log(owner).next } catch { return null }
  }

  /** A run of the agent starts. */
  beginTurn(owner: string | undefined): void {
    if (!owner || !OWNER_RE.test(owner)) return
    try {
      this.settle(owner)
      const l = this.log(owner)
      this.current.set(owner, l.next++)
      this.gc(owner)
      this.save(owner)
    } catch { /* rewind is best effort: the turn runs anyway */ }
  }

  /** Before a file tool changes `p`; `before` is its content, null when absent, 'skip' when not kept. */
  record(owner: string | undefined, p: string, before: Buffer | null | 'skip'): void {
    if (!owner || !OWNER_RE.test(owner)) return
    try {
      const l = this.log(owner)
      let seq = this.current.get(owner)
      if (seq === undefined) { seq = l.next++; this.current.set(owner, seq) }
      let turn = l.turns.find((t) => t.seq === seq)
      if (!turn) { turn = { seq, at: Date.now(), files: [] }; l.turns.push(turn) }
      const key = keyOf(p)
      let entry = turn.files.find((f) => keyOf(f.path) === key)
      if (!entry) {
        entry = { path: p, before: null }
        if (before === 'skip') entry.skipped = true
        else if (before) {
          const h = sha(before)
          const blob = path.join(ownerDir(owner), 'blobs', h)
          if (!fs.existsSync(blob)) writeAtomic(blob, before)
          entry.before = h
        }
        turn.files.push(entry)
      }
      // Changed again in the same turn: what it left is taken again after this change.
      delete entry.after
      const list = this.pending.get(owner) ?? []
      if (!list.includes(entry)) list.push(entry)
      this.pending.set(owner, list)
      this.save(owner)
    } catch { /* best effort */ }
  }

  /** A file tool is done: take what it left of the files it touched. */
  settle(owner: string | undefined): void {
    if (!owner) return
    const list = this.pending.get(owner)
    if (!list?.length) return
    this.pending.delete(owner)
    try {
      for (const e of list) e.after = hashNow(e.path)
      this.save(owner)
    } catch { /* best effort */ }
  }

  /** What going back to before turn `fromSeq` would do, without doing it. */
  plan(owner: string | undefined, fromSeq: number): RewindPlan {
    if (!owner || !OWNER_RE.test(owner)) return { files: [], incomplete: false }
    this.settle(owner)
    const l = this.log(owner)
    const turns = l.turns.filter((t) => t.seq >= fromSeq).sort((a, b) => a.seq - b.seq)
    // First entry per file: its content before; last: what LocalCode left.
    const first = new Map<string, FileEntry>()
    const last = new Map<string, FileEntry>()
    for (const t of turns) {
      for (const f of t.files) {
        const k = keyOf(f.path)
        if (!first.has(k)) first.set(k, f)
        last.set(k, f)
      }
    }
    const files: FilePlan[] = []
    for (const [k, f] of first) {
      const now = hashNow(f.path)
      const left = last.get(k)!.after
      const changed = left !== undefined && now !== left
      if (f.skipped) { files.push({ path: f.path, action: 'unavailable', changed }); continue }
      if (now === f.before) { files.push({ path: f.path, action: 'none', changed: false }); continue }
      if (f.before === null) { files.push({ path: f.path, action: 'remove', changed }); continue }
      const blob = HASH_RE.test(f.before) ? path.join(ownerDir(owner), 'blobs', f.before) : ''
      files.push({ path: f.path, action: blob && fs.existsSync(blob) ? 'restore' : 'unavailable', changed })
    }
    files.sort((a, b) => a.path.localeCompare(b.path))
    return { files, incomplete: fromSeq < l.dropped }
  }

  /**
   * Go back to before turn `fromSeq`. Files someone changed since LocalCode
   * did are kept unless `overwrite`. The turns gone back over are forgotten.
   */
  restore(owner: string | undefined, fromSeq: number, opts: { overwrite?: boolean } = {}): FileOutcome[] {
    if (!owner || !OWNER_RE.test(owner)) return []
    const { files } = this.plan(owner, fromSeq)
    const l = this.log(owner)
    const firstBefore = new Map<string, FileEntry>()
    for (const t of [...l.turns].sort((a, b) => a.seq - b.seq)) {
      if (t.seq < fromSeq) continue
      for (const f of t.files) if (!firstBefore.has(keyOf(f.path))) firstBefore.set(keyOf(f.path), f)
    }
    const out: FileOutcome[] = []
    for (const p of files) {
      if (p.action === 'none') continue
      if (p.action === 'unavailable') { out.push({ path: p.path, outcome: 'unavailable' }); continue }
      if (p.changed && !opts.overwrite) { out.push({ path: p.path, outcome: 'kept' }); continue }
      try {
        if (!path.isAbsolute(p.path)) throw new Error('not an absolute path')
        if (p.action === 'remove') {
          fs.rmSync(p.path, { force: true })
          out.push({ path: p.path, outcome: 'removed' })
        } else {
          const h = firstBefore.get(keyOf(p.path))!.before!
          const data = fs.readFileSync(path.join(ownerDir(owner), 'blobs', h))
          fs.mkdirSync(path.dirname(p.path), { recursive: true })
          fs.writeFileSync(p.path, data)
          out.push({ path: p.path, outcome: 'restored' })
        }
      } catch (err) {
        out.push({ path: p.path, outcome: 'failed', error: err instanceof Error ? err.message : String(err) })
      }
    }
    // Those turns are undone (or their files kept on purpose): going back again starts from here.
    l.turns = l.turns.filter((t) => t.seq < fromSeq)
    // A turn still running keeps recording into a turn of its own.
    if ((this.current.get(owner) ?? 0) >= fromSeq) this.current.delete(owner)
    this.gc(owner)
    try { this.save(owner) } catch { /* best effort */ }
    return out
  }

  /**
   * Every file the chat's turns changed, with its content from before the
   * first of them (src/agent/chatChanges.ts shows what the chat changed).
   * `before`: null when the file did not exist, 'unavailable' when it was not
   * kept (too large, a folder, its blob lost). `incomplete`: older turns fell
   * off, so the oldest content on record may not be the very first.
   */
  baselines(owner: string | undefined): { files: Array<{ path: string; before: Buffer | null | 'unavailable' }>; incomplete: boolean } {
    if (!owner || !OWNER_RE.test(owner)) return { files: [], incomplete: false }
    try {
      this.settle(owner)
      const l = this.log(owner)
      const first = new Map<string, FileEntry>()
      for (const t of [...l.turns].sort((a, b) => a.seq - b.seq)) {
        for (const f of t.files) if (!first.has(keyOf(f.path))) first.set(keyOf(f.path), f)
      }
      const files: Array<{ path: string; before: Buffer | null | 'unavailable' }> = []
      for (const f of first.values()) {
        if (f.skipped) { files.push({ path: f.path, before: 'unavailable' }); continue }
        if (f.before === null) { files.push({ path: f.path, before: null }); continue }
        let data: Buffer | 'unavailable' = 'unavailable'
        if (HASH_RE.test(f.before)) { try { data = fs.readFileSync(path.join(ownerDir(owner), 'blobs', f.before)) } catch { /* lost */ } }
        files.push({ path: f.path, before: data })
      }
      return { files, incomplete: l.dropped > 0 }
    } catch {
      return { files: [], incomplete: false }
    }
  }

  /**
   * LocalCode wrote `p` for the chat between turns (you reverted a change in
   * the changes view): what is there now counts as what LocalCode left, so a
   * later rewind does not take it for a change of someone else's.
   */
  noteWritten(owner: string | undefined, p: string): void {
    if (!owner || !OWNER_RE.test(owner)) return
    try {
      const l = this.log(owner)
      const key = keyOf(p)
      let last: FileEntry | undefined
      for (const t of [...l.turns].sort((a, b) => a.seq - b.seq)) {
        for (const f of t.files) if (keyOf(f.path) === key) last = f
      }
      if (!last) return
      last.after = hashNow(last.path)
      this.save(owner)
    } catch { /* best effort */ }
  }

  /** The chat is gone: so are its checkpoints. */
  drop(owner: string): void {
    if (!OWNER_RE.test(owner)) return
    this.logs.delete(owner)
    this.current.delete(owner)
    this.pending.delete(owner)
    try { fs.rmSync(ownerDir(owner), { recursive: true, force: true }) } catch { /* gone already */ }
  }

  /** Drops the oldest turns past the caps and the blobs no turn needs any more. */
  private gc(owner: string): void {
    const l = this.log(owner)
    const blobs = path.join(ownerDir(owner), 'blobs')
    const sizeOf = (h: string) => { try { return fs.statSync(path.join(blobs, h)).size } catch { return 0 } }
    const used = () => new Set(l.turns.flatMap((t) => t.files.map((f) => f.before).filter((h): h is string => !!h)))
    let keep = used()
    let total = [...keep].reduce((n, h) => n + sizeOf(h), 0)
    while (l.turns.length > 1 && (l.turns.length > MAX_TURNS || total > MAX_BYTES)) {
      const gone = l.turns.shift()!
      l.dropped = Math.max(l.dropped, gone.seq + 1)
      keep = used()
      total = [...keep].reduce((n, h) => n + sizeOf(h), 0)
    }
    let names: string[] = []
    try { names = fs.readdirSync(blobs) } catch { return }
    for (const n of names) {
      if (HASH_RE.test(n) && !keep.has(n)) { try { fs.rmSync(path.join(blobs, n), { force: true }) } catch { /* next time */ } }
    }
  }

  /** Checkpoints of chats untouched for a month go, once per process. */
  private prune(): void {
    if (this.pruned) return
    this.pruned = true
    let names: string[] = []
    try { names = fs.readdirSync(checkpointsDir()) } catch { return }
    const now = Date.now()
    for (const n of names) {
      if (!OWNER_RE.test(n)) continue
      try {
        const st = fs.statSync(path.join(checkpointsDir(), n, 'log.json'))
        if (now - st.mtimeMs > MAX_AGE_MS) fs.rmSync(path.join(checkpointsDir(), n), { recursive: true, force: true })
      } catch { /* leave it */ }
    }
  }

  /** Tests: forget what is cached, as a new process would. */
  reset(): void {
    this.logs.clear()
    this.current.clear()
    this.pending.clear()
    this.pruned = false
  }
}

export const fileHistory = new FileHistory()
