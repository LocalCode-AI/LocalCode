// Undo for the agent's file changes.
//
// Before a file tool touches a file, its current bytes are recorded (or the
// fact that it didn't exist yet). /undo restores the most recent change,
// /undo all every change of the most recent task. Shell commands are not
// covered — the agent's run_shell can change anything, which is exactly why
// those always ask first.

import { readFile, writeFile, rm, mkdir } from 'fs/promises'
import { existsSync, statSync } from 'fs'
import { dirname, relative, isAbsolute } from 'path'
import { fileHistory } from './fileHistory'

interface Change {
  path: string
  /** File content before the change; null = the file did not exist. */
  before: Buffer | null
  task: number
  /** Who made the change (a chat id); undefined for the TUI. */
  owner?: string
}

export interface UndoneChange {
  path: string
  /** restored: old content written back; removed: the file was new, so deleted. */
  action: 'restored' | 'removed'
}

/** Keep memory bounded: the oldest changes fall off first. */
const MAX_CHANGES = 200
const MAX_FILE_BYTES = 5 * 1024 * 1024

class Checkpoints {
  private changes: Change[] = []
  private seq = 0
  /** The current task of each owner; several chats may run at once. */
  private tasks = new Map<string | undefined, number>()

  /** Start a new task — /undo all reverts back to here. */
  beginTask(owner?: string): void {
    this.tasks.set(owner, ++this.seq)
    // A chat's turns are also kept on disk, for /rewind.
    fileHistory.beginTurn(owner)
  }

  /** Call before modifying `path`. Directories and huge files are skipped. */
  async record(path: string, owner?: string): Promise<void> {
    let before: Buffer | null = null
    if (existsSync(path)) {
      try {
        const st = statSync(path)
        if (!st.isFile() || st.size > MAX_FILE_BYTES) return fileHistory.record(owner, path, 'skip')
        before = await readFile(path)
      } catch {
        return fileHistory.record(owner, path, 'skip')
      }
    }
    fileHistory.record(owner, path, before)
    this.changes.push({ path, before, task: this.tasks.get(owner) ?? 0, owner })
    if (this.changes.length > MAX_CHANGES) this.changes.shift()
  }

  /** A file tool is done: what it left is what /rewind compares against later. */
  settle(owner?: string): void {
    fileHistory.settle(owner)
  }

  /** The owner's files went back further (/rewind): its undo steps no longer apply. */
  forget(owner?: string): void {
    this.changes = this.changes.filter((c) => c.owner !== owner)
  }

  get count(): number {
    return this.changes.length
  }

  private async revert(c: Change): Promise<UndoneChange> {
    if (c.before === null) {
      await rm(c.path, { force: true })
      return { path: c.path, action: 'removed' }
    }
    await mkdir(dirname(c.path), { recursive: true })
    await writeFile(c.path, c.before)
    return { path: c.path, action: 'restored' }
  }

  /** With an owner, only its changes count; without, every change does. */
  private lastIndex(owner?: string): number {
    for (let i = this.changes.length - 1; i >= 0; i--) {
      if (owner === undefined || this.changes[i].owner === owner) return i
    }
    return -1
  }

  /** Revert the most recent change (of `owner`). */
  async undoLast(owner?: string): Promise<UndoneChange[]> {
    const i = this.lastIndex(owner)
    if (i < 0) return []
    const [c] = this.changes.splice(i, 1)
    return [await this.revert(c)]
  }

  /** Revert every change of the most recent task that made changes, newest first. */
  async undoTask(owner?: string): Promise<UndoneChange[]> {
    const i = this.lastIndex(owner)
    if (i < 0) return []
    const task = this.changes[i].task
    const done: UndoneChange[] = []
    for (let j = this.changes.length - 1; j >= 0; j--) {
      const c = this.changes[j]
      // Changes recorded before any beginTask share task 0, so check the owner too.
      if (c.task !== task || (owner !== undefined && c.owner !== owner)) continue
      this.changes.splice(j, 1)
      done.push(await this.revert(c))
    }
    // A file touched twice is reported once, with its final state.
    const seen = new Set<string>()
    return done.reverse().filter((d) => (seen.has(d.path) ? false : (seen.add(d.path), true))).reverse()
  }
}

export const checkpoints = new Checkpoints()

/** For messages: a path relative to `cwd` when it is inside it. */
export function displayPath(p: string, cwd: string): string {
  const rel = relative(cwd, p)
  return (rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : p).replace(/\\/g, '/')
}
