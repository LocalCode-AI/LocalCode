import { EventEmitter } from 'events'
import { mkdirSync } from 'fs'
import { AgentRuntime, type DiffPreview, type RunOptions, type SubagentEvent, type ToolPolicy } from '../agent/AgentRuntime'
import type { Attachment, Message, ToolCall, ToolResult } from '../shared/types'
import { loadAttachment } from '../shared/attachments'
import { IMPLEMENT_INTENT } from '../shared/intent'
import { fromAgent } from '../shared/prompts'
import { scratchDir } from '../shared/home'
import { reservedCommands } from '../skills/skills'
import { expandPromptCommand } from '../skills/customCommands'
import { parseThinking } from '../shared/utils'
import { isThinkingSetting, type ThinkingSetting } from '../llm/thinking'
import type { PermissionAsk } from '../hub/types'
import { newChatId, saveChat, type ChatKind, type StoredChat } from './chatStore'
import { COMPACTED_NOTICE, modelCompactor, summaryMessage, type Compactor } from './compact'
import type { ChatEvent, ChatMode, DiffInfo, ErrorCode, PermissionChoice, PlanEntry, QueueState, StopReason } from './events'
import { parseTodos } from '../agent/tools/todo'
import { MCP_APPROVAL_TOOL } from '../mcp/manager'
import { checkpoints } from '../agent/checkpoints'
import { fileHistory } from '../agent/fileHistory'
import {
  historyFromTranscript, relativeOutcomes, relativePlans,
  type RewindMode, type RewindPreview, type RewindResult, type RewindTarget, type TurnMark,
} from './rewind'
import { parseRejected } from '../agent/hunks'
import { GoalRunner, type GoalJudge, type GoalView } from './goal'

/** What ChatSession needs from AgentRuntime; tests pass a scripted fake. */
export interface RuntimeLike extends NodeJS.EventEmitter {
  /** owner tags the run's file changes, so undo stays within this chat. */
  run(instruction: string, cwd: string, attachments: Attachment[], mode: ChatMode, history: Message[], owner?: string, opts?: RunOptions): Promise<void>
  abort(): void
  /** rejectHunks: hunks of the permission's diff not to write. */
  confirm(approved: boolean, trustFolder?: boolean, addRule?: boolean, rejectHunks?: number[]): void
  inject(message: string): void
}

export interface ChatSessionOptions {
  /** The project folder of a code chat; a chat runs in the scratch folder and ignores it. */
  cwd?: string
  /** Resume this chat; its kind wins over `kind`. */
  stored?: StoredChat
  /** 'code' by default. */
  kind?: ChatKind
  mode?: ChatMode
  /** Gets the tools the chat's runtime may use: 'web' for a chat. */
  createRuntime?: (toolPolicy: ToolPolicy) => RuntimeLike
  /** Save to the chat store 500 ms after the last change and on every turn end (default true). */
  persist?: boolean
  /**
   * Compacts a conversation that filled most of the context window before the
   * next turn. Default: the model, when the autoCompact setting is on; null: never.
   */
  compactor?: Compactor | null
  /** Checks whether the chat's goal (/goal) is reached after each turn. Default: the model (core/goal.ts). */
  goalJudge?: GoalJudge
}

const HISTORY_LIMIT = 60
const TOOL_OUTPUT_LIMIT = 3000
/** Tool output kept in the transcript and sent to a client: its tail, as a terminal shows it. */
export const OUTPUT_TAIL = 20_000
const tail = (s: string) => (s.length > OUTPUT_TAIL ? s.slice(-OUTPUT_TAIL) : s)
const SAVE_DELAY_MS = 500
/** Longest a change waits to be saved while events keep coming. */
const SAVE_MAX_WAIT_MS = 5000
const TITLE_MAX = 60
/** Most messages that may wait at once (queued and steers); more is a client gone wrong. */
export const MAX_QUEUED = 100
const SWITCH_NOTICE = 'Switched to build mode to carry out the plan. File changes still ask for your permission.'

const NETWORK_ERROR = /fetch failed|ECONNREFUSED|ECONNRESET|network/i
/** AgentRuntime streams its retries as a token of their own. */
const RETRY_LINE = /^\n\[(Retrying after error: [^\n]*)\]\n$/

type Delta = (kind: 'text' | 'thought', delta: string) => void
type Out = (delta: string) => void

const OPEN_TAG = /<think(?:ing)?>/
const CLOSE_TAG = /<\/think(?:ing)?>/

/**
 * Splits streamed tokens into thought and text; a tag may arrive in pieces.
 * A thought that is only white space (`<think>\n\n</think>`, what some models
 * write with thinking off) is never shown: its blank start waits for words.
 */
class ThinkSplitter {
  private inThink = false
  private pending = ''
  /** The current thought has shown something besides white space. */
  private spoke = false

  push(token: string, out: Delta): void {
    const send: Delta = (kind, d) => {
      if (kind === 'thought' && !this.spoke) {
        d = d.replace(/^\s+/, '')
        if (!d) return
        this.spoke = true
      }
      out(kind, d)
    }
    let buf = this.pending + token
    this.pending = ''
    for (let m = this.tag().exec(buf); m; m = this.tag().exec(buf)) {
      if (m.index > 0) send(this.kind(), buf.slice(0, m.index))
      buf = buf.slice(m.index + m[0].length)
      this.inThink = !this.inThink
      this.spoke = false
    }
    // Hold back a trailing "<thi" that the next token may complete into a tag.
    const lt = buf.lastIndexOf('<')
    if (lt !== -1) {
      const tail = buf.slice(lt)
      const tags = this.inThink ? ['</think>', '</thinking>'] : ['<think>', '<thinking>']
      if (tags.some((t) => t.startsWith(tail))) {
        this.pending = tail
        buf = buf.slice(0, lt)
      }
    }
    if (buf) send(this.kind(), buf)
  }

  /** End of one model reply: release what was held back and start fresh. */
  flush(out: Delta): void {
    if (this.pending && (!this.inThink || this.spoke || this.pending.trim())) out(this.kind(), this.pending)
    this.reset()
  }

  /** The reply was abandoned (a retry): forget what was held back. */
  reset(): void {
    this.pending = ''
    this.inThink = false
    this.spoke = false
  }

  private tag(): RegExp { return this.inThink ? CLOSE_TAG : OPEN_TAG }
  private kind(): 'text' | 'thought' { return this.inThink ? 'thought' : 'text' }
}

// A tool call written as text: `{"tool":` anywhere in the reply (toolCallParser
// finds it there too), or as the body of a ``` or ```json fence. Anything else,
// JSON code blocks included, is answer text. Whitespace after the brace is
// allowed, as toolCallParser does (pretty-printed calls).
const TOOL_START = /^\{\s*"tool"\s*:/
const TOOL_ANY = /\{\s*"tool"\s*:/
/** A start of `{ "tool":` that the next characters may still complete. */
const TOOL_PREFIX = /^\{\s*(?:"(?:t(?:o(?:o(?:l(?:"\s*)?)?)?)?)?)?$/

/** Could `body` (after leading whitespace) still turn out to be a tool call? */
function maybeTool(body: string): boolean {
  return body === '' || TOOL_PREFIX.test(body)
}

/** Where the white space that ends at `i` starts. */
function spaceBefore(p: string, i: number): number {
  while (i > 0 && /\s/.test(p[i - 1])) i--
  return i
}

/** What a fence turns out to be, given the text after its three backticks. */
function fenceKind(after: string, final: boolean): 'tool' | 'text' | 'open' {
  let rest = after
  const lang = /^[A-Za-z0-9_+-]*/.exec(after)![0]
  if (lang) {
    // "```js" may still become "```json"; any other language is plain code.
    if (lang.length === after.length && 'json'.startsWith(lang.toLowerCase())) return final ? 'text' : 'open'
    if (lang.toLowerCase() !== 'json') return 'text'
    rest = after.slice(lang.length)
  }
  const body = rest.trimStart()
  if (TOOL_START.test(body)) return 'tool'
  return !final && maybeTool(body) ? 'open' : 'text'
}

/**
 * The text of one model reply as the user reads it: tool calls, whether
 * written in text mode or streamed by the provider as {"tool": …}, and the
 * DONE: marker never reach the chat. Streams what is certain and holds back
 * only what may still become a tool call or a marker.
 */
class AnswerFilter {
  private raw = ''
  /** raw up to here is shown (or dropped as a marker). */
  private sent = 0
  private stopped = false
  private shown = false
  /** The shown text ends inside a code block, so the next fence closes it. */
  private inCode = false

  push(delta: string, out: Out): void {
    if (this.stopped) return
    this.raw += delta
    this.release(false, out)
  }

  /** The reply is over: show what was held unless it is a tool call. Returns whether the reply showed any text. */
  end(out: Out): boolean {
    if (!this.stopped) this.release(true, out)
    const shown = this.shown
    this.discard()
    return shown
  }

  /** The reply was a tool call: what is held back belongs to it. Returns whether the reply showed any text. */
  discard(): boolean {
    const shown = this.shown
    this.raw = ''
    this.sent = 0
    this.stopped = false
    this.shown = false
    this.inCode = false
    return shown
  }

  private release(final: boolean, out: Out): void {
    const p = this.raw.slice(this.sent)
    const lineStart = this.sent === 0 || this.raw[this.sent - 1] === '\n'
    let upTo = final ? p.length : this.holdFrom(p, lineStart)
    const cut = this.toolAt(p, final)
    if (cut !== -1 && cut <= upTo) {
      upTo = cut
      this.stopped = true
    }
    if (upTo <= 0) return
    let chunk = p.slice(0, upTo)
    this.sent += upTo
    if ((chunk.match(/```/g)?.length ?? 0) % 2) this.inCode = !this.inCode
    if (lineStart) chunk = chunk.replace(/^DONE:[ \t]*/, '')
    chunk = chunk.replace(/\nDONE:[ \t]*/g, '\n')
    // The line break before a tool call belongs to it.
    if (this.stopped) chunk = chunk.trimEnd()
    if (final && !chunk.trim()) return
    if (!chunk) return
    out(chunk)
    this.shown = true
  }

  /** Where the first tool call in `p` starts, or -1. */
  private toolAt(p: string, final: boolean): number {
    const json = TOOL_ANY.exec(p)?.index ?? -1
    for (const { at, kind } of this.fences(p, final)) {
      if (json !== -1 && at > json) break
      if (kind === 'tool') return at
      if (kind === 'open') break
    }
    return json
  }

  /** The fences in `p` up to the first undecided one; a fence that closes a code block is text. */
  private fences(p: string, final: boolean): Array<{ at: number; kind: 'tool' | 'text' | 'open' }> {
    const out: Array<{ at: number; kind: 'tool' | 'text' | 'open' }> = []
    let inside = this.inCode
    for (const m of p.matchAll(/```/g)) {
      const kind = inside ? 'text' : fenceKind(p.slice(m.index + 3), final)
      out.push({ at: m.index, kind })
      if (kind !== 'text') break
      inside = !inside
    }
    return out
  }

  /** Where `p` stops being certain answer text. */
  private holdFrom(p: string, lineStart: boolean): number {
    let hold = p.length
    // A fence whose body has not shown what it is yet.
    for (const { at, kind } of this.fences(p, false)) {
      if (kind === 'open') { hold = at; break }
    }
    // Backticks that may become a fence (never part of a whole one, so a
    // fence is never split between two releases).
    const ticks = /(?<!`)`{1,2}$/.exec(p)
    if (ticks) hold = Math.min(hold, ticks.index)
    // A last line that may become a DONE: marker. Keep the line break with it.
    const nl = p.lastIndexOf('\n')
    if (nl !== -1 || lineStart) {
      const line = p.slice(nl + 1)
      if ('DONE:'.startsWith(line) || /^DONE:[ \t]*$/.test(line)) hold = Math.min(hold, Math.max(nl, 0))
    }
    // A brace whose call may still come, even over the next lines ("{\n  \"tool\"").
    // The white space before it waits too: a tool call cuts the text before it.
    const brace = p.lastIndexOf('{')
    if (brace !== -1 && maybeTool(p.slice(brace))) hold = Math.min(hold, spaceBefore(p, brace))
    // Trailing white space waits for what follows it, for the same reason.
    return Math.min(hold, spaceBefore(p, p.length))
  }
}

interface Job {
  /** Its id in the queue (QueuedItem.id). */
  id: string
  text: string
  attachments: Attachment[]
  from?: string
  /** Shown in the chat instead of `text` (a slash command's long prompt). */
  display?: string
  title?: string
  resolve: (r: StopReason) => void
  /** It waited for an earlier turn, so no client has shown it yet. */
  queued?: boolean
  /** Nobody called prompt() for it (a steer the model never got). */
  unasked?: boolean
  /** The chat's goal started it (/goal): no prompt() call of a client waits for it. */
  goal?: boolean
}

/**
 * Its turn is announced with 'turn' start and end: no prompt() call was waiting on a running turn
 * for it (a late steer), or one of yours waited in the queue and starts on its own later. Another
 * agent's turns are announced by the ACP server from their messages.
 */
const announced = (job: Job) => job.unasked === true || job.goal === true || (job.queued === true && job.from === undefined)

/** A message sent into the running turn that the model has not got yet. */
interface Steer { id: string; text: string }

interface Turn {
  job: Job
  runtime: RuntimeLike | null
  cancelled: boolean
  errored: boolean
  finished: boolean
  startedAt: number
  /** Tool calls and results, added to the history with the answer. */
  toolMsgs: Message[]
  splitter: ThinkSplitter
  answer: AnswerFilter
  /** An earlier reply of this turn showed text: the next one starts a paragraph of its own. */
  gap: boolean
  /** An automatic compaction before the run, so cancel() can stop it. */
  compacting: AbortController | null
  /** Steer messages the model has not got yet, oldest first. */
  steers: Steer[]
}

function lines(l?: string[]): string { return (l ?? []).join('\n') }

function diffFromPreview(p: DiffPreview): DiffInfo {
  return { path: p.filePath, oldText: lines(p.oldLines), newText: lines(p.newLines), ...(p.hunks ? { hunks: p.hunks } : {}) }
}

function diffFromResult(r: ToolResult): DiffInfo | undefined {
  const m = r.meta
  return m?.diffPath
    ? { path: m.diffPath, oldText: lines(m.diffOld), newText: lines(m.diffNew), ...(m.diffIsNew ? { isNew: true } : {}) }
    : undefined
}

export function titleFrom(text: string): string {
  const t = text.replace(/@[^\s]+/g, '').replace(/\s+/g, ' ').trim()
  if (t.length <= TITLE_MAX) return t
  // Cut at a word when one ends late enough; else a hard cut.
  const space = t.lastIndexOf(' ', TITLE_MAX)
  return t.slice(0, space > TITLE_MAX / 2 ? space : TITLE_MAX).trimEnd() + '…'
}

/** Highest "tN" tool id in a transcript, so a resumed chat keeps its ids unique. */
function lastToolSeq(transcript: ChatEvent[]): number {
  let max = 0
  for (const e of transcript) {
    if ('id' in e) {
      const n = /^t(\d+)$/.exec(e.id)
      if (n) max = Math.max(max, Number(n[1]))
    }
  }
  return max
}

/**
 * One conversation with the agent, free of any UI: turns prompts into runs of
 * a fresh AgentRuntime and its events into ChatEvents ('event'), keeps the
 * history the model sees and a transcript for display, and saves both.
 */
export class ChatSession extends EventEmitter {
  readonly id: string
  readonly kind: ChatKind
  cwd: string
  mode: ChatMode
  /** This chat's thinking setting; undefined: the default from the config. */
  thinking: ThinkingSetting | undefined
  title: string
  readonly history: Message[]
  readonly transcript: ChatEvent[]
  /** The chat's goal (/goal): kept, checked after each turn and driven on (core/goal.ts). */
  readonly goal: GoalRunner

  private readonly createdAt: number
  private readonly createRuntime: (toolPolicy: ToolPolicy) => RuntimeLike
  private persist: boolean
  private readonly queue: Job[] = []
  /** A stop left messages in the queue: they wait until resume(). */
  private paused = false
  private queueSeq = 0
  /** The queue as last announced ('queue'), so an unchanged one is not sent again. */
  private queueSig = '{"paused":false,"items":[]}'
  private turn: Turn | null = null
  private toolSeq: number
  private toolIds = new Map<ToolCall, string>()
  private openTools: string[] = []
  private permissionId: string | null = null
  /** How many hunks the waiting permission's diff offers (0: whole or nothing). */
  private permissionHunks = 0
  /** Foreign agents' permission requests waiting for the human, by id. */
  private readonly asks = new Map<string, (allowed: boolean, note: string) => void>()
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private dirtySince = 0
  private readonly compactor: Compactor | null
  /** Where each user message began, for rewind (one per user event, in order). */
  private marks: TurnMark[]
  /** History messages dropped from the front since the chat started (or since the last compaction). */
  private historyBase: number

  constructor(opts: ChatSessionOptions) {
    super()
    const st = opts.stored
    this.id = st?.id ?? newChatId()
    this.kind = st?.kind ?? opts.kind ?? 'code'
    if (this.kind === 'chat') {
      // No folder and no modes: the scratch folder, and build mode that nothing reads.
      this.cwd = scratchDir()
      this.mode = 'build'
    } else {
      const cwd = opts.cwd ?? st?.cwd
      if (!cwd) throw new Error('A code chat needs a folder.')
      this.cwd = cwd
      this.mode = opts.mode ?? st?.mode ?? 'build'
    }
    this.title = st?.title ?? ''
    // Copies: coalescing appends to the last transcript event in place.
    this.history = st ? st.history.map((m) => ({ ...m })) : []
    this.transcript = st ? st.transcript.map((e) => ({ ...e })) : []
    this.createdAt = st?.createdAt ?? Date.now()
    this.toolSeq = lastToolSeq(this.transcript)
    this.createRuntime = opts.createRuntime ?? ((toolPolicy) => new AgentRuntime({ toolPolicy }))
    this.persist = opts.persist ?? true
    this.compactor = opts.compactor === undefined ? modelCompactor : opts.compactor
    this.historyBase = st?.historyBase ?? 0
    this.thinking = isThinkingSetting(st?.thinking) ? st.thinking : undefined
    // A goal saved active comes back paused: it never runs on its own after a restart.
    this.goal = new GoalRunner({
      busy: () => this.turn !== null || (!this.paused && this.queue.length > 0),
      waiting: () => this.permissionId !== null,
      history: () => this.history,
      mode: () => this.mode,
      start: (prompt, display) => { void this.prompt(prompt, { display, goal: true }) },
      changed: (view: GoalView | null) => this.emit('goal', view),
      save: () => this.scheduleSave(),
    }, opts.goalJudge, st?.goal)
    // A chat saved before rewind: its messages can go back, with a history rebuilt and no files.
    this.marks = st?.turns?.map((m) => ({ ...m }))
      ?? this.transcript.flatMap((e, t) => (e.kind === 'user' ? [{ t, h: -1, f: null }] : []))
  }

  /** Tokens the last request used (the latest usage), 0 after a compaction. */
  get contextTokens(): number {
    for (let i = this.transcript.length - 1; i >= 0; i--) {
      const e = this.transcript[i]
      if (e.kind === 'usage') return e.contextTokens
    }
    return 0
  }

  get busy(): boolean {
    return this.turn !== null
  }

  /** The chat's to-do list: the latest one the model wrote (saved with the transcript); null before any. */
  get plan(): PlanEntry[] | null {
    for (let i = this.transcript.length - 1; i >= 0; i--) {
      const e = this.transcript[i]
      if (e.kind === 'plan') return e.entries
    }
    return null
  }

  /** A permission prompt of the running turn waits for its answer. */
  get waitingForPermission(): boolean {
    return this.permissionId !== null
  }

  /**
   * Run a prompt; while a turn is running it waits its turn. Resolves when its
   * own turn ends. `display` is what the chat shows and saves instead of
   * `text`; `title` names a new chat. `unprompted`: no client sent it (a thread's
   * task, src/agent/threads.ts), so its turn and its message are announced as a
   * queued message's are.
   */
  prompt(text: string, opts: { attachments?: Attachment[]; from?: string; display?: string; title?: string; goal?: boolean; unprompted?: boolean } = {}): Promise<StopReason> {
    return new Promise((resolve) => {
      const job: Job = { id: this.nextQueueId(), text, attachments: opts.attachments ?? [], from: opts.from, display: opts.display, title: opts.title, resolve, ...(opts.goal ? { goal: true } : {}) }
      if (opts.unprompted) job.queued = true
      // A paused queue does not hold up a new message sent while nothing runs.
      if (this.turn) {
        if (this.queue.length >= MAX_QUEUED) {
          this.emitEvent({ kind: 'notice', text: `${MAX_QUEUED} messages are waiting already. This one was not queued.` })
          return resolve('cancelled')
        }
        job.queued = true
        this.queue.push(job)
        this.queueChanged()
      } else void this.start(job)
    })
  }

  /**
   * Stop the running turn. The turn ends right away: a tool may keep the
   * runtime busy for minutes, and whatever it still emits is dropped. Your
   * queued messages stay, paused, and steers the model never got join them
   * in front; another agent's queued messages go back to it as cancelled.
   */
  cancel(): void {
    const turn = this.turn
    if (!turn) return
    turn.cancelled = true
    turn.compacting?.abort()
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].from !== undefined) this.queue.splice(i, 1)[0].resolve('cancelled')
    }
    const rt = turn.runtime
    if (rt) {
      if (this.permissionId) this.confirmLater(rt, false, false)
      rt.abort()
    }
    this.finish(turn, 'cancelled', '')
  }

  // ── Queue and steer ───────────────────────────────────────────────────────

  /** What waits: steers the model has not got yet, then queued messages in the order they run. */
  get queueState(): QueueState {
    const steers = this.turn?.steers ?? []
    return {
      paused: this.paused,
      items: [
        ...steers.map((s) => ({ id: s.id, text: s.text, kind: 'steer' as const })),
        ...this.queue.map((j) => ({
          id: j.id, text: j.display ?? j.text, kind: 'prompt' as const,
          ...(j.from !== undefined ? { from: j.from } : {}), ...(j.unasked ? { late: true as const } : {}),
        })),
      ],
    }
  }

  /**
   * Sends `text` into the running turn: the model gets it before its next
   * step. Null when no turn runs (send it as a prompt then). One the model
   * never gets, because the turn ends first, becomes the next message.
   */
  steer(text: string): { id: string } | null {
    const turn = this.turn
    if (!turn || turn.finished || !text.trim() || turn.steers.length >= MAX_QUEUED) return null
    const s: Steer = { id: this.nextQueueId(), text }
    turn.steers.push(s)
    // Before the run starts (attachments, compaction) begin() hands it over.
    turn.runtime?.inject(text)
    this.queueChanged()
    return { id: s.id }
  }

  /** Takes a queued message out; its prompt() ends as cancelled. False when it is not queued (any more). */
  unqueue(id: string): boolean {
    const i = this.queue.findIndex((j) => j.id === id)
    if (i < 0) return false
    const [job] = this.queue.splice(i, 1)
    if (this.queue.length === 0) this.paused = false
    this.queueChanged()
    job.resolve('cancelled')
    return true
  }

  /** Changes the text of a queued message of yours. False when it is not queued, not yours, or empty. */
  editQueued(id: string, text: string): boolean {
    const job = this.queue.find((j) => j.id === id)
    if (!job || job.from !== undefined || !text.trim()) return false
    job.text = text
    job.display = undefined
    this.queueChanged()
    return true
  }

  /** A paused queue runs again: its first message starts now when nothing runs. */
  resume(): void {
    if (!this.paused) return
    this.paused = false
    this.queueChanged()
    if (!this.turn) this.next()
  }

  /** Every queued message goes; their prompt() calls end as cancelled. */
  clearQueue(): void {
    const jobs = this.queue.splice(0)
    this.paused = false
    this.queueChanged()
    for (const job of jobs) job.resolve('cancelled')
  }

  private nextQueueId(): string {
    return `q${++this.queueSeq}`
  }

  /** Announces the queue ('queue', with its QueueState) when it changed. */
  private queueChanged(): void {
    const state = this.queueState
    const sig = JSON.stringify(state)
    if (sig === this.queueSig) return
    this.queueSig = sig
    this.emit('queue', state)
  }

  /** Starts the first queued message, unless the queue is paused. */
  private next(): void {
    if (this.paused || this.turn) return
    const job = this.queue.shift()
    if (!job) return
    this.queueChanged()
    void this.start(job)
  }

  /**
   * `rejectHunks`: hunks of the permission's diff (its `hunks`) not to write.
   * A list that does not fit them, or rejects them all, denies.
   */
  answerPermission(id: string, choice: PermissionChoice, rejectHunks?: unknown): void {
    // A foreign request is only ever allowed once, whatever the client offers.
    const ask = this.asks.get(id)
    if (ask) return ask(choice !== 'deny', choice === 'deny' ? 'Denied.' : 'Allowed.')
    const rt = this.turn?.runtime
    if (!rt || id !== this.permissionId) return
    let reject: number[] | undefined
    if (choice !== 'deny' && rejectHunks !== undefined) {
      const valid = parseRejected(rejectHunks, this.permissionHunks)
      if (!valid || (valid.length > 0 && valid.length === this.permissionHunks)) return this.confirmLater(rt, false, false)
      if (valid.length) reject = valid
    }
    this.confirmLater(rt, choice !== 'deny', choice === 'always', choice === 'rule', reject)
  }

  /**
   * Puts a foreign agent's permission request (one this chat started) to the
   * human, with or without a running turn: a permission event the client
   * answers like any other, with Allow and Deny only. Resolves true when allowed;
   * false when denied, when `signal` aborts or when the chat goes away.
   */
  askForeign(req: PermissionAsk): Promise<boolean> {
    if (req.signal?.aborted) return Promise.resolve(false)
    const id = `t${++this.toolSeq}`
    return new Promise((resolve) => {
      const onAbort = () => answer(false, 'No answer in time.')
      const answer = (allowed: boolean, note: string) => {
        if (!this.asks.delete(id)) return
        req.signal?.removeEventListener('abort', onAbort)
        this.emitEvent(allowed
          ? { kind: 'tool_result', id, success: true, output: note }
          : { kind: 'tool_result', id, success: false, output: '', error: note })
        resolve(allowed)
      }
      this.asks.set(id, answer)
      req.signal?.addEventListener('abort', onAbort, { once: true })
      this.emitEvent({
        kind: 'permission', id, tool: 'agent_permission', args: { agent: req.agent, title: req.title },
        reason: req.reason, dangerous: false, once: true, from: req.agent,
      })
    })
  }

  /** Thinking on, off or a level for this chat's next requests (undefined: the default). Saved with the chat. */
  setThinking(value: ThinkingSetting | undefined): void {
    if (value === this.thinking) return
    this.thinking = value
    this.scheduleSave()
  }

  setMode(mode: ChatMode): void {
    if (mode === this.mode || this.kind === 'chat') return
    this.mode = mode
    this.emitEvent({ kind: 'mode', mode })
  }

  /**
   * A slash command answered without the model: keep it in the transcript so
   * a reload shows it. During a turn the answer is a notice, since a text
   * event would run into the streamed answer.
   */
  commandReply(command: string, reply: string): void {
    if (this.turn) return this.emitEvent({ kind: 'notice', text: reply })
    this.emitEvent({ kind: 'user', text: command })
    this.emitEvent({ kind: 'text', delta: reply })
  }

  /** Replace the history the model sees (a compacted summary) and save it. */
  replaceHistory(messages: Message[]): void {
    this.history.splice(0, this.history.length, ...messages)
    // The history from before the messages so far is gone: going back to one rebuilds it.
    for (const m of this.marks) m.h = -1
    this.historyBase = 0
    // The context the last request used is gone with it (and a reload must not compact again).
    this.emitEvent({ kind: 'usage', contextTokens: 0 })
  }

  /** Save now what is still waiting for its save timer. */
  flush(): void {
    if (this.saveTimer) this.save()
  }

  /**
   * A code chat works in another folder from now on (its git worktree, or back
   * in the project): only between turns. The note stays in the chat. Saved now.
   */
  moveTo(cwd: string, note?: string): boolean {
    if (this.kind === 'chat' || this.turn) return false
    this.cwd = cwd
    if (note) this.emitEvent({ kind: 'notice', text: note })
    this.save()
    return true
  }

  /** A note in the chat from outside its turns (a thread's news in its coordinator); kept in the transcript. */
  notice(text: string): void {
    this.emitEvent({ kind: 'notice', text })
  }

  /** The chat is gone (deleted): stop the turn and never save again. */
  dispose(): void {
    this.persist = false
    this.goal.dispose()
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    this.cancel()
    this.clearQueue()
    for (const answer of [...this.asks.values()]) answer(false, 'The chat was closed.')
  }

  toStored(): StoredChat {
    return {
      version: 1,
      id: this.id,
      title: this.title,
      // The scratch folder of a chat is never saved, so it is never shown.
      cwd: this.kind === 'chat' ? '' : this.cwd,
      mode: this.mode,
      kind: this.kind,
      createdAt: this.createdAt,
      updatedAt: Date.now(),
      history: [...this.history],
      transcript: [...this.transcript],
      turns: this.marks.map((m) => ({ ...m })),
      historyBase: this.historyBase,
      ...(this.thinking ? { thinking: this.thinking } : {}),
      ...(this.goal?.stored ? { goal: this.goal.stored } : {}),
    }
  }

  /**
   * The conversation as a side question (/btw) sees it: the history, and while
   * a turn runs, its message and the steps the model took so far.
   */
  sideContext(): Message[] {
    const turn = this.turn
    if (!turn || turn.finished) return [...this.history]
    return [...this.history, { role: 'user', content: turn.job.display ?? turn.job.text }, ...turn.toolMsgs]
  }

  // ── Rewind ────────────────────────────────────────────────────────────────

  /** Your own messages, oldest first: what rewind can go back to. */
  ownMessages(): RewindTarget[] {
    const out: RewindTarget[] = []
    for (const e of this.transcript) if (e.kind === 'user' && e.from === undefined) out.push({ turn: out.length, text: e.text })
    return out
  }

  /** The transcript index of your message number `turn`, or -1. */
  private ownIndex(turn: number): number {
    if (!Number.isInteger(turn) || turn < 0) return -1
    let n = 0
    for (let i = 0; i < this.transcript.length; i++) {
      const e = this.transcript[i]
      if (e.kind === 'user' && e.from === undefined && n++ === turn) return i
    }
    return -1
  }

  private target(turn: number): { index: number; mark: TurnMark | undefined; text: string } {
    const index = this.ownIndex(turn)
    if (index < 0) throw new Error(`There is no message ${turn + 1} of yours in this chat.`)
    const e = this.transcript[index] as Extract<ChatEvent, { kind: 'user' }>
    return { index, mark: this.marks.find((m) => m.t === index), text: e.text }
  }

  /** What going back to your message `turn` would do, without doing it. */
  previewRewind(turn: number): RewindPreview {
    const { mark, text } = this.target(turn)
    const f = this.kind === 'code' ? mark?.f ?? null : null
    if (f === null) return { turn, text, files: [], incomplete: false, tracked: false }
    const plan = fileHistory.plan(this.id, f)
    return { turn, text, files: relativePlans(plan.files, this.cwd), incomplete: plan.incomplete, tracked: true }
  }

  /**
   * Go back to before your message `turn`: the chat ('chat'), the files the
   * agent changed since ('files'), or both ('all'). Files someone changed
   * after the agent are kept unless `overwrite`. Not while a turn runs.
   */
  rewind(turn: number, mode: RewindMode, opts: { overwrite?: boolean } = {}): RewindResult {
    if (this.turn) throw new Error('Stop the running task first.')
    const { index, mark, text } = this.target(turn)
    const f = this.kind === 'code' ? mark?.f ?? null : null
    const result: RewindResult = { turn, text, mode, files: [], incomplete: false, tracked: f !== null }
    if (mode !== 'chat' && f !== null) {
      result.incomplete = fileHistory.plan(this.id, f).incomplete
      result.files = relativeOutcomes(fileHistory.restore(this.id, f, opts), this.cwd)
      // The undo steps of those turns would write old content again.
      checkpoints.forget(this.id)
    }
    if (mode !== 'files') {
      this.transcript.splice(index)
      const keep = mark && mark.h >= 0 ? mark.h - this.historyBase : -1
      if (keep >= 0 && keep <= this.history.length) this.history.splice(keep)
      else this.history.splice(0, this.history.length, ...historyFromTranscript(this.transcript, HISTORY_LIMIT))
      this.marks = this.marks.filter((m) => m.t < index)
    }
    this.save()
    return result
  }

  /**
   * AgentRuntime starts waiting for the answer only after its permission
   * event returns, so an answer given inside that event would be lost.
   */
  private confirmLater(rt: RuntimeLike, approved: boolean, trust: boolean, rule = false, reject?: number[]): void {
    this.permissionId = null
    this.permissionHunks = 0
    // Not a ChatEvent: only says the wait is over (the hub shows it).
    this.emit('state')
    this.goal.refresh()
    queueMicrotask(() => (reject ? rt.confirm(approved, trust, rule, reject) : rt.confirm(approved, trust, rule)))
  }

  private async start(job: Job): Promise<void> {
    const turn: Turn = {
      job, runtime: null, cancelled: false, errored: false, finished: false,
      startedAt: Date.now(), toolMsgs: [], splitter: new ThinkSplitter(), answer: new AnswerFilter(), gap: false,
      compacting: null, steers: [],
    }
    this.turn = turn
    if (announced(job)) this.emit('turn', 'start')
    try {
      await this.begin(turn)
    } catch (err) {
      // Never leave the session busy because a turn could not start.
      if (!turn.finished) {
        turn.errored = true
        this.emitEvent({ kind: 'error', message: err instanceof Error && err.message ? err.message : String(err) })
        this.finish(turn, 'error', '')
      }
    }
  }

  private async begin(turn: Turn): Promise<void> {
    const { job } = turn
    const chat = this.kind === 'chat'
    // Any `from`, even an empty one, is not the user.
    const delivered = job.from !== undefined
    // @path mentions become attachments and "[path]" in the text, as in the TUI.
    // A chat reads no files, so there @ is just text. So it is in another agent's
    // message: it must not read your files without asking.
    const pending: Promise<Attachment | null>[] = []
    let cleanInput = job.text
    for (const m of chat || delivered ? [] : job.text.matchAll(/@([^\s]+)/g)) {
      pending.push(loadAttachment(m[1], this.cwd).catch(() => null))
      cleanInput = cleanInput.replace(m[0], `[${m[1]}]`)
    }
    const mentioned = (await Promise.all(pending)).filter((a): a is Attachment => a !== null)
    if (turn.finished) return
    const attachments = [...job.attachments, ...mentioned]
    // `/your-command args` or `/skill-name task`: the model gets the command's prompt
    // or the skill, the chat keeps what was typed.
    const skill = job.display === undefined ? expandPromptCommand(cleanInput, chat ? null : this.cwd, reservedCommands()) : null
    const asked = skill?.content ?? cleanInput
    // Another agent's words reach the model labelled as such, never as the user's.
    const modelInput = delivered ? fromAgent(job.from!, asked) : asked

    this.emitEvent({
      kind: 'user',
      text: job.display ?? cleanInput,
      ...(job.from !== undefined ? { from: job.from } : {}),
      ...(attachments.length ? { attachments: attachments.map((a) => a.name) } : {}),
      ...(job.queued ? { queued: true as const } : {}),
      ...(job.unasked ? { late: true as const } : {}),
      ...(job.goal ? { goal: true as const } : {}),
    })
    if (!this.title) this.title = job.title ?? titleFrom(job.text)

    // Plan mode can only read. Asked to carry out the plan, switch to build
    // mode instead of letting the agent go round in circles.
    const isQuestion = /\?\s*$/.test(cleanInput)
    // Only the human lifts plan mode; another agent's "go ahead" does not.
    if (job.from === undefined && this.mode === 'plan' && this.history.length > 0 && !isQuestion && IMPLEMENT_INTENT.test(cleanInput)) {
      this.setMode('build')
      this.emitEvent({ kind: 'notice', text: SWITCH_NOTICE })
    }

    // A conversation that filled most of the context window is summarized
    // first: between turns, never in the middle of one.
    await this.autoCompact(turn)
    if (turn.finished) return

    if (chat) mkdirSync(this.cwd, { recursive: true })
    const runtime = this.createRuntime(chat ? 'web' : 'all')
    turn.runtime = runtime
    this.wire(turn, runtime, modelInput)
    // Steers sent while the turn got ready.
    for (const s of turn.steers) runtime.inject(s.text)
    // The runtime normally ends a turn with 'done'; this only catches a run
    // that returns without one. A throw lands in start().
    await runtime.run(modelInput, this.cwd, attachments, this.mode, [...this.history], this.id, { delivered, ...(this.thinking ? { thinking: this.thinking } : {}) })
    if (!turn.finished) {
      this.endReply(turn)
      this.finish(turn, this.stopReason(turn, ''), '')
    }
  }

  /** Compacts the history before this turn's run when the compactor says it is due. */
  private async autoCompact(turn: Turn): Promise<void> {
    const compactor = this.compactor
    if (!compactor || this.history.length === 0) return
    const due = await Promise.resolve(compactor.due(this.contextTokens, this.mode)).catch(() => false)
    if (!due || turn.finished) return
    const ctl = new AbortController()
    turn.compacting = ctl
    try {
      const summary = await compactor.summarize([...this.history], this.mode, ctl.signal)
      if (turn.finished) return
      // An empty summary would make the agent forget everything: keep the history.
      if (!summary) {
        this.emitEvent({ kind: 'notice', text: 'Could not compact the conversation: the model returned no summary.' })
        return
      }
      this.replaceHistory([summaryMessage(summary)])
      // The summary is what this message began with: going back to it keeps the summary.
      const own = this.marks.at(-1)
      if (own) own.h = this.historyBase + this.history.length
      this.emitEvent({ kind: 'notice', text: COMPACTED_NOTICE })
    } catch (err) {
      if (turn.finished) return
      // The prompt still runs, on the full history.
      this.emitEvent({ kind: 'notice', text: `Could not compact the conversation: ${(err as Error)?.message ?? String(err)}` })
    } finally {
      turn.compacting = null
    }
  }

  private textOut(turn: Turn): Out {
    return (d) => {
      if (turn.gap) {
        turn.gap = false
        d = '\n\n' + d
      }
      this.emitEvent({ kind: 'text', delta: d })
    }
  }

  private delta(turn: Turn): Delta {
    const text = this.textOut(turn)
    return (kind, d) => kind === 'text' ? turn.answer.push(d, text) : this.emitEvent({ kind, delta: d })
  }

  /** One model reply is over; returns whether it showed any text. */
  private endReply(turn: Turn): boolean {
    turn.splitter.flush(this.delta(turn))
    const shown = turn.answer.end(this.textOut(turn))
    if (shown) turn.gap = true
    return shown
  }

  /** The reply was a tool call; its held-back text is the call itself. */
  private dropReply(turn: Turn): void {
    turn.splitter.flush(this.delta(turn))
    if (turn.answer.discard()) turn.gap = true
  }

  private wire(turn: Turn, rt: RuntimeLike, modelInput: string): void {
    const delta = this.delta(turn)
    // Events after the turn ended (a late emit from an aborted run) are dropped.
    const on = <T extends unknown[]>(event: string, fn: (...args: T) => void) =>
      rt.on(event, (...args: unknown[]) => { if (!turn.finished) fn(...(args as T)) })

    on('thinking', () => { this.endReply(turn) })
    on<[string]>('token', (token) => {
      const retry = RETRY_LINE.exec(token)
      if (!retry) return turn.splitter.push(token, delta)
      // The runtime retries without a new 'thinking': what the failed attempt
      // left half-streamed must not run into the retried reply.
      turn.splitter.reset()
      if (turn.answer.discard()) turn.gap = true
      const detail = retry[1].replace(/^Retrying after error: /, '')
      this.emitEvent({
        kind: 'notice',
        text: NETWORK_ERROR.test(detail)
          ? 'The model server did not answer. Trying again.'
          : `Trying again after an error: ${detail}`,
      })
    })
    on<[{ toolCall: ToolCall; reason: string; diffPreview?: DiffPreview; dangerous?: boolean; once?: boolean; rule?: string; parent?: ToolCall; subagent?: string }]>(
      'confirm_required',
      ({ toolCall, reason, diffPreview, dangerous, once, rule, parent, subagent }) => {
        this.dropReply(turn)
        // A subagent's card: its step hangs off the task call that started it.
        const parentId = parent ? this.toolIds.get(parent) : undefined
        const id = this.newToolId(toolCall)
        this.permissionId = id
        this.permissionHunks = diffPreview?.hunks?.length ?? 0
        this.emitEvent({
          kind: 'permission', id, tool: toolCall.tool, args: toolCall.arguments, reason,
          dangerous: !!dangerous,
          ...(diffPreview ? { diff: diffFromPreview(diffPreview) } : {}),
          ...(once ? { once: true as const } : {}),
          ...(rule ? { rule } : {}),
          ...(parentId ? { parent: parentId, ...(subagent ? { subagent } : {}) } : {}),
        })
      },
    )
    // A subagent's steps: shown under its task call, never part of the conversation the model sees.
    on<[SubagentEvent]>('subagent', (e) => {
      const parent = this.toolIds.get(e.parent)
      if (!parent) return
      if (e.kind === 'notice') return this.emitEvent({ kind: 'notice', text: `${e.agent}: ${e.text}` })
      if (e.kind === 'tool_call') {
        const id = this.toolIds.get(e.toolCall) ?? this.newToolId(e.toolCall)
        return this.emitEvent({ kind: 'tool_call', id, tool: e.toolCall.tool, args: e.toolCall.arguments, parent })
      }
      const id = this.toolIds.get(e.toolCall)
      if (!id) return
      if (e.kind === 'tool_output') return this.emitEvent({ kind: 'tool_output', id, chunk: e.chunk, parent })
      this.toolIds.delete(e.toolCall)
      this.openTools = this.openTools.filter((t) => t !== id)
      if (this.permissionId === id) this.permissionId = null
      const diff = diffFromResult(e.result)
      this.emitEvent({
        kind: 'tool_result', id, success: e.result.success, output: tail(e.result.output || ''),
        ...(e.result.error !== undefined ? { error: tail(e.result.error) } : {}),
        ...(diff ? { diff } : {}),
        parent,
      })
    })
    on<[{ toolCall: ToolCall }]>('tool_call', ({ toolCall }) => {
      this.dropReply(turn)
      const id = this.toolIds.get(toolCall) ?? this.newToolId(toolCall)
      // The to-do list shows as the list itself (from its result), not as a step.
      if (toolCall.tool === 'todo_write') return
      this.emitEvent({ kind: 'tool_call', id, tool: toolCall.tool, args: toolCall.arguments })
    })
    on<[{ toolCall: ToolCall; chunk: string }]>('tool_output', ({ toolCall, chunk }) => {
      this.emitEvent({ kind: 'tool_output', id: this.toolIdFor(toolCall), chunk })
    })
    on<[{ toolCall: ToolCall; result: ToolResult }]>('tool_result', ({ toolCall, result }) => {
      const id = this.toolIdFor(toolCall)
      this.toolIds.delete(toolCall)
      this.openTools = this.openTools.filter((t) => t !== id)
      if (this.permissionId === id) this.permissionId = null
      const out = result.success
        ? (result.output || '').slice(0, TOOL_OUTPUT_LIMIT)
        : `error: ${result.error || 'unknown'}`
      // Starting a project's MCP server was the user's question, not a call of the model's.
      if (toolCall.tool !== MCP_APPROVAL_TOOL) turn.toolMsgs.push(
        { role: 'assistant', content: JSON.stringify({ tool: toolCall.tool, arguments: toolCall.arguments }) },
        { role: 'user', content: `Tool "${toolCall.tool}" result:\n${out}` },
      )
      if (toolCall.tool === 'todo_write') {
        const parsed = result.success ? parseTodos(toolCall.arguments.todos) : null
        if (parsed?.ok) return this.emitEvent({ kind: 'plan', entries: parsed.todos })
        // A list the tool refused shows as a failed step, so the user sees why nothing changed.
        this.emitEvent({ kind: 'tool_call', id, tool: toolCall.tool, args: toolCall.arguments })
      }
      const diff = diffFromResult(result)
      // A command may print megabytes; the chat keeps what a client is sent.
      this.emitEvent({
        kind: 'tool_result', id, success: result.success, output: tail(result.output || ''),
        ...(result.error !== undefined ? { error: tail(result.error) } : {}),
        ...(diff ? { diff } : {}),
      })
    })
    on<[{ message: string }]>('injection', ({ message }) => {
      const i = turn.steers.findIndex((s) => s.text === message)
      if (i >= 0) turn.steers.splice(i, 1)
      // What the model got goes into the history in its place among the steps.
      turn.toolMsgs.push({ role: 'user', content: `[User message during task]: ${message}` })
      this.endReply(turn)
      this.emitEvent({ kind: 'steer', text: message })
      this.queueChanged()
    })
    on<[{ contextTokens: number }]>('usage', ({ contextTokens }) => this.emitEvent({ kind: 'usage', contextTokens }))
    on<[string]>('notice', (text) => this.emitEvent({ kind: 'notice', text }))
    on<[string, ErrorCode?]>('error', (message, code) => {
      turn.errored = true
      this.emitEvent({ kind: 'error', message, ...(code ? { code } : {}) })
    })
    on<[{ response: string; aborted?: boolean; tokenCount?: number; tokensPerSec?: number; inputTokens?: number; model?: string }]>(
      'done',
      ({ response, aborted, tokenCount, tokensPerSec, inputTokens, model }) => {
        const shown = this.endReply(turn)
        if (!aborted && response) {
          // A text-mode reply that was only a tool call plus "DONE: …" showed
          // nothing; its summary is the answer.
          if (!shown) {
            const summary = new AnswerFilter()
            summary.push(parseThinking(response).response, this.textOut(turn))
            summary.end(this.textOut(turn))
          }
          this.history.push(
            { role: 'user', content: modelInput },
            ...turn.toolMsgs,
            { role: 'assistant', content: response },
          )
          if (this.history.length > HISTORY_LIMIT) this.historyBase += this.history.splice(0, this.history.length - HISTORY_LIMIT).length
        }
        this.finish(turn, this.stopReason(turn, response), response || '', { tokenCount, tokensPerSec, inputTokens, model })
      },
    )
  }

  /** A run the runtime stopped itself (a denied permission) still ended normally. */
  private stopReason(turn: Turn, response: string): StopReason {
    if (turn.cancelled) return 'cancelled'
    return turn.errored && !response ? 'error' : 'end_turn'
  }

  private finish(turn: Turn, stopReason: StopReason, response: string, stats: { tokenCount?: number; tokensPerSec?: number; inputTokens?: number; model?: string } = {}): void {
    if (turn.finished) return
    turn.finished = true
    this.permissionId = null
    this.toolIds.clear()
    this.openTools = []
    this.emitEvent({
      kind: 'done', stopReason,
      response: stopReason === 'cancelled' ? '' : response,
      ...(stats.tokenCount !== undefined ? { tokenCount: stats.tokenCount } : {}),
      ...(stats.tokensPerSec !== undefined ? { tokensPerSec: stats.tokensPerSec } : {}),
      durationMs: Date.now() - turn.startedAt,
      // For /usage (core/usage.ts): when it ended, what the server read, which model ran.
      at: Date.now(),
      ...(typeof stats.inputTokens === 'number' && stats.inputTokens > 0 ? { inputTokens: stats.inputTokens } : {}),
      ...(typeof stats.model === 'string' && stats.model ? { model: stats.model } : {}),
    })
    this.turn = null
    // Steers the model never got are not lost: they run next, in front of the queue.
    const late = turn.steers.splice(0).map((s): Job => ({
      id: s.id, text: s.text, attachments: [], resolve: () => {}, queued: true, unasked: true,
    }))
    this.queue.unshift(...late)
    // A stop leaves your messages waiting until you resume them.
    if (turn.cancelled && this.queue.length > 0) this.paused = true
    this.save()
    if (announced(turn.job)) this.emit('turn', 'end')
    turn.job.resolve(stopReason)
    this.queueChanged()
    this.next()
  }

  private newToolId(toolCall: ToolCall): string {
    const id = `t${++this.toolSeq}`
    this.toolIds.set(toolCall, id)
    this.openTools.push(id)
    return id
  }

  /** The id of this call; a call the runtime did not announce belongs to the latest open one. */
  private toolIdFor(toolCall: ToolCall): string {
    return this.toolIds.get(toolCall) ?? this.openTools.at(-1) ?? this.newToolId(toolCall)
  }

  private emitEvent(e: ChatEvent): void {
    // Each message remembers where it began, so rewind can go back to it.
    if (e.kind === 'user') this.marks.push({ t: this.transcript.length, h: this.historyBase + this.history.length, f: fileHistory.nextSeq(this.id) })
    // Streams arrive in many small pieces; the transcript keeps one event per run of them.
    const last = this.transcript.at(-1)
    if (last && (e.kind === 'text' || e.kind === 'thought') && last.kind === e.kind) {
      last.delta += e.delta
    } else if (last && e.kind === 'tool_output' && last.kind === 'tool_output' && last.id === e.id) {
      last.chunk = tail(last.chunk + e.chunk)
    } else {
      this.transcript.push({ ...e })
    }
    this.scheduleSave()
    this.emit('event', e)
    // The goal follows the turns: a step started, a permission waits or was answered, a turn ended.
    if (e.kind === 'done') this.goal.turnEnded({ stopReason: e.stopReason, tokens: e.tokenCount })
    else if (e.kind === 'user' || e.kind === 'permission' || e.kind === 'tool_result') this.goal.refresh()
  }

  /** Save 500 ms after the last change, but no later than 5 s after the first unsaved one. */
  private scheduleSave(): void {
    if (!this.persist) return
    const now = Date.now()
    if (this.saveTimer) clearTimeout(this.saveTimer)
    else this.dirtySince = now
    const wait = Math.min(SAVE_DELAY_MS, SAVE_MAX_WAIT_MS - (now - this.dirtySince))
    this.saveTimer = setTimeout(() => this.save(), Math.max(0, wait))
    this.saveTimer.unref?.()
  }

  private save(): void {
    if (!this.persist) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    try {
      saveChat(this.toStored())
    } catch {
      // Saving is best effort: a full or read-only disk must not end the chat.
    }
  }
}
