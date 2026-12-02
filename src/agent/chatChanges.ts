// The changes view: what the agent changed in one chat, file by file, as
// hunks, with a way to take one file or one hunk back and to send comments on
// lines to the agent.
//
// Where the changes come from:
//   - a chat on a branch of its own (git worktree): everything the branch
//     changed since it left its base, as the worktree review counts it
//     (uncommitted and untracked files included, also what a shell command
//     wrote);
//   - any other chat: the files LocalCode's file tools changed in it
//     (src/agent/fileHistory.ts), each against its content before the chat's
//     first change to it. Shell commands are not covered, as with /rewind.
//
// A revert names a file by the path the list gave it and the hash of the
// content the user saw: a path that is not on the list is never opened, and a
// file that changed since is never written.

import { createHash } from 'crypto'
import * as fs from 'fs'
import { dirname, isAbsolute, join } from 'path'
import { displayPath } from './checkpoints'
import { fileHistory } from './fileHistory'
import { applyHunks, computeHunks, type Hunk } from './hunks'
import { branchChanges, findWorktree, isInside } from './worktree'

/** Most files listed; the rest is left out (`truncated`). */
export const MAX_FILES = 300
/** Larger files are listed without their lines (still revertible as a whole). */
export const MAX_DIFF_BYTES = 1024 * 1024

export interface ChangedFile {
  /** As the chat shows paths: relative to its folder. The name a revert uses. */
  path: string
  status: 'added' | 'modified' | 'deleted'
  added: number
  removed: number
  /** Empty when the file has no lines to show (see `note`). */
  hunks: Hunk[]
  /** What the file is now: its sha256, or 'none' when it is gone. A revert sends it back. */
  hash: string
  /**
   * binary: no text to show; large: too large to show;
   * unavailable: its content from before was not kept, so it cannot be reverted here.
   */
  note?: 'binary' | 'large' | 'unavailable'
  /** Its hunks can be reverted one by one (text that reads back byte for byte). */
  hunkRevert: boolean
}

export interface ChatChanges {
  /** chat: what LocalCode's file tools changed in this chat; branch: what its branch changed. */
  source: 'chat' | 'branch'
  branch?: string
  base?: string
  files: ChangedFile[]
  added: number
  removed: number
  /** Older turns fell off the checkpoints: the oldest content on record may not be the first. */
  incomplete: boolean
  /** More files changed than are listed. */
  truncated: boolean
}

export interface ChangesSummary { files: number; added: number; removed: number }

/** A refusal the user reads as it is. */
export class ChangesError extends Error {}

interface Entry { abs: string; before: Buffer | null | 'unavailable' }

interface Collected {
  source: ChatChanges['source']
  branch?: string
  base?: string
  root?: string
  entries: Entry[]
  incomplete: boolean
  truncated: boolean
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const keyOf = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)

/** The file now: its bytes, null when it is gone, 'other' when it is no file (a folder) or cannot be read. */
function readNow(abs: string): Buffer | null | 'other' {
  let st: fs.Stats
  try { st = fs.statSync(abs) } catch { return null }
  if (!st.isFile()) return 'other'
  try { return fs.readFileSync(abs) } catch { return 'other' }
}

function hashOf(now: Buffer | null | 'other'): string {
  return now === null ? 'none' : now === 'other' ? 'other' : sha(now)
}

const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0)
/** Text that decodes and encodes back to the same bytes: only then are hunks written back. */
const roundTrips = (b: Buffer) => Buffer.from(b.toString('utf8'), 'utf8').equals(b)

async function collect(owner: string | undefined, cwd: string): Promise<Collected> {
  const info = cwd ? findWorktree(cwd) : null
  if (info) {
    const r = await branchChanges(info, MAX_FILES)
    return {
      source: 'branch', branch: info.branch, base: info.base, root: info.path,
      entries: r.files.map((f) => ({ abs: join(info.path, f.path), before: f.before })),
      incomplete: false, truncated: r.truncated,
    }
  }
  const b = fileHistory.baselines(owner)
  const files = b.files.filter((f) => isAbsolute(f.path))
  return {
    source: 'chat',
    entries: files.slice(0, MAX_FILES).map((f) => ({ abs: f.path, before: f.before })),
    incomplete: b.incomplete, truncated: files.length > MAX_FILES,
  }
}

/** One file of the list, or null when it is as it was (or no file at all). */
function describe(e: Entry, cwd: string): ChangedFile | null {
  const now = readNow(e.abs)
  if (now === 'other') return null
  const { before } = e
  if (before !== 'unavailable' && (before === null ? now === null : now !== null && before.equals(now))) return null
  const status: ChangedFile['status'] = before === null ? 'added' : now === null ? 'deleted' : 'modified'
  const base = { path: displayPath(e.abs, cwd), status, hash: hashOf(now) }
  if (before === 'unavailable') return { ...base, added: 0, removed: 0, hunks: [], note: 'unavailable', hunkRevert: false }
  const old = before ?? Buffer.alloc(0)
  const cur = now ?? Buffer.alloc(0)
  if (isBinary(old) || isBinary(cur)) return { ...base, added: 0, removed: 0, hunks: [], note: 'binary', hunkRevert: false }
  if (old.length > MAX_DIFF_BYTES || cur.length > MAX_DIFF_BYTES) return { ...base, added: 0, removed: 0, hunks: [], note: 'large', hunkRevert: false }
  const hunks = computeHunks(old.toString('utf8'), cur.toString('utf8'))
  return {
    ...base,
    added: hunks.reduce((n, h) => n + h.newLines.length, 0),
    removed: hunks.reduce((n, h) => n + h.oldLines.length, 0),
    hunks,
    hunkRevert: hunks.length > 0 && roundTrips(old) && roundTrips(cur),
  }
}

function build(c: Collected, cwd: string): { changes: ChatChanges; byPath: Map<string, Entry> } {
  const files: ChangedFile[] = []
  const byPath = new Map<string, Entry>()
  for (const e of c.entries) {
    const f = describe(e, cwd)
    if (!f) continue
    files.push(f)
    byPath.set(keyOf(f.path), e)
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return {
    changes: {
      source: c.source,
      ...(c.branch ? { branch: c.branch, base: c.base } : {}),
      files,
      added: files.reduce((n, f) => n + f.added, 0),
      removed: files.reduce((n, f) => n + f.removed, 0),
      incomplete: c.incomplete,
      truncated: c.truncated,
    },
    byPath,
  }
}

/** What chat `owner`, working in `cwd`, changed. */
export async function chatChanges(owner: string | undefined, cwd: string): Promise<ChatChanges> {
  return build(await collect(owner, cwd), cwd).changes
}

/** The counts for the chat's header: files, lines added, lines removed. */
export function summarize(c: ChatChanges): ChangesSummary {
  return { files: c.files.length, added: c.added, removed: c.removed }
}

export interface RevertRequest {
  /** The path the list gave the file. */
  path: string
  /** The file's hash the list gave: the content the user decided on. */
  hash: string
  /** One hunk (from 0, as listed) instead of the whole file. */
  hunk?: number
}

export interface RevertOutcome { path: string; what: 'file' | 'hunk'; action: 'restored' | 'removed' | 'reverted' }

/**
 * Takes one file, or one hunk of it, back to how it was before the chat
 * changed it. Throws ChangesError with the reason when it cannot.
 */
export async function revertChange(owner: string | undefined, cwd: string, req: RevertRequest): Promise<RevertOutcome> {
  const c = await collect(owner, cwd)
  const { changes, byPath } = build(c, cwd)
  const file = changes.files.find((f) => keyOf(f.path) === keyOf(req.path))
  const entry = byPath.get(keyOf(req.path))
  if (!file || !entry) throw new ChangesError('That file is not among the changes of this chat.')
  // Only files the list itself found, and a branch's only inside its worktree.
  if (!isAbsolute(entry.abs) || (c.root && !isInside(entry.abs, c.root))) throw new ChangesError('That file is not among the changes of this chat.')
  if (file.hash !== req.hash) throw new ChangesError(`${file.path} changed since you opened the changes. Look at it again before you revert.`)
  const before = entry.before
  if (before === 'unavailable') throw new ChangesError(`The content of ${file.path} from before was not kept (too large, or not a file), so it cannot be reverted here.`)

  const whole = (): RevertOutcome => {
    if (before === null) {
      fs.rmSync(entry.abs, { force: true })
      return { path: file.path, what: 'file', action: 'removed' }
    }
    fs.mkdirSync(dirname(entry.abs), { recursive: true })
    fs.writeFileSync(entry.abs, before)
    return { path: file.path, what: 'file', action: 'restored' }
  }

  let out: RevertOutcome
  try {
    if (req.hunk === undefined) {
      out = whole()
    } else {
      if (!Number.isInteger(req.hunk) || req.hunk < 0 || req.hunk >= file.hunks.length) throw new ChangesError(`${file.path} has no change ${req.hunk + 1}.`)
      if (!file.hunkRevert) throw new ChangesError(`The changes in ${file.path} can only be reverted as a whole file.`)
      if (file.hunks.length === 1) {
        // Its only change: the file goes back as a whole (a new file goes away).
        out = { ...whole(), what: 'hunk' }
      } else {
        const accept = new Set(file.hunks.map((_, i) => i).filter((i) => i !== req.hunk))
        const r = applyHunks((before ?? Buffer.alloc(0)).toString('utf8'), file.hunks, accept)
        if (!r.ok) throw new ChangesError(`Could not revert that change: ${r.reason}.`)
        fs.writeFileSync(entry.abs, r.content, 'utf8')
        out = { path: file.path, what: 'hunk', action: 'reverted' }
      }
    }
  } catch (e) {
    if (e instanceof ChangesError) throw e
    throw new ChangesError(`Could not revert ${file.path}: ${(e as Error)?.message ?? String(e)}`)
  }
  fileHistory.noteWritten(owner, entry.abs)
  return out
}

/** What the chat says after a revert. */
export function revertNote(o: RevertOutcome): string {
  if (o.what === 'hunk' && o.action === 'reverted') return `Reverted one change in ${o.path}.`
  if (o.action === 'removed') return `Reverted ${o.path}: the file the agent made is gone.`
  return `Reverted ${o.path} to how it was before this chat changed it.`
}

// ── comments on lines, sent to the agent as your message ──────────────────────

export interface LineComment {
  path: string
  /** First line, 1-based. */
  line: number
  /** Last line of a range; the same as `line` (or missing) for one line. */
  end?: number
  /** The lines commented on, as shown (a diff row's sign included, when there is one). */
  snippet: string[]
  text: string
}

/** A code fence longer than any run of backticks inside. */
function fence(lines: string[]): string {
  let n = 3
  for (const l of lines) for (const m of l.matchAll(/`+/g)) n = Math.max(n, m[0].length + 1)
  return '`'.repeat(n)
}

/** Your comments as one message: per comment the file, the lines, the snippet and what you wrote. */
export function commentsMessage(comments: LineComment[]): string {
  const blocks = comments.map((c) => {
    const end = c.end && c.end > c.line ? c.end : c.line
    const where = end > c.line ? `lines ${c.line} to ${end}` : `line ${c.line}`
    const snippet = c.snippet.map((l) => l.replace(/\r$/, ''))
    const f = fence(snippet)
    return [`${c.path}, ${where}:`, ...(snippet.length ? [f, ...snippet, f] : []), c.text.trim()].join('\n')
  })
  return [`Comments on your changes:`, ...blocks].join('\n\n')
}
