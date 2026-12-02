// Background commands: run_shell with "background": true starts a command
// that keeps running after its step (a dev server, a watcher). It gets an id
// (bg1, bg2, ...); shell_output reads what it printed since the last read and
// shell_stop ends it. The same approval as any shell command decides whether
// it starts: it is a run_shell call, so permission rules, the dangerous
// command check, trusted folders and hooks all see it as one.
//
// Limits: at most MAX_RUNNING at once, the newest BUFFER_CHARS of output kept
// per command. Each command belongs to the chat that started it and ends with
// it (stopOwner), and every one ends with the process (an 'exit' handler), the
// whole process tree each time: taskkill /T on Windows, the process group on
// Unix.

import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import type { ToolResult } from '../../shared/types'
import { getShell, shellPath } from './shell'

/** Background commands that may run at the same time, in all chats together. */
export const MAX_RUNNING = 5
/** Output kept per command: the newest 200 KB. */
export const BUFFER_CHARS = 200 * 1024
/** Most a single shell_output returns: the newest part of what is new. */
export const READ_MAX_CHARS = 30_000
/** Finished commands kept for a last read, oldest dropped first. */
const KEEP_FINISHED = 10
/** How long a start waits for a command that fails at once, and for its first lines. */
export const START_WAIT_MS = 1500

export type JobState = 'running' | 'exited' | 'stopped'

/** What a UI shows of a background command. */
export interface JobView {
  id: string
  command: string
  /** The folder it runs in. */
  cwd: string
  startedAt: number
  state: JobState
  endedAt?: number
  /** Set once it exited by itself; null when a signal ended it. */
  exitCode?: number | null
  /**
   * Local web addresses it printed (a dev server's "Local: http://localhost:5173/"), first seen
   * first, at most MAX_URLS. Only loopback addresses; 0.0.0.0 and [::] read as localhost.
   */
  urls?: string[]
}

interface Job extends JobView {
  /** The chat that started it (its id); undefined: no chat (a script run). */
  owner?: string
  child: ChildProcess | null
  /** The newest output, at most BUFFER_CHARS. */
  buf: string
  /** Characters dropped from the front of buf so far. */
  dropped: number
  /** Where the model's last shell_output stopped, counted over all output. */
  cursor: number
  /** Local addresses seen in the output so far (see JobView.urls). */
  urls: string[]
}

/** Valid ids look like bg1; anything else never names a command. */
const ID = /^bg[1-9]\d{0,5}$/

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

/**
 * Output as text that is safe to show and read: no terminal escape sequences
 * (colours, cursor moves, titles) and no other control characters. Line breaks
 * and tabs stay; a carriage return becomes a line break.
 */
export function cleanOutput(s: string): string {
  return s
    .replace(ANSI, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
}

/** At most this many local addresses are kept per command. */
export const MAX_URLS = 4
// How far back a new chunk is read again for an address cut in two by the chunk's start.
const URL_OVERLAP = 300

// http(s)://localhost, 127.0.0.1, 0.0.0.0, [::1] or [::], an optional port and path.
const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?![\w-]|\.\w)(?::\d{1,5})?(?:\/[^\s'"<>`)\]]*)?/gi

/**
 * The local web addresses in a piece of output, in order and without repeats. 0.0.0.0 and [::]
 * (a server listening everywhere) read as localhost, which a browser can open; a port outside
 * 1 to 65535 is no address. `complete`: false leaves out an address that runs to the end of the
 * text, since more of it may still come.
 */
export function findLocalUrls(text: string, complete = true): string[] {
  const out: string[] = []
  for (const m of text.matchAll(LOCAL_URL)) {
    if (!complete && (m.index ?? 0) + m[0].length >= text.length) continue
    const raw = m[0].replace(/[.,;:!?]+$/, '')
    let url: URL
    try { url = new URL(raw) } catch { continue }
    if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) continue
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost'
    const s = url.href
    if (!out.includes(s)) out.push(s)
  }
  return out
}

/** "3s", "2m 14s", "1h 05m": how long a command ran. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** Kill a process and everything it started. Synchronous, so it also works in an 'exit' handler. */
function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(-pid, 'SIGKILL') // its own process group, see detached in start()
    }
  } catch {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
}

export interface StartOptions {
  /** The chat that starts it. */
  owner?: string
  /** How long to wait for an early exit and the first output; 0 returns at once. */
  waitMs?: number
}

/**
 * The background commands of this process. Events: 'changed' (owner) when a
 * command starts, ends or is stopped; 'output' (id, text) as it prints.
 */
export class BackgroundJobs extends EventEmitter {
  private jobs = new Map<string, Job>()
  private next = 1
  private exitHooked = false

  /** Running commands, in all chats. */
  runningCount(): number {
    let n = 0
    for (const j of this.jobs.values()) if (j.state === 'running') n++
    return n
  }

  /** The commands of one chat (or all with owner undefined and all = true), oldest first. */
  list(owner?: string, all = false): JobView[] {
    return [...this.jobs.values()].filter((j) => all || j.owner === owner).map(view)
  }

  /** One command of `owner`'s; null for an unknown id or another chat's command. */
  get(id: string, owner?: string, any = false): JobView | null {
    const j = this.find(id, owner, any)
    return j ? view(j) : null
  }

  /** The newest `max` characters a command printed, for a UI. */
  tail(id: string, owner?: string, max = 20_000, any = false): string | null {
    const j = this.find(id, owner, any)
    return j ? j.buf.slice(-max) : null
  }

  /**
   * Start `command` in the user's shell, in the background. Resolves once it
   * has run for `waitMs` (or ended before that) with what it printed so far.
   */
  async start(command: string, cwd: string, opts: StartOptions = {}): Promise<ToolResult> {
    const cmd = command.trim()
    if (!cmd) return { success: false, output: '', error: 'run_shell: command is empty' }
    if (this.runningCount() >= MAX_RUNNING) {
      const running = [...this.jobs.values()].filter((j) => j.state === 'running')
      const mine = running.filter((j) => j.owner === opts.owner)
      const names = mine.map((j) => `${j.id} (${short(j.command)})`).join(', ')
      return {
        success: false,
        output: '',
        error: `Not started: ${MAX_RUNNING} background commands are running already, the most at once.`
          + (names ? ` Stop one of yours with shell_stop first: ${names}.` : ' None of them is this chat\'s.'),
      }
    }

    const id = `bg${this.next++}`
    const job: Job = { id, command: cmd, cwd, owner: opts.owner, startedAt: Date.now(), state: 'running', child: null, buf: '', dropped: 0, cursor: 0, urls: [] }
    let child: ChildProcess
    try {
      child = spawn(cmd, {
        cwd: shellPath(cwd),
        shell: getShell(),
        windowsHide: true,
        // Its own process group on Unix, so stopping it reaches everything it started.
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      return { success: false, output: '', error: `Could not start the shell: ${String(err)}` }
    }
    job.child = child
    this.jobs.set(id, job)
    this.hookExit()

    const take = (data: Buffer) => {
      const text = cleanOutput(data.toString('utf8'))
      if (!text) return
      job.buf += text
      if (job.buf.length > BUFFER_CHARS) {
        const cut = job.buf.length - BUFFER_CHARS
        job.buf = job.buf.slice(cut)
        job.dropped += cut
      }
      this.emit('output', id, text)
      if (job.urls.length < MAX_URLS && this.noteUrls(job, job.buf.slice(-(text.length + URL_OVERLAP)), false)) this.emit('changed', job.owner)
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)

    const ended = new Promise<void>((resolve) => {
      const end = (code: number | null, error?: string) => {
        // An address on the very last line, with nothing after it.
        if (job.urls.length < MAX_URLS) this.noteUrls(job, job.buf.slice(-URL_OVERLAP), true)
        if (job.state === 'running') {
          job.state = 'exited'
          job.exitCode = code
          job.endedAt = Date.now()
          if (error) take(Buffer.from(`\n${error}\n`))
          this.forget()
          this.emit('changed', job.owner)
        }
        job.child = null
        resolve()
      }
      child.once('error', (err) => end(null, `Could not run the command: ${err.message}`))
      child.once('close', (code) => end(code))
    })
    this.emit('changed', job.owner)

    const waitMs = opts.waitMs ?? START_WAIT_MS
    if (waitMs > 0) await Promise.race([ended, new Promise((r) => setTimeout(r, waitMs))])

    const first = this.readNew(job)
    if (job.state !== 'running') {
      const how = job.exitCode === 0 ? 'finished' : `exited with code ${job.exitCode ?? 'unknown'}`
      const text = `${id} ${how} right away: ${short(cmd)}${first ? `\n${first}` : '\n(no output)'}`
      return job.exitCode === 0 ? { success: true, output: text } : { success: false, output: '', error: text }
    }
    return {
      success: true,
      output: `Started in the background as ${id}: ${short(cmd)}\n`
        + `It keeps running after this step. Read its new output with shell_output {"id": "${id}"}, stop it with shell_stop {"id": "${id}"}.`
        + (first ? `\nOutput so far:\n${first}` : '\nNo output yet.'),
    }
  }

  /**
   * What a command printed since the model last read it, for shell_output.
   * Only `owner`'s own commands.
   */
  read(id: string, owner?: string): ToolResult {
    const job = this.find(id, owner)
    if (!job) return { success: false, output: '', error: notFound(id, this.list(owner)) }
    const text = this.readNew(job)
    const status = job.state === 'running'
      ? `${job.id} is running (${formatDuration(Date.now() - job.startedAt)}).`
      : job.state === 'stopped'
        ? `${job.id} was stopped.`
        : `${job.id} exited with code ${job.exitCode ?? 'unknown'}.`
    return { success: true, output: `${status}\n${text || '(no new output)'}` }
  }

  /** Stop one of `owner`'s commands, for shell_stop. */
  stopTool(id: string, owner?: string): ToolResult {
    const job = this.find(id, owner)
    if (!job) return { success: false, output: '', error: notFound(id, this.list(owner)) }
    if (job.state !== 'running') return { success: true, output: `${job.id} is not running any more (${job.state === 'stopped' ? 'stopped' : `exit code ${job.exitCode ?? 'unknown'}`}).` }
    this.stopJob(job)
    return { success: true, output: `Stopped ${job.id}: ${short(job.command)}` }
  }

  /** Stop a command (a UI's stop button); false when there is none to stop. `any`: whoever owns it. */
  stop(id: string, owner?: string, any = false): boolean {
    const job = this.find(id, owner, any)
    if (!job || job.state !== 'running') return false
    this.stopJob(job)
    return true
  }

  /** The chat ended: stop its commands and forget them. Returns how many were running. */
  stopOwner(owner: string | undefined): number {
    let n = 0
    for (const job of [...this.jobs.values()]) {
      if (job.owner !== owner) continue
      if (job.state === 'running') { this.stopJob(job, false); n++ }
      this.jobs.delete(job.id)
    }
    if (n) this.emit('changed', owner)
    return n
  }

  /** Stop every command, now. Safe to call at exit and more than once. */
  stopAll(): void {
    const owners = new Set<string | undefined>()
    for (const job of this.jobs.values()) {
      if (job.state === 'running') { this.stopJob(job, false); owners.add(job.owner) }
    }
    for (const o of owners) this.emit('changed', o)
  }

  private stopJob(job: Job, announce = true): void {
    job.state = 'stopped'
    job.endedAt = Date.now()
    job.exitCode = undefined
    if (job.child) killTree(job.child)
    this.forget()
    if (announce) this.emit('changed', job.owner)
  }

  /** Adds the new local addresses in `text` to the job's; true when there were any. */
  private noteUrls(job: Job, text: string, complete: boolean): boolean {
    const fresh = findLocalUrls(text, complete).filter((u) => !job.urls.includes(u))
    if (!fresh.length) return false
    job.urls = [...job.urls, ...fresh].slice(0, MAX_URLS)
    return true
  }

  private find(id: string, owner: string | undefined, any = false): Job | undefined {
    const key = String(id ?? '').trim()
    if (!ID.test(key)) return undefined
    const job = this.jobs.get(key)
    return job && (any || job.owner === owner) ? job : undefined
  }

  private readNew(job: Job): string {
    const total = job.dropped + job.buf.length
    const from = Math.max(job.cursor, job.dropped)
    let text = job.buf.slice(from - job.dropped)
    let note = from > job.cursor ? `[${from - job.cursor} earlier characters were dropped: only the newest ${BUFFER_CHARS / 1024} KB are kept]\n` : ''
    if (text.length > READ_MAX_CHARS) {
      note += `[${text.length - READ_MAX_CHARS} characters skipped, showing the newest]\n`
      text = text.slice(-READ_MAX_CHARS)
    }
    job.cursor = total
    return (note + text).replace(/\s+$/, '')
  }

  /** Keeps the newest KEEP_FINISHED finished commands. */
  private forget(): void {
    const done = [...this.jobs.values()].filter((j) => j.state !== 'running')
    for (const j of done.slice(0, Math.max(0, done.length - KEEP_FINISHED))) this.jobs.delete(j.id)
  }

  /** Every command ends with this process, however it ends. */
  private hookExit(): void {
    if (this.exitHooked) return
    this.exitHooked = true
    process.once('exit', () => this.stopAll())
  }
}

function view(j: Job): JobView {
  return {
    id: j.id, command: j.command, cwd: j.cwd, startedAt: j.startedAt, state: j.state,
    ...(j.endedAt !== undefined ? { endedAt: j.endedAt } : {}),
    ...(j.state === 'exited' ? { exitCode: j.exitCode ?? null } : {}),
    ...(j.urls.length ? { urls: [...j.urls] } : {}),
  }
}

function short(command: string): string {
  const one = command.replace(/\s+/g, ' ')
  return one.length > 80 ? one.slice(0, 79) + '…' : one
}

function notFound(id: string, mine: JobView[]): string {
  const list = mine.map((j) => `${j.id} (${j.state})`).join(', ')
  return `No background command "${String(id ?? '')}" in this chat.${list ? ` This chat has: ${list}.` : ' This chat has none: start one with run_shell and "background": true.'}`
}

/** The process-wide background commands. */
export const jobs = new BackgroundJobs()
