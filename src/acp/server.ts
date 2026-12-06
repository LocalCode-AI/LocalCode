// `localcode acp`: an Agent Client Protocol v1 agent on stdin/stdout. Each ACP
// session is a ChatSession; its events become `session/update` notifications
// and its permission prompts `session/request_permission` requests. The
// `_localcode/*` methods give the desktop app what the TUI has: chats,
// settings, models, undo, file completion and the update check.

import { existsSync } from 'fs'
import { basename, isAbsolute, resolve } from 'path'
import { fileURLToPath } from 'url'
import { checkpoints } from '../agent/checkpoints'
import { isRewindMode } from '../core/rewind'
import { ConfigManager } from '../config/ConfigManager'
import { ChatSession, OUTPUT_TAIL, type ChatSessionOptions } from '../core/ChatSession'
import { deleteChat, listChats, loadChat, renameChat, type ChatKind } from '../core/chatStore'
import type { ChatEvent, ChatMode, DiffInfo, ErrorCode, PermissionChoice, QueueState, StopReason } from '../core/events'
import { Presence, sessionTarget } from '../hub/presence'
import { HUB_ERROR } from '../hub/types'
import { DEFAULT_URLS, LLMRouter } from '../llm/LLMRouter'
import { listCwdFiles, loadAttachment } from '../shared/attachments'
import { SETTINGS } from '../shared/settings'
import type { AppConfig, Attachment, LLMConfig } from '../shared/types'
import { checkForUpdate } from '../shared/updateChecker'
import { fuzzyScore } from '../shared/utils'
import { getAppVersion } from '../shared/version'
import { reservedCommands, enabledSkills, discoverSkills, readSkill, isEditableSkill, saveSkill, deleteSkill } from '../skills/skills'
import { CHAT_REFUSAL } from '../agent/AgentRuntime'
import { TASK_TOOL } from '../agent/subagents'
import { isForeignKind, unknownKind } from '../hub/foreign'
import { AgentChat, agentKinds, deleteAgentChat, findImportedChat, isAgentChatId, listAgentChats, loadAgentChat, newAgentChatId } from './agentChats'
import { followExternalSession, listExternalSessions, readExternalSession, type ExternalSession } from './externalSessions'
import { ACP_COMMANDS, parseSlashCommand, runSlashCommand } from './commands'
import { RPC, RpcPeer } from './rpc'
import { acpToolKind, acpToolTitle } from './toolKinds'
import { hookViews } from '../hooks-runtime'
import { ruleLabel, setUserRules, validateRules } from '../security/permissionRules'
import { isMcpTool, mcp } from '../mcp/manager'
import { addTemplate, templateViews } from '../mcp/templates'
import { registerWorktree, withWorktree } from './worktree'
import { registerContext } from './context'
import { registerUsage } from './usage'
import { registerSearch } from './search'
import { registerMemory } from './memory'
import { registerAdvent } from './advent'
import { registerSubagents } from './subagentFiles'
import { AcceptEdits, acceptsEdit } from './acceptEdits'
import { DiscordStatus } from './discord'
import { conflictText, usableCommands } from '../skills/customCommands'
import { registerJobs } from './jobs'
import { queueNotice, registerQueue } from './queue'
import { registerThinking } from './thinking'
import { goalNotice, registerGoal } from './goal'
import type { GoalView } from '../core/goal'
import { jobs } from '../agent/tools/background'
import { registerBtw } from './btw'
import { forkSession, registerFork } from './fork'
import { ClientAsks, TurnWatch } from './reattach'
import { btwQuestion, type BtwAsker } from '../core/btw'
import { forkCommand } from '../core/fork'
import { THREADS_FROM, threads, type ForeignSink, type ForeignThread, type ThreadHost } from '../agent/threads'
import { registerThreads } from './threads'
import { registerAutomations, type AutomationsOptions } from './automations'
import { allowsWithoutAsking } from '../automations/run'
import { registerVoice } from './voice'
import { registerChanges } from './changes'
import { registerPreview } from './preview'

export interface AcpServerOptions {
  createSession?: (o: ChatSessionOptions) => ChatSession
  /** Where the chats meet other agents; default: the process-wide one. */
  presence?: Presence
  /** Side questions (/btw): tests pass a fake model; default: the chat's model. */
  btwAsker?: (session: ChatSession) => BtwAsker
  /**
   * The automations' clock (src/acp/automations.ts): it starts when the desktop app connects.
   * Tests pass their own time and timers, or false to never start it.
   */
  automationClock?: AutomationsOptions['clock'] | false
}

export interface AcpServer {
  peer: RpcPeer
  /** Stop every turn and save every chat; safe to call more than once. */
  shutdown(): void
}

/** ACP's "resource not found". */
const NOT_FOUND = -32002
const OUTPUT_THROTTLE_MS = 100
const COMPLETE_LIMIT = 50

const MODES: Array<{ id: ChatMode; name: string }> = [
  { id: 'build', name: 'Build' },
  { id: 'plan', name: 'Plan' },
  { id: 'debug', name: 'Debug' },
]

const PERMISSION_OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'always', name: 'Always in this folder', kind: 'allow_always' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
]

type Update = { sessionUpdate: string; [key: string]: unknown }
  | { sessionUpdate: 'notice'; severity: 'info' | 'error'; title: string; code?: ErrorCode }

/**
 * Your own commands (~/.localcode/commands, a trusted project's .localcode/commands) and enabled
 * skills as slash commands for the client's menu; built-ins and plugin commands keep their names,
 * and a command wins over a skill of the same name. `cwd` null: the user's only.
 */
function skillCommands(cwd: string | null) {
  const reserved = reservedCommands()
  const own = usableCommands(cwd, reserved).commands
  const taken = new Set(own.map((c) => c.name))
  return [
    ...own.map((c) => ({
      name: c.name, description: c.description.slice(0, 100),
      ...(c.takesArguments ? { input: { hint: c.argumentHint || 'what to pass to it' } } : {}),
    })),
    ...enabledSkills(cwd)
      .filter((s) => !reserved.has(s.name) && !taken.has(s.name))
      .map((s) => ({ name: s.name, description: s.description.slice(0, 100), input: { hint: 'what to do with it' } })),
  ]
}

const fail = (code: number, message: string) => ({ code, message })
const badParams = (message: string) => fail(RPC.INVALID_PARAMS, message)
const textBlock = (text: string) => ({ type: 'text', text })

/** What a thread with another agent reports to its coordinator's board: its steps and its words. */
function threadNews(sink: ForeignSink | undefined, u: Update): void {
  if (!sink) return
  const x = u as any
  if (x.sessionUpdate === 'tool_call' && typeof x.title === 'string') sink.step(x.title)
  else if (x.sessionUpdate === 'agent_message_chunk' && x.content?.type === 'text') sink.text(String(x.content.text ?? ''))
}
const isMode = (m: unknown): m is ChatMode => MODES.some((x) => x.id === m)
const isChoice = (c: unknown): c is PermissionChoice => c === 'allow' || c === 'always' || c === 'rule' || c === 'deny'

/** Longest command an "Always allow ..." button names before it is cut. */
const RULE_LABEL_MAX = 48

/** The options of a permission card: "Always allow <command>" when the event offers a rule. */
export function permissionOptions(e: { once?: true; rule?: string; tool?: string }) {
  if (e.once) return PERMISSION_OPTIONS.filter((o) => o.optionId !== 'always')
  // An MCP server's tool reaches beyond the folder: trusting it does not cover the tool.
  const mcpTool = !!e.tool && isMcpTool(e.tool)
  const base = mcpTool ? PERMISSION_OPTIONS.filter((o) => o.optionId !== 'always') : PERMISSION_OPTIONS
  if (!e.rule) return base
  const label = ruleLabel(e.rule)
  const name = mcpTool && e.rule === e.tool
    ? 'Always allow this tool'
    : `Always allow ${label.length > RULE_LABEL_MAX ? label.slice(0, RULE_LABEL_MAX - 1) + '…' : label}`
  return [base[0], { optionId: 'rule', name, kind: 'allow_always' }, ...base.slice(1)]
}

const tail = (s: string) => s.slice(-OUTPUT_TAIL)

/** ACP wants absolute paths, and no old text for a file that is new. */
function diffContent(d: DiffInfo, cwd: string) {
  return { type: 'diff', path: resolve(cwd, d.path), oldText: d.isNew ? null : d.oldText, newText: d.newText }
}

/**
 * write_file to a file that does not exist yet has no preview: its content is
 * the diff. An existing file without one (it could not be read) shows none,
 * rather than passing for a new file.
 */
function permissionDiff(e: Extract<ChatEvent, { kind: 'permission' }>, cwd: string): DiffInfo | undefined {
  if (e.diff) return e.diff
  if (!cwd || e.tool !== 'write_file' || typeof e.args.path !== 'string' || !e.args.path) return undefined
  if (existsSync(resolve(cwd, e.args.path))) return undefined
  return { path: e.args.path, oldText: '', newText: String(e.args.content ?? ''), isNew: true }
}

interface ToolState { output: string; lastSent: number; timer: ReturnType<typeof setTimeout> | null }

interface MapperContext {
  sessionId: string
  cwd(): string
  /** Live events ask for permission and throttle output; a replay only redraws. */
  live: boolean
  send(update: Update): void
  notices(): boolean
  usageSize(): number | Promise<number>
  ask(e: Extract<ChatEvent, { kind: 'permission' }>): void
  /** A turn another agent started begins or ends: the client sent no session/prompt for it. */
  turn(state: 'start' | 'end'): void
}

/** Turns one session's ChatEvents into ACP session updates. */
class UpdateMapper {
  /** Tool calls the client has seen and that have not finished yet. */
  private tools = new Map<string, ToolState>()
  /** Foreign agents' permission cards a replay showed and no answer closed. */
  private asks = new Set<string>()
  /** A live turn that a delivered prompt started is running. */
  private delivered = false
  /** Your messages replayed so far: each carries its number, the turn `_localcode/rewind` names. */
  private own = 0

  constructor(private readonly ctx: MapperContext) {}

  push(e: ChatEvent): void {
    const { ctx } = this
    switch (e.kind) {
      case 'user':
        // A delivered prompt starts a turn the client did not ask for: say so before its message.
        if (ctx.live && e.from !== undefined && !this.delivered) {
          this.delivered = true
          ctx.turn('start')
        }
        // A live prompt is already on the client's screen; only other senders' are news,
        // and yours that waited in the queue (the client shows those as waiting until now).
        if (!ctx.live || e.from !== undefined || e.queued || e.goal) {
          ctx.send({
            sessionUpdate: 'user_message_chunk', content: textBlock(e.text),
            // Each replayed message of yours is a message of its own, even two in a row.
            // goal: the chat's goal (/goal) sent it, a turn no session/prompt asked for.
            _meta: { localcode: e.from !== undefined ? { from: e.from } : ctx.live ? { queued: true, ...(e.late ? { late: true } : {}), ...(e.goal ? { goal: true } : {}) } : { turn: this.own++, ...(e.goal ? { goal: true } : {}) } },
          })
        }
        return
      case 'steer':
        // A message sent into the turn, now with the model: never one rewind goes back to.
        return ctx.send({ sessionUpdate: 'user_message_chunk', content: textBlock(e.text), _meta: { localcode: { steer: true } } })
      case 'text': return ctx.send({ sessionUpdate: 'agent_message_chunk', content: textBlock(e.delta) })
      case 'thought': return ctx.send({ sessionUpdate: 'agent_thought_chunk', content: textBlock(e.delta) })
      case 'error':
        if (ctx.notices()) {
          const title = e.message.split(/\r?\n/).find((l) => l.trim())?.trim() ?? 'Error'
          return ctx.send({ sessionUpdate: 'notice', severity: 'error', title, ...(e.code ? { code: e.code } : {}) })
        }
        return ctx.send({ sessionUpdate: 'agent_message_chunk', content: textBlock(`Error: ${e.message}`) })
      case 'mode': return ctx.send({ sessionUpdate: 'current_mode_update', currentModeId: e.mode })
      case 'notice':
        return ctx.send(ctx.notices()
          ? { sessionUpdate: 'notice', severity: 'info', title: e.text }
          : { sessionUpdate: 'agent_thought_chunk', content: textBlock(e.text) })
      case 'usage': {
        const size = ctx.usageSize()
        const send = (s: number) => ctx.send({ sessionUpdate: 'usage_update', used: e.contextTokens, size: s })
        if (typeof size === 'number') send(size)
        else void size.then(send)
        return
      }
      case 'permission': {
        // A foreign request is answered outside the turn: the turn's end must not fail it.
        if (e.from === undefined) this.tools.set(e.id, this.newTool())
        else if (!ctx.live) this.asks.add(e.id)
        const diff = permissionDiff(e, ctx.cwd())
        ctx.send({
          ...this.callFields(e.id, e.tool, e.args), status: 'pending',
          ...(diff ? { content: [diffContent(diff, ctx.cwd())] } : {}),
          _meta: { localcode: {
            dangerous: e.dangerous, reason: e.reason, ...(e.from !== undefined ? { from: e.from } : {}),
            // A subagent asks: the task call it belongs to, and its name.
            ...(e.parent ? { parent: e.parent, ...(e.subagent ? { subagent: e.subagent } : {}) } : {}),
            // The change in hunks: the answer's _meta.localcode.rejectHunks may leave some out.
            ...(e.diff?.hunks ? { hunks: e.diff.hunks } : {}),
          } },
        })
        if (ctx.live) ctx.ask(e)
        return
      }
      case 'tool_call':
        if (this.tools.has(e.id)) {
          // Announced by its permission prompt already.
          ctx.send({ sessionUpdate: 'tool_call_update', toolCallId: e.id, status: 'in_progress' })
        } else {
          this.tools.set(e.id, this.newTool())
          ctx.send({ ...this.callFields(e.id, e.tool, e.args, e.parent), status: 'in_progress' })
        }
        return
      case 'tool_output': {
        let t = this.tools.get(e.id)
        if (!t) this.tools.set(e.id, (t = this.newTool()))
        t.output = tail(t.output + e.chunk)
        if (t.timer) return
        const wait = ctx.live ? OUTPUT_THROTTLE_MS - (Date.now() - t.lastSent) : 0
        if (wait <= 0) this.sendOutput(e.id, t)
        else t.timer = setTimeout(() => this.sendOutput(e.id, t!), wait)
        return
      }
      case 'tool_result': {
        this.stopTool(e.id)
        this.asks.delete(e.id)
        const text = tail(e.success ? e.output : (e.error || e.output))
        ctx.send({
          sessionUpdate: 'tool_call_update', toolCallId: e.id, status: e.success ? 'completed' : 'failed',
          content: e.diff ? [diffContent(e.diff, ctx.cwd())] : [{ type: 'content', content: textBlock(text) }],
          rawOutput: e.success ? { output: tail(e.output) } : { error: tail(e.error ?? e.output) },
        })
        return
      }
      case 'plan':
        // ACP's plan: the whole list each time. todo_write has no priorities, so all are medium.
        return ctx.send({
          sessionUpdate: 'plan',
          entries: e.entries.map((x) => ({ content: x.content, status: x.status, priority: 'medium' })),
        })
      case 'done':
        // Calls the turn left open (denied, cancelled) will never finish.
        this.failOpen()
        if (this.delivered) {
          this.delivered = false
          ctx.turn('end')
        }
        return
    }
  }

  /** Mark the calls that never finished as failed. */
  failOpen(): void {
    for (const id of [...this.tools.keys()]) {
      this.stopTool(id)
      this.ctx.send({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' })
    }
  }

  /**
   * A replay never shows a foreign request as waiting: its answer can only come
   * through the request that asked it, so the card is closed as not allowed.
   */
  closeAsks(waiting: (id: string) => boolean = () => false): void {
    // A question still open is asked again instead (src/acp/reattach.ts); its card stays.
    for (const id of this.asks) if (!waiting(id)) this.ctx.send({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' })
    this.asks.clear()
  }

  dispose(): void {
    for (const id of [...this.tools.keys()]) this.stopTool(id)
  }

  private newTool(): ToolState {
    return { output: '', lastSent: 0, timer: null }
  }

  /** `parent`: a subagent's step, the id of its task call (_meta.localcode.parent). */
  private callFields(id: string, tool: string, args: Record<string, unknown>, parent?: string): Update {
    // A chat has no folder ('' here): its calls name no location.
    const cwd = this.ctx.cwd()
    // The task call names its subagent, so a client can draw it as a branch of its own.
    const meta = parent ? { parent } : tool === TASK_TOOL && typeof args.agent === 'string' ? { subagent: args.agent } : null
    return {
      sessionUpdate: 'tool_call', toolCallId: id, title: acpToolTitle(tool, args, cwd || undefined), kind: acpToolKind(tool), rawInput: args,
      ...(cwd && typeof args.path === 'string' && args.path ? { locations: [{ path: resolve(cwd, args.path) }] } : {}),
      ...(meta ? { _meta: { localcode: meta } } : {}),
    }
  }

  private sendOutput(id: string, t: ToolState): void {
    t.timer = null
    t.lastSent = Date.now()
    this.ctx.send({ sessionUpdate: 'tool_call_update', toolCallId: id, content: [{ type: 'content', content: textBlock(t.output) }] })
  }

  private stopTool(id: string): void {
    const t = this.tools.get(id)
    if (t?.timer) clearTimeout(t.timer)
    this.tools.delete(id)
  }
}

interface Live {
  session: ChatSession
  mapper: UpdateMapper
  /** Its key in Presence: the chat is on the hub while it is loaded. */
  presenceKey: string
  /** A running /compact, so session/cancel can stop it. */
  command: AbortController | null
  commandsSent: boolean
  /** The command list last sent, to tell whether the skills changed since. */
  commandsSig: string
  /** Counts session/cancel, so a prompt still loading its attachments sees one. */
  cancels: number
}

/** The user's permission rules in `cfg`, every kind present. */
function userRulesOf(cfg: AppConfig) {
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return { allow: list(cfg.permissions?.allow), ask: list(cfg.permissions?.ask), deny: list(cfg.permissions?.deny) }
}

function settingsView(cfg: AppConfig) {
  return {
    groups: [...new Set(SETTINGS.map((d) => d.group))],
    settings: SETTINGS.map((d) => ({
      id: d.id, group: d.group, label: d.label, hint: d.hint, kind: d.kind, value: d.show(cfg),
      ...(d.id === 'trusted' ? { list: [...(cfg.trustedPaths ?? [])] } : {}),
      // The user's own; a project's live in its .localcode/settings.json.
      ...(d.id === 'permissions' ? { rules: userRulesOf(cfg) } : {}),
      ...(d.on ? { on: d.on(cfg) } : {}),
      ...(d.choices ? { choices: [...d.choices] } : {}),
      ...(d.step !== undefined ? { step: d.step } : {}),
      ...(d.min !== undefined ? { min: d.min } : {}),
      ...(d.max !== undefined ? { max: d.max } : {}),
      ...(d.raw ? { raw: d.raw(cfg) } : {}),
    })),
  }
}

/** The value a setting accepts, or a thrown INVALID_PARAMS. */
function settingValue(id: string, value: unknown): string | number | boolean {
  const def = SETTINGS.find((d) => d.id === id)!
  switch (def.kind) {
    case 'toggle':
      if (typeof value !== 'boolean') throw badParams(`${id} takes true or false`)
      return value
    case 'choice':
      if (typeof value !== 'string' || !def.choices?.includes(value)) throw badParams(`${id} takes one of: ${(def.choices ?? []).join(', ')}`)
      return value
    case 'number': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
      if (!Number.isFinite(n)) throw badParams(`${id} takes a number`)
      return Math.min(def.max ?? Infinity, Math.max(def.min ?? -Infinity, n))
    }
    default:
      if (typeof value !== 'string') throw badParams(`${id} takes text`)
      return value
  }
}

async function modelList() {
  const llm = ConfigManager.getInstance().get().llm
  return { provider: llm.provider, current: llm.model, models: await LLMRouter.listModels(llm) }
}

function absoluteCwd(p: any): string {
  if (typeof p?.cwd !== 'string' || !isAbsolute(p.cwd)) throw badParams('cwd must be an absolute path')
  return p.cwd
}

/** session/new's `_meta.localcode.kind`: a code chat unless it asks for a chat. */
function sessionKind(p: any): ChatKind {
  const kind = p?._meta?.localcode?.kind
  if (kind === undefined || kind === 'code' || kind === 'chat') return kind ?? 'code'
  throw badParams('kind is code or chat')
}

/** A chat's commands; the others work on a project. */
export const CHAT_COMMANDS = ACP_COMMANDS.filter((c) => c.name === 'compact' || c.name === 'context' || c.name === 'btw' || c.name === 'fork' || c.name === 'goal')

/** The command menu of a session: a chat gets compact and the user's skills. */
function commandsFor(session: ChatSession) {
  return session.kind === 'chat'
    ? [...CHAT_COMMANDS, ...skillCommands(null)]
    : [...ACP_COMMANDS, ...skillCommands(session.cwd)]
}

// Completion looks deeper than the TUI's @ picker; a cached walk keeps typing fast.
const COMPLETE_DEPTH = 6
const COMPLETE_ENTRIES = 5000
const COMPLETE_CACHE_MS = 10_000
const completionCache = new Map<string, { at: number; files: Promise<string[]> }>()

function completionFiles(cwd: string): Promise<string[]> {
  const hit = completionCache.get(cwd)
  if (hit && Date.now() - hit.at < COMPLETE_CACHE_MS) return hit.files
  const files = listCwdFiles(cwd, COMPLETE_DEPTH, COMPLETE_ENTRIES).then((f) => f.slice(0, COMPLETE_ENTRIES))
  completionCache.set(cwd, { at: Date.now(), files })
  return files
}

/** A file:// URI as a path; null when it is not a valid one. */
function filePath(uri: string): string | null {
  try { return fileURLToPath(uri) } catch { return null }
}

/** The path a block names, for its attachment's name: a bad URI keeps its text. */
const pathOf = (uri: string) => (uri.startsWith('file://') ? filePath(uri) ?? uri : uri)

interface PromptInput { text: string; attachments: Attachment[]; skipped: string[] }

async function promptInput(blocks: unknown, cwd: string): Promise<PromptInput> {
  if (!Array.isArray(blocks)) throw badParams('prompt must be an array of content blocks')
  const texts: string[] = []
  const attachments: Attachment[] = []
  const skipped: string[] = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b.type === 'resource_link' && typeof b.uri === 'string' && b.uri.startsWith('file://')) {
      const p = filePath(b.uri)
      if (!p) { skipped.push(`Skipped ${b.name || b.uri}: not a valid file URI.`); continue }
      const a = await loadAttachment(p, cwd).catch(() => null)
      if (a) attachments.push(a)
    } else if (b.type === 'resource' && b.resource && typeof b.resource === 'object') {
      const res = b.resource
      const p = pathOf(String(res.uri ?? ''))
      const name = basename(p) || 'file'
      if (typeof res.text === 'string') {
        attachments.push({ path: p, name, type: 'file', data: res.text })
      } else if (typeof res.blob === 'string') {
        // Images go to the model as images; it cannot read other binary files.
        if (typeof res.mimeType === 'string' && res.mimeType.startsWith('image/')) {
          attachments.push({ path: p, name, type: 'image', data: res.blob, mimeType: res.mimeType })
        } else {
          skipped.push(`Skipped ${name}: binary files cannot be attached.`)
        }
      }
    } else if (b.type === 'image' && typeof b.data === 'string') {
      const p = typeof b.uri === 'string' ? pathOf(b.uri) : ''
      attachments.push({ path: p, name: (p && basename(p)) || 'image', type: 'image', data: b.data, mimeType: b.mimeType })
    }
  }
  return { text: texts.join('\n'), attachments, skipped }
}

export function startAcpServer(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, opts: AcpServerOptions = {}): AcpServer {
  // A new initialize is a new client on the same agent (the desktop app's page reloaded): answers
  // to the old one are dropped, and what still runs is shown to the new one (src/acp/reattach.ts).
  const peer = new RpcPeer(input, output, { newClientOn: 'initialize' })
  const asks = new ClientAsks((params) => peer.request<any>('session/request_permission', params))
  const turns = new TurnWatch(() => peer.generation)
  // The Discord status, while it is on: what runs, in which folder (src/acp/discord.ts).
  const discord = new DiscordStatus()
  discord.sync()
  /** The client generation that last asked for the chat list (see _localcode/chats/list). */
  let listedFor = 0
  /** Tells a client that loads a chat what still runs in it, and asks it again what still waits. */
  const reattach = (sessionId: string, running: boolean) => {
    if (running) {
      peer.notify('_localcode/turn', { sessionId, state: 'start' })
      turns.reattached(sessionId)
    }
    asks.resend(sessionId)
  }
  const createSession = opts.createSession ?? ((o: ChatSessionOptions) => new ChatSession(o))
  const sessions = new Map<string, Live>()
  /** Chats an automation runs in right now, with what they may do without asking (src/acp/automations.ts). */
  const automationAllow = new Map<string, readonly string[]>()
  const presence = opts.presence ?? Presence.get()
  let clientCapabilities: any = {}
  const cm = () => ConfigManager.getInstance()

  // Context windows by model: asked once, 0 when the server will not say.
  const sizes = new Map<string, number>()
  const sizeAsks = new Map<string, Promise<number>>()
  const contextSize = (llm: LLMConfig): number | Promise<number> => {
    const key = `${llm.provider}|${llm.baseURL ?? ''}|${llm.model}`
    const known = sizes.get(key)
    if (known !== undefined) return known
    let ask = sizeAsks.get(key)
    if (!ask) {
      ask = LLMRouter.contextLength(llm).then((n) => n ?? 0, () => 0).then((n) => (sizes.set(key, n), n))
      sizeAsks.set(key, ask)
    }
    return ask
  }

  const update = (sessionId: string, u: Update) => peer.notify('session/update', { sessionId, update: u })

  // Accept edits per chat (src/acp/acceptEdits.ts): set or read; never stored.
  const acceptEdits = new AcceptEdits()
  peer.onRequest('_localcode/acceptEdits', (p: any) => {
    const live = need(p?.sessionId)
    if (p?.on === undefined) return { on: acceptEdits.has(live.session.id) }
    if (typeof p.on !== 'boolean') throw badParams('on is true or false')
    if (live.session.kind === 'chat') throw badParams('A quick chat changes no files.')
    return { on: acceptEdits.set(live.session.id, p.on) }
  })

  // Chats with Claude Code, Codex and the other agents, by chat id.
  const agentChats = new Map<string, AgentChat>()
  /** Chats with other agents that are threads of a coordinator: what they report back (src/agent/threads.ts). */
  const threadSinks = new Map<string, ForeignSink>()
  const agentHost = {
    update: (sessionId: string, u: Update) => { threadNews(threadSinks.get(sessionId), u); update(sessionId, u) },
    turn: (sessionId: string, state: 'start' | 'end') => peer.notify('_localcode/turn', { sessionId, state }),
    notice: (sessionId: string, severity: 'info' | 'error', text: string) => update(sessionId, clientCapabilities?.session?.notices
      ? { sessionUpdate: 'notice', severity, title: text }
      : { sessionUpdate: 'agent_thought_chunk', content: textBlock(text) }),
    ask: (params: any) => {
      const sink = threadSinks.get(params?.sessionId)
      sink?.waiting(true)
      return asks.ask(params).finally(() => sink?.waiting(false))
    },
    following: (sessionId: string, on: boolean) => peer.notify('_localcode/agents/following', { sessionId, following: on }),
  }
  /** A chat opened from a session still open in its terminal shows what comes in there, until you write in it. */
  const followLive = (chat: AgentChat, session: ExternalSession, all: Update[]) => {
    if (session.live) chat.follow((onNew, onEnd) => followExternalSession(session, all, onNew, onEnd))
  }
  /** session/load of an agent chat: one opened from a live terminal session takes its newer transcript and follows it. */
  const reloadAgentChat = async (chat: AgentChat) => {
    if (chat.imported && chat.remote && !chat.isFollowing) {
      const found = await readExternalSession(chat.agent, chat.remote).catch(() => null)
      if (found?.session.live && chat.refresh(found.updates, found.session.updatedAt)) followLive(chat, found.session, found.all)
    }
    chat.replay()
    reattach(chat.id, chat.busy)
    return {}
  }
  /** The agent chat `id`, opened from disk when it is not open yet; null when it is none. */
  const agentChat = (id: unknown): AgentChat | null => {
    if (!isAgentChatId(id)) return null
    let chat = agentChats.get(id)
    if (!chat) {
      const stored = loadAgentChat(id)
      if (!stored) throw fail(NOT_FOUND, `Session not found: ${id}`)
      chat = new AgentChat(id, stored.agent, stored.cwd, agentHost, presence, stored)
      agentChats.set(id, chat)
    }
    return chat
  }

  const mapper = (session: ChatSession, live: boolean) => new UpdateMapper({
    sessionId: session.id,
    // A chat's scratch folder is never shown to the client.
    cwd: () => (session.kind === 'chat' ? '' : session.cwd),
    live,
    send: (u) => update(session.id, u),
    turn: (state) => peer.notify('_localcode/turn', { sessionId: session.id, state }),
    notices: () => !!clientCapabilities?.session?.notices,
    usageSize: () => contextSize(LLMRouter.forMode(cm().get().llm, session.mode)),
    ask: (e) => {
      // An automation's run answers what its own list allows; everything else is asked as always.
      const allowed = automationAllow.get(session.id)
      if (allowed && allowsWithoutAsking(allowed, e)) return session.answerPermission(e.id, 'allow')
      // Accept edits, as in Claude Code: a file change inside the chat's folder goes through (acceptEdits.ts).
      if (session.kind !== 'chat' && acceptEdits.has(session.id) && acceptsEdit(e, session.cwd)) return session.answerPermission(e.id, 'allow')
      const options = permissionOptions(e)
      asks.ask({
        sessionId: session.id,
        toolCall: { toolCallId: e.id },
        options,
      }).then(
        (r) => {
          const o = r?.outcome
          const choice: PermissionChoice = o?.outcome === 'selected' && isChoice(o.optionId) ? o.optionId : 'deny'
          // A rule the card did not offer is never stored: that answer allows once.
          // Hunks the user left out (LocalCode's desktop app): the others are written; other clients send none.
          session.answerPermission(e.id, choice === 'rule' && !options.some((x) => x.optionId === 'rule') ? 'allow' : choice, r?._meta?.localcode?.rejectHunks)
        },
        () => session.answerPermission(e.id, 'deny'),
      )
    },
  })

  const open = (session: ChatSession): Live => {
    const live: Live = { session, mapper: mapper(session, true), presenceKey: '', command: null, commandsSent: false, commandsSig: '', cancels: 0 }
    session.on('event', (e: ChatEvent) => live.mapper.push(e))
    // What waits for its turn (src/acp/queue.ts), and turns that start on their own: a queued message
    // of yours once the turn before it ends, a late steer. The client keeps the chat running through them.
    session.on('queue', (q: QueueState) => peer.notify('_localcode/queue', queueNotice(session.id, q)))
    session.on('turn', (state: 'start' | 'end') => peer.notify('_localcode/turn', { sessionId: session.id, state }))
    // The chat's goal, whenever it changes (src/acp/goal.ts).
    session.on('goal', (g: GoalView | null) => peer.notify('_localcode/goal', goalNotice(session.id, g)))
    live.presenceKey = presence.add(sessionTarget(session))
    sessions.set(session.id, live)
    // A project chat's MCP servers start with it (a project's own only once allowed).
    if (session.kind !== 'chat') mcp.ensure(session.cwd)
    return live
  }

  const need = (sessionId: unknown): Live => {
    const live = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined
    if (!live) throw fail(NOT_FOUND, `Session not found: ${String(sessionId)}`)
    return live
  }

  // ── thinking on or off: a session config option (src/acp/thinking.ts) ──
  const thinking = registerThinking(peer, {
    session: (id) => sessions.get(id)?.session ?? null,
    sessions: () => [...sessions.values()].map((l) => l.session),
    isAgentChat: isAgentChatId,
    update: (sessionId, u) => update(sessionId, u as Update),
  })

  /** Command files that lost their name to a built-in or plugin command: each is said once while the agent runs. */
  const toldConflicts = new Set<string>()
  const tellConflicts = (live: Live) => {
    for (const k of usableCommands(live.session.kind === 'chat' ? null : live.session.cwd, reservedCommands()).conflicts) {
      if (k.with === 'skill' || toldConflicts.has(k.command.file)) continue
      toldConflicts.add(k.command.file)
      live.mapper.push({ kind: 'notice', text: conflictText(k) })
    }
  }

  const sendCommands = (live: Live, availableCommands = commandsFor(live.session)) => {
    live.commandsSent = true
    live.commandsSig = JSON.stringify(availableCommands)
    update(live.session.id, { sessionUpdate: 'available_commands_update', availableCommands })
    tellConflicts(live)
  }

  /** After a turn: skills edited on disk, in the TUI or by a trust grant reach the menu. */
  const commandsIfChanged = (live: Live) => {
    if (sessions.get(live.session.id) !== live) return
    const availableCommands = commandsFor(live.session)
    if (JSON.stringify(availableCommands) !== live.commandsSig) sendCommands(live, availableCommands)
  }

  /** Every live session gets the command list again after skills changed. */
  const refreshCommands = () => { for (const live of sessions.values()) sendCommands(live) }

  // ── ACP ────────────────────────────────────────────────────────────────────

  peer.onRequest('initialize', (p: any) => {
    clientCapabilities = p?.clientCapabilities ?? {}
    // The desktop app keeps the automations' clock going while it is open (other clients do not).
    if (p?.clientInfo?.name === 'localcode-desktop' && opts.automationClock !== false) automations.startClock()
    return {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true } },
      agentInfo: { name: 'localcode', title: 'LocalCode', version: getAppVersion() },
      authMethods: [],
    }
  })

  peer.onRequest('session/new', (p: any) => {
    const agent = p?._meta?.localcode?.agent
    if (agent !== undefined) {
      if (!isForeignKind(agent)) throw badParams(unknownKind(String(agent)))
      const id = newAgentChatId()
      const chat = new AgentChat(id, agent, absoluteCwd(p), agentHost, presence)
      agentChats.set(id, chat)
      // After the reply, so a failure to start lands in a chat the client knows.
      setImmediate(() => chat.warmUp())
      return { sessionId: id, modes: { currentModeId: 'build', availableModes: MODES.filter((m) => m.id === 'build') } }
    }
    const kind = sessionKind(p)
    // A chat has no folder: any cwd sent with it is ignored.
    const live = open(createSession(kind === 'chat' ? { kind } : { cwd: absoluteCwd(p) }))
    const { session } = live
    // After the reply: the client knows the session only once it has the id.
    // A prompt that comes first sends them itself.
    setImmediate(() => { if (!live.commandsSent) sendCommands(live) })
    // A chat has build mode only, so a client offers no mode picker.
    const availableModes = session.kind === 'chat' ? MODES.filter((m) => m.id === 'build') : MODES
    // Thinking on or off, when the model can be told: now if known, else once the server said.
    const configOptions = thinking.initial(session)
    setImmediate(() => void thinking.announce(session))
    return { sessionId: session.id, modes: { currentModeId: session.mode, availableModes }, ...(configOptions ? { configOptions } : {}) }
  })

  peer.onRequest('session/load', (p: any) => {
    const chat = agentChat(p?.sessionId)
    if (chat) return reloadAgentChat(chat)
    let live = typeof p?.sessionId === 'string' ? sessions.get(p.sessionId) : undefined
    const stored = !live && typeof p?.sessionId === 'string' ? loadChat(p.sessionId) : null
    // A chat comes back as a chat, with no folder to ask for.
    const isChat = (live?.session.kind ?? stored?.kind) === 'chat'
    const cwd = isChat ? undefined : absoluteCwd(p)
    if (!live) {
      if (!stored) throw fail(NOT_FOUND, `Session not found: ${String(p?.sessionId)}`)
      live = open(createSession({ cwd, stored }))
    }
    const replay = mapper(live.session, false)
    const { transcript } = live.session
    // Only the latest usage is news; the ones before it were overtaken.
    let lastUsage = -1
    transcript.forEach((e, i) => { if (e.kind === 'usage') lastUsage = i })
    transcript.forEach((e, i) => { if (e.kind !== 'usage' || i === lastUsage) replay.push(e) })
    // A turn that never ended (the agent was killed) left its calls open.
    if (!live.session.busy) replay.failOpen()
    replay.closeAsks((id) => asks.waiting(live.session.id, id))
    replay.dispose()
    sendCommands(live)
    // Its thinking setting, as a config option (sent again: the client may be new).
    thinking.forget(live.session.id)
    void thinking.announce(live.session)
    // A client opening the chat again sees what still waits.
    const queue = live.session.queueState
    // And its goal, if it has one.
    const goal = live.session.goal.view()
    if (goal) peer.notify('_localcode/goal', goalNotice(live.session.id, goal))
    if (queue.items.length) peer.notify('_localcode/queue', queueNotice(live.session.id, queue))
    // A coordinator's threads as they stand (the page may be new, its threads still running).
    const board = threads.view(live.session.id)
    if (board) peer.notify('_localcode/threads/changed', { sessionId: board.coordinator, board })
    // A turn still running (the page reloaded while it ran) goes on showing, with its open question.
    reattach(live.session.id, live.session.busy)
    return {}
  })

  peer.onRequest('session/prompt', async (p: any) => {
    // Its end is sent as _localcode/turn end when the client now there did not ask it (reattach).
    const id = typeof p?.sessionId === 'string' && (isAgentChatId(p.sessionId) || sessions.has(p.sessionId)) ? p.sessionId : null
    const watched = id ? turns.start(id) : null
    if (id) discord.start(id, sessions.get(id)?.session.cwd ?? agentChats.get(id)?.cwd)
    try {
      return await promptRequest(p)
    } finally {
      if (id) discord.end(id)
      if (id && watched && turns.end(watched)) peer.notify('_localcode/turn', { sessionId: id, state: 'end' })
      // Nothing runs there any more: a question no client answered is over.
      if (id && !(sessions.get(id)?.session.busy || agentChats.get(id)?.busy)) asks.drop(id)
    }
  })

  const promptRequest = async (p: any) => {
    const chat = agentChat(p?.sessionId)
    if (chat) {
      if (!Array.isArray(p?.prompt)) throw badParams('prompt is required')
      try {
        return { stopReason: await chat.prompt(p.prompt) }
      } catch (e: any) {
        throw fail(RPC.INTERNAL, String(e?.message ?? e))
      }
    }
    const live = need(p?.sessionId)
    if (!live.commandsSent) sendCommands(live)
    const cancels = live.cancels
    const { text, attachments, skipped } = await promptInput(p?.prompt, live.session.cwd)
    // Cancelled or deleted while the attachments loaded.
    if (live.cancels !== cancels || sessions.get(live.session.id) !== live) return { stopReason: 'cancelled' }
    for (const note of skipped) live.mapper.push({ kind: 'notice', text: note })
    // A side question: answered as message chunks that the chat does not keep (src/acp/btw.ts).
    const aside = btwQuestion(text)
    if (aside !== null) {
      const ctrl = new AbortController()
      live.command = ctrl
      try {
        await btw.inline(live.session, aside, (t) => update(live.session.id, { sessionUpdate: 'agent_message_chunk', content: textBlock(t) }), ctrl.signal)
      } finally {
        if (live.command === ctrl) live.command = null
      }
      return { stopReason: ctrl.signal.aborted ? 'cancelled' : 'end_turn' }
    }
    // /fork, /branch: a client without LocalCode's fork action is told where the copy is.
    const fork = forkCommand(text)
    if (fork) {
      let reply: string
      if ('error' in fork) reply = fork.error
      else {
        try {
          const made = await forkSession(forkHost, live.session.id, { ...(fork.message ? { turn: fork.message - 1 } : {}), worktree: fork.worktree })
          reply = `Forked into a new chat: ${made.title}. Open it from your chats.`
        } catch (e) {
          reply = (e as Error)?.message ?? String(e)
        }
      }
      // Said after the copy is made, so the fork does not hold this reply.
      live.session.commandReply(text.trim(), reply)
      return { stopReason: 'end_turn' }
    }
    const cmd = parseSlashCommand(text)
    let reason: StopReason
    if (cmd && live.session.kind === 'chat' && cmd !== 'compact' && cmd !== 'remember' && cmd !== 'context' && cmd !== 'goal' && cmd !== 'usage') {
      // /init, /review and /undo work on a project folder.
      live.session.commandReply(text.trim(), CHAT_REFUSAL)
      reason = 'end_turn'
    } else if (cmd) {
      const ctrl = new AbortController()
      live.command = ctrl
      try {
        reason = await runSlashCommand(cmd, {
          session: live.session,
          // The session sends it on as an agent message and keeps it for session/load.
          say: (t) => live.session.commandReply(cmd === 'remember' || cmd === 'goal' || cmd === 'usage' ? text.trim() : `/${cmd}`, t),
          signal: ctrl.signal,
          input: text,
        })
      } finally {
        if (live.command === ctrl) live.command = null
      }
    } else {
      reason = await live.session.prompt(text, { attachments })
    }
    commandsIfChanged(live)
    // The error itself already went out as a message.
    return { stopReason: reason === 'error' ? 'end_turn' : reason }
  }

  peer.onNotification('session/cancel', (p: any) => {
    if (isAgentChatId(p?.sessionId)) { agentChats.get(p.sessionId)?.cancel(); return }
    const live = typeof p?.sessionId === 'string' ? sessions.get(p.sessionId) : undefined
    if (!live) return
    live.cancels++
    live.command?.abort()
    live.session.cancel()
    // Stop is the user stepping in: a goal waits for them (also while only its check runs).
    live.session.goal.stopped()
  })

  peer.onRequest('session/set_mode', (p: any) => {
    if (agentChat(p?.sessionId)) {
      if (p?.modeId !== 'build') throw badParams('This agent has no LocalCode modes.')
      return {}
    }
    const live = need(p?.sessionId)
    if (!isMode(p?.modeId)) throw badParams(`Unknown mode: ${String(p?.modeId)}`)
    if (live.session.kind === 'chat' && p.modeId !== live.session.mode) throw badParams('A chat has no modes.')
    // setMode reports a change itself; an unchanged mode is confirmed here.
    if (live.session.mode === p.modeId) update(live.session.id, { sessionUpdate: 'current_mode_update', currentModeId: p.modeId })
    else live.session.setMode(p.modeId)
    // Plan and debug mode may run on a model of their own.
    void thinking.announce(live.session)
    return {}
  })

  // ── LocalCode extensions ───────────────────────────────────────────────────

  peer.onRequest('_localcode/chats/list', () => {
    // A chat in its first turn may not be on disk yet (saves wait up to 5 s): a page that reloads
    // then would lose it from its list.
    for (const live of sessions.values()) live.session.flush()
    const open = new Map([...agentChats.values()].map((c) => [c.id, c.summary()]))
    const stored = listAgentChats().filter((c) => !open.has(c.id))
    // A client that just started (a reloaded page) is asked once more what still waits for an answer:
    // after this list, so it knows the chats; their cards and notices come back without opening them.
    if (listedFor !== peer.generation) {
      listedFor = peer.generation
      setImmediate(() => asks.resend())
    }
    // What runs or waits right now, so a client that just started (a reloaded page) shows it at once.
    const now = (c: { id: string }) => {
      const running = sessions.get(c.id)?.session.busy ?? agentChats.get(c.id)?.busy ?? false
      const waiting = asks.waiting(c.id)
      return running || waiting ? { ...c, ...(running ? { running: true } : {}), ...(waiting ? { waiting: true } : {}) } : c
    }
    // Threads say which coordinator they belong to, and a coordinator how its threads stand (src/agent/threads.ts).
    return [...listChats().map(withWorktree), ...open.values(), ...stored].sort((a, b) => b.updatedAt - a.updatedAt).map(now).map((c) => threads.withLink(c))
  })

  // The agents the app can open chats with, and whether they are installed.
  peer.onRequest('_localcode/agents/kinds', () => agentKinds())

  /** The open or stored chat opened from this terminal session, if any. */
  const importedId = (agent: string, remote: string): string | null => {
    for (const c of agentChats.values()) if (c.agent === agent && c.imported && c.remote === remote) return c.id
    return findImportedChat(agent as never, remote)?.id ?? null
  }

  // Sessions of Claude Code and Codex that ran in a terminal, with the chat each was opened as.
  peer.onRequest('_localcode/agents/sessions', () =>
    listExternalSessions().map((s) => ({ ...s, chatId: importedId(s.agent, s.sessionId) })))

  // Opens a terminal session as a chat (or the chat it was opened as before) and returns its summary.
  peer.onRequest('_localcode/agents/open', async (p: any) => {
    if (!isForeignKind(p?.agent)) throw badParams(unknownKind(String(p?.agent)))
    if (typeof p?.sessionId !== 'string') throw badParams('sessionId is required')
    const found = await readExternalSession(p.agent, p.sessionId)
    if (!found) throw fail(NOT_FOUND, 'That session is gone.')
    const { session, updates, all } = found
    const known = importedId(p.agent, p.sessionId)
    if (known) {
      const chat = agentChat(known)!
      if (chat.refresh(updates, session.updatedAt)) followLive(chat, session, all)
      return chat.summary()
    }
    const id = newAgentChatId()
    const now = Date.now()
    const chat = new AgentChat(id, p.agent, session.cwd, agentHost, presence, {
      version: 1, id, agent: p.agent, title: session.title, cwd: session.cwd, createdAt: now, updatedAt: session.updatedAt,
      remoteSessionId: session.sessionId, updates, importedAt: now, appTurns: 0,
    })
    agentChats.set(id, chat)
    chat.persist()
    followLive(chat, session, all)
    return chat.summary()
  })

  peer.onRequest('_localcode/chats/delete', (p: any) => {
    if (typeof p?.id !== 'string') throw badParams('id is required')
    // A coordinator's threads stop with it; a thread leaves its coordinator's board.
    threads.forget(p.id)
    threadSinks.delete(p.id)
    if (isAgentChatId(p.id)) {
      const chat = agentChats.get(p.id)
      agentChats.delete(p.id)
      chat?.dispose({ save: false })
      if (!deleteAgentChat(p.id) && !chat) throw fail(NOT_FOUND, `Chat not found: ${p.id}`)
      return {}
    }
    const live = sessions.get(p.id)
    if (live) {
      // dispose() stops the turn without saving, so the file stays deleted.
      live.cancels++
      live.command?.abort()
      live.session.dispose()
      live.session.removeAllListeners('event')
      live.mapper.dispose()
      presence.remove(live.presenceKey)
      sessions.delete(p.id)
      thinking.forget(p.id)
    }
    // Its background commands end with it.
    jobs.stopOwner(p.id)
    if (!deleteChat(p.id) && !live) throw fail(NOT_FOUND, `Chat not found: ${p.id}`)
    return {}
  })

  peer.onRequest('_localcode/chats/rename', (p: any) => {
    if (typeof p?.id !== 'string' || typeof p?.title !== 'string') throw badParams('id and title are required')
    if (isAgentChatId(p.id)) { agentChat(p.id)!.rename(p.title); return {} }
    const live = sessions.get(p.id)
    if (live) {
      live.session.title = p.title
      // Its name on the hub follows.
      live.session.emit('state')
    }
    if (!renameChat(p.id, p.title) && !live) throw fail(NOT_FOUND, `Chat not found: ${p.id}`)
    return {}
  })

  peer.onRequest('_localcode/settings/get', () => settingsView(cm().get()))

  peer.onRequest('_localcode/settings/set', (p: any) => {
    const def = SETTINGS.find((d) => d.id === p?.id)
    if (!def) throw badParams(`Unknown setting: ${String(p?.id)}`)
    if (def.id === 'permissions') {
      // The whole set of the user's rules, as the client wants it now.
      const rules = validateRules(p?.value)
      if ('error' in rules) throw badParams(rules.error)
      setUserRules(rules)
      return settingsView(cm().get())
    }
    if (def.id === 'trusted') {
      // Folders only get trusted through a permission answer; here they can only be removed.
      const current = cm().listTrusted()
      const v = p?.value
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && current.includes(x))) {
        throw badParams('Trusted folders can only be removed here.')
      }
      cm().set({ trustedPaths: current.filter((x) => v.includes(x)) })
      return settingsView(cm().get())
    }
    if (def.id === 'model') throw badParams('Use _localcode/models/set')
    if (def.kind === 'action' || !def.set) throw badParams(`${def.id} cannot be set this way`)
    try {
      def.set(cm(), settingValue(def.id, p?.value))
    } catch (e) {
      // A value the setting refuses (an address that is none): the reason, for the user.
      if (e instanceof Error) throw badParams(e.message)
      throw e
    }
    if (def.id === 'hub') presence.refresh()
    if (def.id === 'discord') discord.sync()
    // Another server, address or default: the thinking switch of every chat may change.
    if (def.id === 'provider' || def.id === 'url' || def.id === 'servers' || def.id === 'thinking') thinking.announceAll()
    return settingsView(cm().get())
  })

  // ── hooks: listed only; they are edited in the config files ──
  peer.onRequest('_localcode/hooks/list', (p: any) => {
    const cwd = p?.cwd
    if (cwd !== undefined && cwd !== null && (typeof cwd !== 'string' || !isAbsolute(cwd))) throw badParams('cwd must be an absolute path')
    return { ...hookViews(typeof cwd === 'string' ? cwd : null), userFile: cm().getConfigPath() }
  })

  // ── skills ──
  const skillCwd = (p: any): string | undefined => {
    if (p?.cwd === undefined || p.cwd === null) return undefined
    if (typeof p.cwd !== 'string' || !isAbsolute(p.cwd)) throw badParams('cwd must be an absolute path')
    return p.cwd
  }
  const skillName = (p: any): string => {
    if (typeof p?.name !== 'string' || !p.name) throw badParams('name is required')
    return p.name
  }
  const skillScope = (p: any) => {
    if (p?.scope !== 'user' && p?.scope !== 'project') throw badParams('scope is user or project')
    return p.scope as 'user' | 'project'
  }
  const trustedCwd = (cwd: string | undefined) => !!cwd && cm().isTrusted(cwd)
  /** saveSkill and deleteSkill explain themselves; their errors reach the client as bad params. */
  const asParams = <T>(fn: () => T): T => {
    try { return fn() } catch (e) { throw badParams((e as Error).message) }
  }

  peer.onRequest('_localcode/skills/list', (p: any) => {
    const cwd = skillCwd(p)
    const trusted = trustedCwd(cwd)
    const { skills, skipped } = discoverSkills(cwd ?? null, { trusted })
    return {
      skills: skills.map((s) => ({
        name: s.name, description: s.description, scope: s.scope, path: s.file,
        enabled: cm().isSkillEnabled(s.name), editable: isEditableSkill(s, cwd ?? null, trusted), warnings: s.warnings,
      })),
      skipped: skipped.map((k) => ({ path: k.file, reason: k.reason })),
    }
  })

  peer.onRequest('_localcode/skills/get', (p: any) => {
    const name = skillName(p)
    const cwd = skillCwd(p)
    const trusted = trustedCwd(cwd)
    const s = discoverSkills(cwd ?? null, { trusted }).skills.find((x) => x.name === name)
    if (!s) throw badParams(`No skill named ${name}`)
    return {
      name: s.name, description: s.description, body: readSkill(s).body, path: s.file, scope: s.scope,
      editable: isEditableSkill(s, cwd ?? null, trusted), truncated: s.truncated === true,
    }
  })

  peer.onRequest('_localcode/skills/set', (p: any) => {
    const name = skillName(p)
    if (typeof p?.enabled !== 'boolean') throw badParams('enabled takes true or false')
    cm().setSkillEnabled(name, p.enabled)
    refreshCommands()
    return {}
  })

  peer.onRequest('_localcode/skills/save', (p: any) => {
    const input = {
      name: skillName(p), description: typeof p?.description === 'string' ? p.description : '',
      body: typeof p?.body === 'string' ? p.body : '', scope: skillScope(p), cwd: skillCwd(p), overwrite: p?.overwrite === true,
    }
    const r = asParams(() => saveSkill(input))
    refreshCommands()
    return r
  })

  peer.onRequest('_localcode/skills/delete', (p: any) => {
    const input = { name: skillName(p), scope: skillScope(p), cwd: skillCwd(p) }
    asParams(() => deleteSkill(input))
    refreshCommands()
    return {}
  })

  // ── agents on the hub ──
  peer.onRequest('_localcode/agents/list', async () => {
    const agents = await presence.list()
    const self: Record<string, string> = {}
    for (const [sessionId, live] of sessions) {
      const id = presence.agentId(live.presenceKey)
      if (id) self[sessionId] = id
    }
    for (const chat of agentChats.values()) {
      const id = chat.hubId()
      if (id) self[chat.id] = id
    }
    return { agents, self }
  })

  /** A hub failure as a sentence for the app's user. */
  const hubFailure = (e: any) => {
    if (e?.code === HUB_ERROR.NOT_FOUND) return fail(HUB_ERROR.NOT_FOUND, 'That agent is not on the hub any more.')
    if (typeof e?.code === 'number') return fail(e.code, String(e.message))
    return fail(RPC.INTERNAL, 'Could not reach the agent hub.')
  }
  const hubTarget = (p: any): string => {
    if (typeof p?.target !== 'string' || !p.target) throw badParams('target is required')
    if (!presence.enabled()) throw fail(HUB_ERROR.REFUSED, 'Talking to other agents is off. Turn it on in Settings.')
    return p.target
  }

  // The app's user writes to an agent: sent as "you", never as one of the chats.
  peer.onRequest('_localcode/agents/send', async (p: any) => {
    if (typeof p?.text !== 'string' || !p.text.trim()) throw badParams('text is required')
    const target = hubTarget(p)
    try {
      await presence.sendAsHuman(target, p.text)
    } catch (e) {
      throw hubFailure(e)
    }
    return {}
  })

  peer.onRequest('_localcode/agents/read', async (p: any) => {
    const target = hubTarget(p)
    try {
      return await presence.read(target)
    } catch (e) {
      throw hubFailure(e)
    }
  })

  const agentsChanged = () => peer.notify('_localcode/agents/changed', {})
  presence.on('changed', agentsChanged)

  peer.onRequest('_localcode/models/list', () => modelList())

  // The connection test of the desktop app: each server, whether it answers, how fast, its models.
  peer.onRequest('_localcode/server/test', async () => {
    const llm = cm().get().llm
    const urls = LLMRouter.servers(llm).map((u) => u || DEFAULT_URLS[llm.provider] || '')
    const servers = await Promise.all(urls.map(async (url) => {
      const r = await LLMRouter.testServer({ provider: llm.provider, baseURL: url, apiKey: llm.apiKey })
      return { url, ok: r.ok, ms: r.ms, models: r.models.length, hasModel: r.models.includes(llm.model) }
    }))
    return { provider: llm.provider, model: llm.model, servers }
  })

  peer.onRequest('_localcode/models/set', (p: any) => {
    if (typeof p?.model !== 'string' || !p.model.trim()) throw badParams('model is required')
    const mode = p?.mode
    if (mode !== undefined && mode !== 'plan' && mode !== 'debug') throw badParams('mode must be plan or debug')
    const llm = cm().get().llm
    if (mode) cm().setLLM({ modeModels: { ...llm.modeModels, [mode]: p.model } })
    else cm().setLLM({ model: p.model })
    // Another model may think differently: each chat's switch follows it.
    thinking.announceAll()
    return modelList()
  })

  // Back to before one of your messages: the chat, the files, or both. dryRun only says what it
  // would do. Files you changed since the agent did are kept unless overwrite.
  peer.onRequest('_localcode/rewind', (p: any) => {
    // A chat with another agent lives in that agent: LocalCode can neither take messages out of
    // its memory nor knows what it changed on disk.
    if (isAgentChatId(p?.sessionId)) throw badParams('Rewind is not available in chats with other agents.')
    const live = need(p?.sessionId)
    if (!Number.isInteger(p?.turn) || p.turn < 0) throw badParams('turn must be the number of one of your messages, from 0')
    const mode = p?.mode ?? 'all'
    if (!isRewindMode(mode)) throw badParams(`Unknown mode: ${String(mode)}. Use all, chat or files.`)
    try {
      if (p?.dryRun === true) return live.session.previewRewind(p.turn)
      if (live.session.busy) throw new Error('Stop the running task first.')
      live.command?.abort()
      return live.session.rewind(p.turn, mode, { overwrite: p?.overwrite === true })
    } catch (e: any) {
      throw badParams(String(e?.message ?? e))
    }
  })

  // Only the changes of that chat: several chats share this process.
  peer.onRequest('_localcode/undo', (p: any) => {
    if (typeof p?.sessionId !== 'string') throw badParams('sessionId is required')
    return p.all ? checkpoints.undoTask(p.sessionId) : checkpoints.undoLast(p.sessionId)
  })

  peer.onRequest('_localcode/fs/complete', async (p: any) => {
    if (typeof p?.cwd !== 'string' || !isAbsolute(p.cwd)) throw badParams('cwd must be an absolute path')
    const query = typeof p?.query === 'string' ? p.query : ''
    const files = await completionFiles(p.cwd)
    return files
      .map((f) => ({ f, score: fuzzyScore(query, f) }))
      .filter((x): x is { f: string; score: number } => x.score !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, COMPLETE_LIMIT)
      .map((x) => x.f)
  })

  // ── MCP servers (src/mcp) ──
  const mcpCwd = (p: any): string | null => {
    if (p?.cwd === undefined || p.cwd === null) return null
    if (typeof p.cwd !== 'string' || !isAbsolute(p.cwd)) throw badParams('cwd must be an absolute path')
    return p.cwd
  }
  /** The servers of a folder (the user's only without one); starts what may run. */
  const mcpList = (cwd: string | null) => {
    mcp.ensure(cwd)
    return { servers: mcp.list(cwd) }
  }
  peer.onRequest('_localcode/mcp/list', (p: any) => mcpList(mcpCwd(p)))
  peer.onRequest('_localcode/mcp/set', (p: any) => {
    const cwd = mcpCwd(p)
    if (typeof p?.name !== 'string' || !p.name) throw badParams('name is required')
    if (typeof p?.enabled !== 'boolean') throw badParams('enabled takes true or false')
    const r = mcp.setEnabled(cwd, p.name, p.enabled)
    if ('error' in r) throw badParams(r.error)
    return mcpList(cwd)
  })
  peer.onRequest('_localcode/mcp/restart', (p: any) => {
    const cwd = mcpCwd(p)
    if (typeof p?.name !== 'string' || !p.name) throw badParams('name is required')
    const r = mcp.restart(cwd, p.name)
    if ('error' in r) throw badParams(r.error)
    return mcpList(cwd)
  })
  // Ready-made servers (src/mcp/templates.ts): the client shows the exact command and asks; only then it adds.
  peer.onRequest('_localcode/mcp/templates', () => ({ templates: templateViews() }))
  peer.onRequest('_localcode/mcp/add', (p: any) => {
    const cwd = mcpCwd(p)
    if (typeof p?.template !== 'string' || !p.template) throw badParams('template is required')
    // The client asked the user first and says so; a call without it adds nothing.
    if (p?.confirmed !== true) throw badParams('confirmed must be true: show the command and ask first')
    const r = addTemplate(p.template)
    if ('error' in r) throw badParams(r.error)
    return mcpList(cwd)
  })
  const mcpChanged = () => peer.notify('_localcode/mcp/changed', {})
  mcp.on('changed', mcpChanged)

  // ── a chat on a branch of its own (src/acp/worktree.ts) ──
  registerWorktree(peer, {
    // A thread's chat opens for its branch's actions even when no client opened it yet.
    session: (id) => sessions.get(id)?.session ?? (threads.isThread(id) ? threadHost.openChat(id) : null),
    acted: (session, outcome) => threads.noteOutcome(session.id, outcome),
    isAgentChat: isAgentChatId,
    moved: (session) => {
      mcp.ensure(session.cwd)
      const live = sessions.get(session.id)
      if (live) commandsIfChanged(live)
    },
  })

  // ── background commands (src/acp/jobs.ts) ──
  const stopJobNews = registerJobs(peer, { isOpen: (id) => sessions.has(id) })
  // Project files in the desktop app's preview, from a file server of the agent's own (src/acp/preview.ts).
  const preview = registerPreview(peer, {
    root: (id) => {
      const live = sessions.get(id)?.session
      if (live) return live.kind === 'chat' ? null : live.cwd
      if (isAgentChatId(id)) return agentChats.get(id)?.cwd ?? loadAgentChat(id)?.cwd ?? null
      const stored = loadChat(id)
      return stored && stored.kind !== 'chat' ? stored.cwd : null
    },
  })

  // ── messages while the agent works: queue and steer (src/acp/queue.ts) ──
  registerQueue(peer, { session: (id) => sessions.get(id)?.session ?? null, isAgentChat: isAgentChatId })
  registerContext(peer, { session: (id) => sessions.get(id)?.session ?? null, isAgentChat: isAgentChatId })
  // What LocalCode counted on this computer (/usage), read from its own files.
  registerUsage(peer)
  // Full text search over every chat, and your notes for every project (src/acp/search.ts, src/acp/memory.ts).
  const search = registerSearch(peer, { flush: () => { for (const live of sessions.values()) live.session.flush() } })
  registerMemory(peer)
  registerAdvent(peer)
  registerSubagents(peer)
  // ── a goal the agent works toward over many turns (src/acp/goal.ts) ──
  registerGoal(peer, { session: (id) => sessions.get(id)?.session ?? null, isAgentChat: isAgentChatId })

  // ── side questions and forks (src/acp/btw.ts, src/acp/fork.ts) ──
  const btw = registerBtw(peer, { session: (id) => sessions.get(id)?.session ?? null, isAgentChat: isAgentChatId, asker: opts.btwAsker })
  const forkHost = { session: (id: string) => sessions.get(id)?.session ?? null, isAgentChat: isAgentChatId }
  registerFork(peer, forkHost)
  // ── what the agent changed in a chat: the changes view (src/acp/changes.ts) ──
  registerChanges(peer, forkHost)

  // ── threads of a coordinator chat (src/acp/threads.ts, src/agent/threads.ts) ──
  const foreignThread = (chat: AgentChat): ForeignThread => ({
    id: chat.id,
    prompt: async (text, o = {}) => {
      // The coordinator's model: labelled as another agent's message, so its cards offer no "always".
      if (o.from !== undefined) {
        try {
          await chat.deliver(text, o.from, 1)
          return 'end_turn'
        } catch (e) {
          if (/^Cancelled/.test(String((e as Error)?.message))) return 'cancelled'
          throw e
        }
      }
      // Your plan's task: no client sent it, so the turn and the message are announced here.
      peer.notify('_localcode/turn', { sessionId: chat.id, state: 'start' })
      update(chat.id, { sessionUpdate: 'user_message_chunk', content: textBlock(text), _meta: { localcode: { queued: true } } })
      try {
        return await chat.prompt([{ type: 'text', text }])
      } finally {
        peer.notify('_localcode/turn', { sessionId: chat.id, state: 'end' })
      }
    },
    cancel: () => chat.cancel(),
  })
  const threadHost: ThreadHost = {
    createChat: (cwd) => {
      const live = open(createSession({ cwd }))
      setImmediate(() => { if (!live.commandsSent && sessions.get(live.session.id) === live) sendCommands(live) })
      return live.session
    },
    openChat: (id) => {
      const live = sessions.get(id)
      if (live) return live.session
      const stored = loadChat(id)
      return stored && stored.kind !== 'chat' ? open(createSession({ stored })).session : null
    },
    startForeign: (agent, cwd, title, sink) => {
      const id = newAgentChatId()
      const chat = new AgentChat(id, agent, cwd, agentHost, presence)
      chat.title = title
      agentChats.set(id, chat)
      threadSinks.set(id, sink)
      return foreignThread(chat)
    },
    openForeign: (id, sink) => {
      let chat: AgentChat | null = null
      try { chat = agentChat(id) } catch { return null }
      if (!chat) return null
      threadSinks.set(id, sink)
      return foreignThread(chat)
    },
    changed: (board) => peer.notify('_localcode/threads/changed', { sessionId: board.coordinator, board }),
    note: (id, text) => threadHost.openChat(id)?.notice(text),
    summarize: (id, text, display) => { void threadHost.openChat(id)?.prompt(text, { from: THREADS_FROM, display }) },
  }
  threads.attach(threadHost)
  registerThreads(peer, { isAgentChat: isAgentChatId })

  // ── automations: scheduled runs, each in a chat of its own (src/acp/automations.ts) ──
  const automations = registerAutomations(peer, {
    startChat: (cwd, mode) => {
      const live = open(createSession({ cwd, mode }))
      setImmediate(() => { if (!live.commandsSent && sessions.get(live.session.id) === live) sendCommands(live) })
      return live.session
    },
    autoAllow: (sessionId, allow) => { if (allow) automationAllow.set(sessionId, allow); else automationAllow.delete(sessionId) },
  }, opts.automationClock ? { clock: opts.automationClock } : {})
  // Dictation in the desktop app: audio to the user's Whisper server (src/acp/voice.ts).
  const voice = registerVoice(peer, { config: () => cm().get() })

  peer.onRequest('_localcode/update/check', () => checkForUpdate(getAppVersion(), { force: true }))

  peer.onRequest('_localcode/info', () => ({
    version: getAppVersion(),
    configPath: cm().getConfigPath(),
    workspaceDir: cm().get().workspaceDir,
  }))

  let shut = false
  const shutdown = () => {
    if (shut) return
    shut = true
    presence.off('changed', agentsChanged)
    automations.shutdown()
    mcp.off('changed', mcpChanged)
    void mcp.stopAll()
    // Background commands end with the agent (also at exit, see agent/tools/background.ts).
    stopJobNews()
    preview.stop()
    search.stop()
    voice.stop()
    jobs.stopAll()
    // Nothing more starts; a board on disk says which threads ran (they come back as stopped).
    if (threads.attached) threads.shutdown()
    for (const chat of agentChats.values()) chat.dispose()
    agentChats.clear()
    for (const live of sessions.values()) {
      live.command?.abort()
      // A goal stays as it was, saved: it comes back paused the next time (core/goal.ts).
      live.session.goal.dispose()
      live.session.cancel()
      // Nothing will run what waits; its prompts end as cancelled.
      live.session.clearQueue()
      live.session.flush()
      live.mapper.dispose()
      presence.remove(live.presenceKey)
    }
  }

  // The client is gone: stop what is running so the process can exit.
  peer.onClose(shutdown)

  return { peer, shutdown }
}
