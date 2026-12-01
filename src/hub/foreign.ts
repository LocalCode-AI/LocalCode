// Other coding agents (Claude Code, Codex, Gemini CLI, opencode), started
// through their ACP adapters. LocalCode is the ACP client here: it spawns the
// agent, opens one session, puts it on the hub as a 'foreign' agent and turns
// each delivery into a session/prompt. The agent's permission requests go to a
// human (its owner); LocalCode never answers them by itself.

import { spawn, type ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import { statSync } from 'fs'
import { delimiter, extname, isAbsolute, join, resolve } from 'path'
import { RpcPeer } from '../acp/rpc'
import { killTree } from '../agent/tools/shell'
import { ConfigManager } from '../config/ConfigManager'
import { fromAgent } from '../shared/prompts'
import { hubMcpServer } from './mcp'
import { Presence, type PresenceTarget } from './presence'
import type { PermissionAsk } from './types'

export const FOREIGN_KINDS = ['claude', 'codex', 'gemini', 'opencode'] as const
export type ForeignKind = (typeof FOREIGN_KINDS)[number]

export interface AgentCommand { command: string; args: string[] }

/**
 * The ACP adapters. Zed's npm packages for Claude Code and Codex moved to
 * @agentclientprotocol; Gemini CLI calls the flag --acp now (--experimental-acp
 * is deprecated). `config.agents.commands` replaces any of them.
 * The npm adapters stay on their current major version (`@2` is the range ^2;
 * written without the caret, which cmd.exe reads as an escape): a new major
 * only runs once LocalCode is updated for it.
 */
export const DEFAULT_COMMANDS: Record<ForeignKind, AgentCommand> = {
  claude: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0'] },
  codex: { command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp@2'] },
  gemini: { command: 'gemini', args: ['--acp'] },
  opencode: { command: 'opencode', args: ['acp'] },
}

/** Long enough for npx to fetch an adapter the first time. */
const START_TIMEOUT_MS = 120_000
/** How long a permission request waits for the human before it is denied. */
export const PERMISSION_TIMEOUT_MS = 5 * 60_000
const STDERR_KEEP = 2000
const TITLE_MAX = 200

export const isForeignKind = (k: unknown): k is ForeignKind => FOREIGN_KINDS.includes(k as ForeignKind)
export const unknownKind = (k: string) => `Unknown agent "${k}". Use one of: ${FOREIGN_KINDS.join(', ')}.`

/** The command for `kind`: the one in config.agents.commands, else the built-in one. */
export function agentCommand(kind: ForeignKind): AgentCommand {
  const o = ConfigManager.getInstance().get().agents?.commands?.[kind]
  if (o && typeof o.command === 'string' && o.command.trim()) {
    return { command: o.command, args: Array.isArray(o.args) ? o.args.map(String) : [] }
  }
  return DEFAULT_COMMANDS[kind]
}

/** The human who answers the agent's permission requests. */
export interface ForeignOwner { askPermission(req: PermissionAsk): Promise<'allow' | 'deny'> }

export interface StartOptions {
  presence?: Presence
  permissionTimeoutMs?: number
}

const isFile = (p: string) => { try { return statSync(p).isFile() } catch { return false } }

/** The program `command` runs, found on PATH (with Windows' .cmd/.exe endings); null when missing. */
export function findProgram(command: string): string | null {
  const win = process.platform === 'win32'
  const exts = win ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : []
  // On Windows a name without an ending is never the program: `npx` next to npx.cmd is a shell script.
  const hasExt = !win || exts.some((e) => e.toLowerCase() === extname(command).toLowerCase())
  const pick = (base: string) => (hasExt ? [base] : exts.map((e) => base + e)).find(isFile) ?? null
  if (isAbsolute(command) || /[\\/]/.test(command)) return pick(resolve(command))
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const found = dir ? pick(join(dir, command)) : null
    if (found) return found
  }
  return null
}

/** One argument on a cmd.exe command line. */
const cmdQuote = (a: string) => (/^[\w@+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`)

export function launch(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const win = process.platform === 'win32'
  // Its own process group on POSIX, so killTree takes the whole tree.
  const opts = { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !win }
  // .cmd launchers (npx) only start through a shell on Windows, and Node does
  // not quote arguments for one: the command line is built here.
  if (win && /\.(cmd|bat)$/i.test(program)) return spawn([program, ...args].map(cmdQuote).join(' '), { ...opts, shell: true })
  return spawn(program, args, opts)
}

/** A title from the agent as one short line: it ends up on a permission card. */
export function oneLine(s: string): string {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > TITLE_MAX ? t.slice(0, TITLE_MAX - 1).trimEnd() + '…' : t
}

const messageOf = (e: unknown) => String((e as { message?: unknown })?.message ?? e)
const sentence = (s: string) => (/[.!?]$/.test(s) ? s : s + '.')
const delay = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref() })

// ── Running agents ──────────────────────────────────────────────────────────

/** Everything this process started that must not outlive it. */
const running = new Set<{ kill(): void; stop?(): Promise<void> }>()
/** Names taken by agents of this process, lower case, so two starts at once never pick the same. */
const reserved = new Set<string>()
let exitHook = false

/**
 * SIGHUP (terminal closed) and SIGTERM end Node without its 'exit' event, which
 * would leave the agents' trees behind (they run in their own process group).
 * Where nobody handles them yet, they exit through it instead (128 + signal number).
 */
export function exitOnSignals(): void {
  for (const [sig, n] of [['SIGHUP', 1], ['SIGTERM', 15]] as const) {
    if (process.listenerCount(sig) === 0) process.on(sig, () => process.exit(128 + n))
  }
}

/** The agents live as long as this process: their trees go with it. */
export function track(a: { kill(): void; stop?(): Promise<void> }): void {
  running.add(a)
  if (exitHook) return
  exitHook = true
  process.on('exit', () => { for (const x of [...running]) x.kill() })
  exitOnSignals()
}

export function untrack(a: { kill(): void }): void { running.delete(a as never) }

/** Stops every foreign agent this process started. */
export async function stopAllForeign(): Promise<void> {
  await Promise.all([...running].map((a) => (a.stop ? a.stop() : a.kill())))
}

/** Gives back a name reserveName handed out. */
export function releaseName(name: string): void { reserved.delete(name.toLowerCase()) }

/** The kind's name, or "claude 2" and so on when another agent on the hub has it. */
export async function reserveName(kind: ForeignKind, presence: Presence): Promise<string> {
  const taken = new Set([...(await presence.list()).map((a) => a.name.toLowerCase()), ...reserved])
  let name: string = kind
  for (let n = 2; taken.has(name); n++) name = `${kind} ${n}`
  reserved.add(name)
  return name
}

interface Job {
  text: string
  from: string
  hops: number
  chunks: string
  resolve: (answer: string) => void
  reject: (err: Error) => void
}

/**
 * A started agent. Events: 'delivery' {from, text} when a prompt goes to it,
 * 'answer' {from, text} and 'failed' {from, error} when it ends, 'permission'
 * {title, allowed} for each request answered, 'exit' when the process is gone.
 */
export class ForeignAgent extends EventEmitter {
  /** Its id on the hub. */
  id = ''
  /** Resolves when the process is gone. */
  readonly exited: Promise<void>
  private readonly peer: RpcPeer
  private sessionId = ''
  private key: string | undefined
  private readonly queue: Job[] = []
  private current: Job | null = null
  private last: string | null = null
  private asking = 0
  private readonly titles = new Map<string, string>()
  private stderr = ''
  private ended: string | null = null
  private gone = false
  private killed = false
  private readonly state = new EventEmitter()
  /** Aborts when it stops: its open permission requests close with it. */
  private readonly life = new AbortController()

  constructor(
    readonly kind: ForeignKind,
    readonly name: string,
    readonly cwd: string,
    private readonly child: ChildProcess,
    private readonly owner: ForeignOwner,
    private readonly presence: Presence,
    private readonly permissionTimeoutMs: number,
  ) {
    super()
    let done!: () => void
    this.exited = new Promise((r) => { done = r })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (d: string) => { this.stderr = (this.stderr + d).slice(-STDERR_KEEP) })
    child.once('error', (e) => {
      this.ended ??= sentence(e.message)
      this.shutdown()
      done()
    })
    child.once('exit', (code, signal) => {
      this.ended ??= code !== null ? `it exited with code ${code}.` : `it was stopped (${signal}).`
      this.shutdown()
      done()
    })
    this.peer = new RpcPeer(child.stdout!, child.stdin!)
    this.peer.onNotification('session/update', (p: any) => this.update(p))
    this.peer.onRequest('session/request_permission', (p: any) => this.permission(p))
    // Its output is gone: it cannot answer any more, whatever the process does.
    this.peer.onClose(() => this.kill())
  }

  get pid(): number | undefined { return this.child.pid }

  /** initialize, session/new, then onto the hub. */
  async open(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs)
    })
    try {
      await Promise.race([late, (async () => {
        await this.peer.request('initialize', {
          protocolVersion: 1,
          // Files and commands stay with the agent's own tools.
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'localcode', title: 'LocalCode' },
        })
        // It gets agents_list, agent_send and agent_read as its own tools, under its hub name.
        const mcp = hubMcpServer(this.name)
        const s = await this.peer.request<{ sessionId?: unknown }>('session/new', { cwd: this.cwd, mcpServers: mcp ? [mcp] : [] })
        if (typeof s?.sessionId !== 'string' || !s.sessionId) throw new Error('it opened no session.')
        this.sessionId = s.sessionId
        if (this.gone) throw new Error(this.ended ?? 'it stopped.')
        this.key = this.presence.add(this.target())
        this.id = await this.presence.registration(this.key)
      })()])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Why it could not start: how the process ended, and the last thing it printed. */
  async failure(err: unknown): Promise<string> {
    // The pipe closes before the process reports its exit.
    await Promise.race([this.exited, delay(300)])
    if (this.ended === null) return sentence(messageOf(err))
    const said = this.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1)
    return said ? `${this.ended} It said: ${oneLine(said)}` : this.ended
  }

  /** Stops the agent and takes it off the hub. */
  async stop(): Promise<void> {
    this.kill()
    await Promise.race([this.exited, delay(3000)])
  }

  /** Kills the process tree now. Synchronous, so it works at exit. */
  kill(): void {
    if (!this.killed) {
      this.killed = true
      killTree(this.child)
    }
    this.shutdown()
  }

  private shutdown(): void {
    if (this.gone) return
    this.gone = true
    untrack(this)
    reserved.delete(this.name.toLowerCase())
    this.life.abort()
    const stopped = new Error(`${this.name} stopped.`)
    // Every accepted delivery is completed, or its sender stays busy.
    for (const job of this.queue.splice(0)) job.reject(stopped)
    // The running one too, at once: a grandchild may hold the pipe open a while.
    this.current?.reject(stopped)
    // Off the hub only once those completions went out: leaving first would tell
    // their senders "left" instead of why.
    const key = this.key
    if (key) setImmediate(() => this.presence.remove(key))
    this.emit('exit')
  }

  private target(): PresenceTarget {
    return {
      kind: 'foreign',
      name: () => this.name,
      cwd: () => this.cwd,
      running: () => this.current !== null,
      waitingForPermission: () => this.asking > 0,
      hops: () => this.current?.hops ?? 0,
      lastAnswer: () => this.last,
      on: (event, fn) => { this.state.on(event, fn) },
      deliver: (text, from, hops) => this.deliver(text, from, hops),
    }
  }

  private changed(): void { this.state.emit('state') }

  private deliver(text: string, from: string, hops: number): Promise<string> {
    if (this.gone) return Promise.reject(new Error(`${this.name} stopped.`))
    return new Promise((resolve, reject) => {
      this.queue.push({ text, from, hops, chunks: '', resolve, reject })
      this.next()
    })
  }

  /** Runs the next delivery; the agent gets one prompt at a time. */
  private next(): void {
    if (this.current || this.gone) return
    const job = this.queue.shift()
    if (!job) return
    this.current = job
    this.changed()
    this.emit('delivery', { from: job.from, text: job.text })
    // Marked as another agent's words, as LocalCode's own chats get them.
    const prompt = [{ type: 'text', text: fromAgent(job.from, job.text) }]
    this.peer.request<{ stopReason?: unknown }>('session/prompt', { sessionId: this.sessionId, prompt }).then(
      (r) => {
        if (r?.stopReason === 'cancelled') throw new Error('Cancelled.')
        if (r?.stopReason === 'refusal') throw new Error(`${this.name} refused.`)
        return job.chunks.trim()
      },
      (e) => { throw new Error(this.gone ? `${this.name} stopped.` : sentence(messageOf(e))) },
    ).then(
      (answer) => {
        this.last = answer
        this.end(job)
        job.resolve(answer)
        this.emit('answer', { from: job.from, text: answer })
      },
      (err: Error) => {
        // Only a turn that ended normally leaves an answer to read.
        this.last = null
        this.end(job)
        job.reject(err)
        this.emit('failed', { from: job.from, error: err.message })
      },
    )
  }

  private end(job: Job): void {
    if (this.current === job) this.current = null
    this.titles.clear()
    this.changed()
    this.next()
  }

  private update(p: any): void {
    if (!this.sessionId || p?.sessionId !== this.sessionId) return
    const u = p.update ?? {}
    if (u.sessionUpdate === 'agent_message_chunk') {
      if (this.current && u.content?.type === 'text' && typeof u.content.text === 'string') this.current.chunks += u.content.text
    } else if ((u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && typeof u.toolCallId === 'string' && typeof u.title === 'string') {
      // A request may name only the call; its title came with the call.
      this.titles.set(u.toolCallId, u.title)
    }
  }

  /** The human decides; no answer in time is a deny. "Always" is never chosen. */
  private async permission(p: any): Promise<unknown> {
    const tc = p?.toolCall ?? {}
    const raw = typeof tc.title === 'string' && tc.title.trim() ? tc.title : this.titles.get(tc.toolCallId)
    const title = oneLine(raw ?? '') || 'use a tool'
    const options: Array<{ optionId: string; kind?: unknown }> = Array.isArray(p?.options)
      ? p.options.filter((o: any) => typeof o?.optionId === 'string')
      : []
    // No answer in time, or the agent stopped: denied, and the owner's card closes.
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), this.permissionTimeoutMs)
    const onStop = () => ctl.abort()
    const timedOut = new Promise<'deny'>((r) => ctl.signal.addEventListener('abort', () => r('deny'), { once: true }))
    this.life.signal.addEventListener('abort', onStop, { once: true })
    if (this.life.signal.aborted) ctl.abort()
    this.asking++
    this.changed()
    let allowed = false
    try {
      const ask = this.owner.askPermission({ agent: this.name, title, reason: `${this.kind} wants to: ${title}`, signal: ctl.signal })
      allowed = (await Promise.race([ask, timedOut])) === 'allow'
    } catch {
      allowed = false
    } finally {
      clearTimeout(timer)
      this.life.signal.removeEventListener('abort', onStop)
      this.asking--
      this.changed()
    }
    this.emit('permission', { title, allowed })
    const pick = allowed
      ? options.find((o) => o.kind === 'allow_once')
      : options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always')
    return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } }
  }
}

/**
 * Starts the agent `kind` in `cwd` and puts it on the hub. Rejects with
 * "Could not start <kind>: ..." when the command is missing or the agent does
 * not come up.
 */
export async function startForeign(kind: ForeignKind, cwd: string, owner: ForeignOwner, opts: StartOptions = {}): Promise<ForeignAgent> {
  const presence = opts.presence ?? Presence.get()
  const fail = (why: string) => new Error(`Could not start ${kind}: ${why}`)
  if (!presence.enabled()) throw new Error('The agent hub is turned off.')
  const cmd = agentCommand(kind)
  const program = findProgram(cmd.command)
  if (!program) throw fail(`${cmd.command} was not found.`)
  let name: string
  try {
    name = await reserveName(kind, presence)
  } catch (e) {
    throw fail(sentence(messageOf(e)))
  }
  let agent: ForeignAgent | undefined
  try {
    // The agent's own `localcode agents send` goes out under its hub name.
    const child = launch(program, cmd.args, cwd, { ...process.env, LOCALCODE_AGENT_NAME: name })
    agent = new ForeignAgent(kind, name, cwd, child, owner, presence, opts.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS)
    track(agent)
    await agent.open(START_TIMEOUT_MS)
    return agent
  } catch (e) {
    reserved.delete(name.toLowerCase())
    const why = agent ? await agent.failure(e) : sentence(messageOf(e))
    agent?.kill()
    throw fail(why)
  }
}
