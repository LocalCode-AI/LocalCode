// Chats with other coding agents (Claude Code, Codex, Gemini CLI, opencode)
// for the desktop app. Each one is an ACP session of `localcode acp` backed by
// the agent's own ACP adapter: the client's prompts go to the agent as they
// are, its updates come back under the chat's id, and its permission requests
// go to the client's user. The chat is kept on disk so it can be reopened, and
// it sits on the hub like a LocalCode chat, so other agents can message it.

import type { ChildProcess } from 'child_process'
import { randomBytes } from 'crypto'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as path from 'path'
import { titleFrom } from '../core/ChatSession'
import { agentCommand, findProgram, launch, oneLine, releaseName, reserveName, track, untrack, type ForeignKind } from '../hub/foreign'
import type { Presence, PresenceTarget } from '../hub/presence'
import { killTree } from '../agent/tools/shell'
import { localcodeHome } from '../shared/home'
import { fromAgent } from '../shared/prompts'
import { hubMcpServer } from '../hub/mcp'
import { RpcPeer } from './rpc'
import { markSubagents } from './foreignSubagents'

export const AGENT_TITLES: Record<ForeignKind, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  opencode: 'opencode',
}

/** What it takes to use the agent, shown when it cannot start or is missing. */
export const AGENT_SETUP: Record<ForeignKind, string> = {
  claude: 'Needs Node.js (npx) and a signed in Claude Code (run `claude` once) or ANTHROPIC_API_KEY.',
  codex: 'Needs Node.js (npx) and a signed in Codex (run `codex login` once) or OPENAI_API_KEY.',
  gemini: 'Needs Gemini CLI: npm install -g @google/gemini-cli, then run `gemini` once to sign in.',
  opencode: 'Needs opencode, from opencode.ai, signed in to a provider.',
}

/** Long enough for npx to fetch an adapter the first time. */
const START_TIMEOUT_MS = 120_000
const STDERR_KEEP = 2000
/** Updates kept per chat; the oldest go first. */
const MAX_UPDATES = 4000
const ID_RE = /^a_[a-z0-9]{12}$/

export type Update = { sessionUpdate: string; [key: string]: unknown }

export interface StoredAgentChat {
  version: 1
  id: string
  agent: ForeignKind
  title: string
  cwd: string
  createdAt: number
  updatedAt: number
  /** The agent's own session id, to pick the conversation up again where the agent can. */
  remoteSessionId?: string
  /** What the client was shown, replayed on session/load. */
  updates: Update[]
  /** Opened from a session that ran in a terminal: when its transcript was read. */
  importedAt?: number
  /** Messages sent from the app; an imported chat without any may take a newer transcript. */
  appTurns?: number
}

export interface AgentChatSummary {
  id: string
  title: string
  cwd: string
  mode: 'build'
  kind: 'code'
  agent: ForeignKind
  updatedAt: number
  /** Opened from a session still open in a terminal, whose new entries show here as they come. */
  following?: boolean
}

// ── Store ─────────────────────────────────────────────────────────────────────

export const agentChatsDir = () => path.join(localcodeHome(), 'agent-chats')
export const isAgentChatId = (id: unknown): id is string => typeof id === 'string' && ID_RE.test(id)
const fileOf = (id: string) => path.join(agentChatsDir(), `${id}.json`)

export function newAgentChatId(): string {
  let s = ''
  for (const b of randomBytes(12)) s += (b % 36).toString(36)
  return 'a_' + s
}

const KINDS = new Set(Object.keys(AGENT_TITLES))

function valid(c: any, id: string): c is StoredAgentChat {
  return !!c && c.version === 1 && c.id === id && KINDS.has(c.agent) && typeof c.title === 'string'
    && typeof c.cwd === 'string' && path.isAbsolute(c.cwd) && typeof c.updatedAt === 'number' && Array.isArray(c.updates)
}

export function loadAgentChat(id: string): StoredAgentChat | null {
  if (!isAgentChatId(id)) return null
  try {
    const c = JSON.parse(fs.readFileSync(fileOf(id), 'utf-8'))
    return valid(c, id) ? c : null
  } catch {
    return null
  }
}

export function saveAgentChat(c: StoredAgentChat): void {
  if (!isAgentChatId(c.id)) throw new Error(`Invalid chat id: ${c.id}`)
  fs.mkdirSync(agentChatsDir(), { recursive: true })
  const file = fileOf(c.id)
  // Write then rename, so a crash never leaves half a chat.
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(c), 'utf-8')
  fs.renameSync(tmp, file)
}

export function deleteAgentChat(id: string): boolean {
  if (!isAgentChatId(id)) return false
  try { fs.unlinkSync(fileOf(id)); return true } catch { return false }
}

const summaryOf = (c: Pick<StoredAgentChat, 'id' | 'title' | 'cwd' | 'agent' | 'updatedAt'>): AgentChatSummary =>
  ({ id: c.id, title: c.title, cwd: c.cwd, mode: 'build', kind: 'code', agent: c.agent, updatedAt: c.updatedAt })

/** The stored chat that was opened from `agent`'s terminal session `remote`, if any. */
export function findImportedChat(agent: ForeignKind, remote: string): StoredAgentChat | null {
  let names: string[]
  try { names = fs.readdirSync(agentChatsDir()) } catch { return null }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const c = loadAgentChat(n.slice(0, -5))
    if (c && c.agent === agent && c.remoteSessionId === remote && c.importedAt !== undefined) return c
  }
  return null
}

export function listAgentChats(): AgentChatSummary[] {
  let names: string[]
  try { names = fs.readdirSync(agentChatsDir()) } catch { return [] }
  const out: AgentChatSummary[] = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const c = loadAgentChat(n.slice(0, -5))
    if (c) out.push(summaryOf(c))
  }
  return out
}

/** Which agents can start here: their command is on PATH. */
export function agentKinds(): Array<{ kind: ForeignKind; title: string; available: boolean; command: string; setup: string }> {
  return (Object.keys(AGENT_TITLES) as ForeignKind[]).map((kind) => {
    const cmd = agentCommand(kind)
    return { kind, title: AGENT_TITLES[kind], available: findProgram(cmd.command) !== null, command: cmd.command, setup: AGENT_SETUP[kind] }
  })
}

// ── A live chat ───────────────────────────────────────────────────────────────

/** What the chat needs from the ACP connection to the client. */
export interface AgentChatHost {
  update(sessionId: string, u: Update): void
  turn(sessionId: string, state: 'start' | 'end'): void
  notice(sessionId: string, severity: 'info' | 'error', text: string): void
  ask(params: any): Promise<any>
  /** The chat started or stopped following its terminal session. */
  following?(sessionId: string, on: boolean): void
}

interface Conn {
  child: ChildProcess
  peer: RpcPeer
  sessionId: string
  caps: any
  stderr: string
  ended: string | null
}

type ContentBlock = { type: string; [key: string]: unknown }

const messageOf = (e: unknown) => String((e as { message?: unknown })?.message ?? e)
const sentence = (s: string) => (/[.!?]$/.test(s) ? s : s + '.')
const textOf = (blocks: ContentBlock[]) => blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n')
/** The text of a message another agent sent, without the note LocalCode puts before it for the model. */
const withoutFromNote = (s: string) => s.replace(/^Message from the agent "[^"\n]*" \(not your user\)\.[^\n]*\n+/, '')

/** How long a followed chat waits before it writes what came in to disk. */
const FOLLOW_SAVE_MS = 2000

const isChunk = (u: Update) => (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk')
  && (u.content as any)?.type === 'text' && u._meta === undefined

/** A permission option another agent's turn may not pick for the human: "always". */
const onceOnly = (options: unknown) => (Array.isArray(options) ? options.filter((o: any) => o?.kind !== 'allow_always') : [])

export class AgentChat {
  title: string
  updatedAt: number
  private readonly createdAt: number
  private remoteSessionId: string | undefined
  private updates: Update[]
  private readonly importedAt: number | undefined
  private appTurns: number
  private conn: Conn | null = null
  /** The connection being opened, whose updates count already (a session/load replay is muted). */
  private opening: Conn | null = null
  private starting: Promise<Conn> | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private running = false
  private delivered: { hops: number; answer: string } | null = null
  private asking = 0
  private last: string | null = null
  private cancels = 0
  private muted = false
  /** The subagents this agent started, by the call that started each (foreignSubagents.ts). */
  private subagents = new Map<string, string>()
  private disposed = false
  private hubName: string
  /** The answer of the human's turn so far, for other agents reading this chat. */
  private lastText = ''
  private presenceKey = ''
  private readonly state = new EventEmitter()
  /** On disk once it has a message. */
  private stored: boolean
  /** Stops following the terminal session, while it does. */
  private following: (() => void) | null = null
  private saveTimer: NodeJS.Timeout | null = null

  constructor(
    readonly id: string,
    readonly agent: ForeignKind,
    readonly cwd: string,
    private readonly host: AgentChatHost,
    private readonly presence: Presence,
    from?: StoredAgentChat,
  ) {
    const now = Date.now()
    this.title = from?.title ?? 'New chat'
    this.createdAt = from?.createdAt ?? now
    this.updatedAt = from?.updatedAt ?? now
    this.remoteSessionId = from?.remoteSessionId
    this.updates = from?.updates.slice() ?? []
    this.importedAt = from?.importedAt
    this.appTurns = from?.appTurns ?? 0
    this.stored = !!from
    this.hubName = agent
    // On the hub under the agent's name, once it is free.
    void reserveName(agent, presence).then((name) => {
      if (this.disposed) { releaseName(name); return }
      this.hubName = name
      this.presenceKey = presence.add(this.target())
    }, () => {})
  }

  summary(): AgentChatSummary {
    const s = summaryOf({ id: this.id, title: this.title, cwd: this.cwd, agent: this.agent, updatedAt: this.updatedAt })
    return this.following ? { ...s, following: true } : s
  }

  get isFollowing(): boolean { return this.following !== null }

  /** Whether a turn runs in it right now (the agent works, or waits for an answer). */
  get busy(): boolean { return this.running }

  /**
   * An imported chat nobody wrote in from the app yet shows what its terminal session adds, as it
   * comes. `start` begins following (with what to do with new updates and when it ends by itself)
   * and returns what stops it, or null. Following again restarts it from a newer transcript.
   */
  follow(start: (onNew: (u: Update[]) => void, onEnd: () => void) => (() => void) | null): boolean {
    if (this.importedAt === undefined || this.appTurns > 0 || this.running || this.disposed) return false
    const was = this.following
    this.following = null
    was?.()
    let stop: (() => void) | null = null
    stop = start((us) => {
      if (!stop || this.following !== stop) return
      // Kept as the transcript has them, as the imported part is.
      for (const u of us) { this.record(u, false); this.host.update(this.id, u) }
      this.touch()
      this.saveSoon()
    }, () => { if (stop && this.following === stop) this.unfollow() })
    this.following = stop
    if (!was && stop) this.host.following?.(this.id, true)
    if (was && !stop) this.host.following?.(this.id, false)
    return stop !== null
  }

  /** Stops following the terminal session: the chat goes on through the agent's adapter. */
  unfollow(): void {
    const stop = this.following
    if (!stop) return
    this.following = null
    stop()
    this.flushSave()
    this.host.following?.(this.id, false)
  }

  /** The hub id, once registered. */
  hubId(): string | undefined { return this.presenceKey ? this.presence.agentId(this.presenceKey) : undefined }

  /** Writes the chat to disk now (an imported chat is kept before its first message). */
  persist(): void { this.stored = true; this.save() }

  /** The agent's own session id; for an imported chat, the terminal session's. */
  get remote(): string | undefined { return this.remoteSessionId }
  get imported(): boolean { return this.importedAt !== undefined }

  /** An imported chat nobody wrote in from the app yet takes the terminal session's newer transcript. */
  refresh(updates: Update[], updatedAt: number): boolean {
    if (this.importedAt === undefined || this.appTurns > 0 || this.running) return false
    this.updates = updates.slice()
    this.updatedAt = updatedAt
    this.save()
    return true
  }

  /** Sends what the client saw before, for session/load. */
  replay(): void {
    // Each message carries its number, as a LocalCode chat's do: two in a row (the first one's turn
    // never got an answer) stay two in the client instead of running together.
    let n = 0
    for (const u of this.updates) {
      if (u.sessionUpdate !== 'user_message_chunk' || (u as any)._meta?.localcode?.steer) { this.host.update(this.id, u); continue }
      const meta = (u as any)._meta ?? {}
      this.host.update(this.id, { ...u, _meta: { ...meta, localcode: { ...(meta.localcode ?? {}), turn: n++ } } } as Update)
    }
  }

  /** Starts the agent now, so the first prompt does not wait for it; a failure shows in the chat. */
  warmUp(): void {
    this.connect().catch((e) => { if (!this.disposed) this.host.notice(this.id, 'error', messageOf(e)) })
  }

  /** The human's prompt, passed on as it is. */
  prompt(blocks: ContentBlock[]): Promise<string> {
    // Writing here takes the chat over from the terminal.
    this.unfollow()
    const cancels = this.cancels
    return this.queue(async () => {
      const text = textOf(blocks)
      if (this.title === 'New chat' && text.trim()) this.title = titleFrom(text) || this.title
      // A message of its own: never merged into the one before it (a turn that ended without an answer).
      this.record({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } }, false)
      this.appTurns++
      this.touch()
      if (this.cancels !== cancels) return 'cancelled'
      return this.run(blocks, cancels)
    })
  }

  /**
   * Another agent's message: shown in the chat as its turn, and its answer goes back. Also a
   * coordinator's message to its thread (src/agent/threads.ts): its cards never offer "always".
   */
  deliver(text: string, from: string, hops: number): Promise<string> {
    if (this.disposed) return Promise.reject(new Error(`${this.hubName} stopped.`))
    this.unfollow()
    return this.queue(async () => {
      // A chat another agent started is named after that agent's message, as one of yours would be.
      if (this.title === 'New chat' && text.trim()) this.title = titleFrom(withoutFromNote(text)) || this.title
      this.delivered = { hops, answer: '' }
      this.host.turn(this.id, 'start')
      const shown: Update = { sessionUpdate: 'user_message_chunk', content: { type: 'text', text }, _meta: { localcode: { from } } }
      this.record(shown, false)
      this.host.update(this.id, shown)
      this.touch()
      try {
        const stop = await this.run([{ type: 'text', text: fromAgent(from, text) }], this.cancels)
        if (stop === 'cancelled') throw new Error('Cancelled.')
        if (stop === 'refusal') throw new Error(`${this.hubName} refused.`)
        return this.delivered.answer.trim()
      } finally {
        this.delivered = null
        this.host.turn(this.id, 'end')
      }
    }) as Promise<string>
  }

  cancel(): void {
    this.cancels++
    const c = this.conn
    if (c && this.running) c.peer.notify('session/cancel', { sessionId: c.sessionId })
  }

  rename(title: string): void {
    this.title = title
    this.changed()
    this.save()
  }

  /** Stops the agent and takes the chat off the hub. */
  dispose(opts: { save: boolean } = { save: true }): void {
    if (this.disposed) return
    this.disposed = true
    const stop = this.following
    this.following = null
    stop?.()
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null }
    if (opts.save) this.save()
    if (this.presenceKey) this.presence.remove(this.presenceKey)
    releaseName(this.hubName)
    this.stop()
  }

  // ── inside ──

  private queue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.chain.then(job, job)
    this.chain = run.catch(() => {})
    return run
  }

  private async run(prompt: ContentBlock[], cancels: number): Promise<string> {
    this.running = true
    this.changed()
    try {
      const c = await this.connect()
      if (this.cancels !== cancels) return 'cancelled'
      const blocks = supported(prompt, c.caps)
      if (blocks.length < prompt.length) this.host.notice(this.id, 'info', `${AGENT_TITLES[this.agent]} cannot take some of the attached files, so they were left out.`)
      const r = await c.peer.request<{ stopReason?: unknown }>('session/prompt', { sessionId: c.sessionId, prompt: blocks }).catch((e) => {
        throw new Error(this.conn === c ? sentence(messageOf(e)) : `${AGENT_TITLES[this.agent]} stopped: ${c.ended ?? 'its process ended.'}`)
      })
      return typeof r?.stopReason === 'string' ? r.stopReason : 'end_turn'
    } finally {
      this.running = false
      this.touch()
      this.save()
      this.changed()
    }
  }

  private connect(): Promise<Conn> {
    if (this.conn) return Promise.resolve(this.conn)
    if (this.disposed) return Promise.reject(new Error('This chat was closed.'))
    this.starting ??= this.open().finally(() => { this.starting = null })
    return this.starting
  }

  private async open(): Promise<Conn> {
    const title = AGENT_TITLES[this.agent]
    const fail = (why: string) => new Error(`Could not start ${title}: ${why} ${AGENT_SETUP[this.agent]}`)
    const cmd = agentCommand(this.agent)
    const program = findProgram(cmd.command)
    if (!program) throw fail(`${cmd.command} was not found.`)
    if (!fs.existsSync(this.cwd)) throw fail(`the folder ${this.cwd} is gone.`)
    const child = launch(program, cmd.args, this.cwd, { ...process.env, LOCALCODE_AGENT_NAME: this.hubName })
    const c: Conn = { child, peer: new RpcPeer(child.stdout!, child.stdin!), sessionId: '', caps: {}, stderr: '', ended: null }
    const tracked = { kill: () => killTree(child) }
    track(tracked)
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (d: string) => { c.stderr = (c.stderr + d).slice(-STDERR_KEEP) })
    const gone = (why: string) => {
      c.ended ??= why
      untrack(tracked)
      if (this.conn !== c) return
      this.conn = null
      if (!this.disposed) this.host.notice(this.id, 'info', `${title} stopped. It starts again with your next message.`)
    }
    child.once('error', (e) => gone(sentence(e.message)))
    child.once('exit', (code, signal) => gone(code !== null ? `it exited with code ${code}.` : `it was stopped (${signal}).`))
    c.peer.onNotification('session/update', (p: any) => this.onUpdate(c, p))
    c.peer.onRequest('session/request_permission', (p: any) => this.permission(p))
    this.opening = c
    c.peer.onClose(() => { killTree(child); gone(c.ended ?? 'its output closed.') })

    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${START_TIMEOUT_MS / 1000} s.`)), START_TIMEOUT_MS)
    })
    try {
      await Promise.race([late, (async () => {
        const init = await c.peer.request<any>('initialize', {
          protocolVersion: 1,
          // Files and commands stay with the agent's own tools.
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'localcode', title: 'LocalCode' },
        })
        c.caps = init?.agentCapabilities ?? {}
        // With the hub on, the agent gets agents_list, agent_send and agent_read as its own tools.
        const mcp = this.presence.enabled() ? hubMcpServer(this.hubName) : null
        const mcpServers = mcp ? [mcp] : []
        if (this.remoteSessionId && c.caps.loadSession) {
          // Its replay is what the client has shown already.
          this.muted = true
          try {
            await c.peer.request('session/load', { sessionId: this.remoteSessionId, cwd: this.cwd, mcpServers })
            c.sessionId = this.remoteSessionId
            return
          } catch {
            // Gone on the agent's side: a new session below.
          } finally {
            this.muted = false
          }
        }
        const s = await c.peer.request<{ sessionId?: unknown }>('session/new', { cwd: this.cwd, mcpServers })
        if (typeof s?.sessionId !== 'string' || !s.sessionId) throw new Error('it opened no session.')
        if (this.remoteSessionId) this.host.notice(this.id, 'info', `${title} starts a new session here: it does not remember the messages above.`)
        c.sessionId = s.sessionId
        this.remoteSessionId = s.sessionId
      })()])
    } catch (e) {
      killTree(child)
      untrack(tracked)
      // The pipe closes before the process reports its exit.
      await new Promise((r) => setTimeout(r, 300))
      const said = c.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1)
      const why = c.ended ?? sentence(messageOf(e))
      throw fail(said ? `${why} It said: ${oneLine(said)}` : why)
    } finally {
      clearTimeout(timer)
      this.opening = null
    }
    if (this.disposed) { killTree(child); untrack(tracked); throw new Error('This chat was closed.') }
    this.conn = c
    this.save()
    return c
  }

  private onUpdate(c: Conn, p: any): void {
    if (c !== this.conn && c !== this.opening) return
    if (this.muted || typeof p?.sessionId !== 'string' || (c.sessionId && p.sessionId !== c.sessionId)) return
    const u = p.update
    if (!u || typeof u.sessionUpdate !== 'string') return
    // Its modes are its own (default, plan, ...), not LocalCode's build, plan and debug.
    if (u.sessionUpdate === 'current_mode_update') return
    // A subagent's steps hang under its call, as LocalCode's own do (foreignSubagents.ts).
    const marked = markSubagents(u, this.subagents)
    if (!marked) return
    if (this.delivered && u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') this.delivered.answer += String(u.content.text ?? '')
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && !this.delivered) this.lastText += String(u.content.text ?? '')
    this.record(marked)
    this.host.update(this.id, marked)
  }

  private async permission(p: any): Promise<unknown> {
    const options = this.delivered ? onceOnly(p?.options) : Array.isArray(p?.options) ? p.options : []
    this.asking++
    this.changed()
    try {
      const r = await this.host.ask({ ...p, sessionId: this.id, options })
      const o = r?.outcome
      // Only an option that was offered.
      if (o?.outcome === 'selected' && options.some((x: any) => x?.optionId === o.optionId)) return { outcome: o }
      return { outcome: { outcome: 'cancelled' } }
    } catch {
      return { outcome: { outcome: 'cancelled' } }
    } finally {
      this.asking--
      this.changed()
    }
  }

  private record(u: Update, merge = true): void {
    const prev = this.updates.at(-1)
    if (merge && prev && isChunk(u) && isChunk(prev) && prev.sessionUpdate === u.sessionUpdate) {
      const pc = prev.content as { type: 'text'; text: string }
      this.updates[this.updates.length - 1] = { ...prev, content: { type: 'text', text: pc.text + String((u.content as any).text ?? '') } }
    } else {
      this.updates.push(u)
    }
    if (u.sessionUpdate === 'user_message_chunk') this.lastText = ''
    if (this.updates.length > MAX_UPDATES) this.updates.splice(0, this.updates.length - MAX_UPDATES)
  }

  private touch(): void { this.updatedAt = Date.now() }

  /** A followed chat gets many small updates: they are written together. */
  private saveSoon(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => { this.saveTimer = null; if (!this.disposed) this.save() }, FOLLOW_SAVE_MS)
    this.saveTimer.unref?.()
  }

  private flushSave(): void {
    if (!this.saveTimer) return
    clearTimeout(this.saveTimer)
    this.saveTimer = null
    this.save()
  }

  private save(): void {
    if (!this.stored && !this.updates.some((u) => u.sessionUpdate === 'user_message_chunk')) return
    try {
      saveAgentChat({
        version: 1, id: this.id, agent: this.agent, title: this.title, cwd: this.cwd,
        createdAt: this.createdAt, updatedAt: this.updatedAt, remoteSessionId: this.remoteSessionId, updates: this.updates,
        ...(this.importedAt !== undefined ? { importedAt: this.importedAt, appTurns: this.appTurns } : {}),
      })
      this.stored = true
    } catch {
      // Not kept: the chat still works while the app runs.
    }
  }

  private stop(): void {
    const c = this.conn
    this.conn = null
    if (c) killTree(c.child)
  }

  private changed(): void { this.state.emit('state') }

  private target(): PresenceTarget {
    return {
      kind: 'foreign',
      name: () => this.hubName,
      cwd: () => this.cwd,
      running: () => this.running,
      waitingForPermission: () => this.asking > 0,
      hops: () => this.delivered?.hops ?? 0,
      lastAnswer: () => this.last ?? (this.lastText.trim() || null),
      on: (event, fn) => { this.state.on(event, fn) },
      deliver: (text, from, hops) => this.deliver(text, from, hops).then((a) => { this.last = a; return a }),
    }
  }
}

/** The prompt blocks the agent said it takes; text and resource links always. */
function supported(blocks: ContentBlock[], caps: any): ContentBlock[] {
  const pc = caps?.promptCapabilities ?? {}
  return blocks.filter((b) => b.type === 'text' || b.type === 'resource_link'
    || (b.type === 'image' && pc.image) || (b.type === 'audio' && pc.audio) || (b.type === 'resource' && pc.embeddedContext))
}
