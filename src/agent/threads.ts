// Threads: a coordinator chat splits a larger goal into threads, parallel
// chats that each work on one part, each on a branch of its own (a git
// worktree, src/agent/worktree.ts). The coordinator proposes the plan; nothing
// starts before the user confirms it (and may change it first). Then each
// thread runs as a chat of its own, the number running at once held to the
// "threads.parallel" setting (a local model serves one request at a time unless
// its server is told otherwise), and the coordinator hears of each thread that
// finishes, fails or waits for the user. At the end it sums up, and the user
// reviews, merges or discards each branch: nothing merges by itself.
//
// A thread can also go to another agent (Claude Code, Codex, ...), as a chat
// with that agent. It works in the project folder then: those agents start in
// the folder they were given, so there is no separate branch for them.
//
// The board of a coordinator (its goal, the proposed plan and its threads) is
// kept in ~/.localcode/threads/<coordinator chat id>.json. A chat is a
// coordinator while it has a board. Threads never start threads of their own.
//
// Trust: the plan the user confirmed is the user's, so each thread's task runs
// like a message of the user's. What the coordinator's model sends a thread
// later (thread_send) is labelled as coming from the coordinator, so every step
// it leads to asks first, as for any other agent's message.

import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as path from 'path'
import { ConfigManager } from '../config/ConfigManager'
import type { ChatSession } from '../core/ChatSession'
import type { ChatEvent, StopReason } from '../core/events'
import { FOREIGN_KINDS, isForeignKind, type ForeignKind } from '../hub/foreign'
import { localcodeHome } from '../shared/home'
import { describeTool } from '../shared/toolText'
import type { ToolResult, ToolSchema } from '../shared/types'
import { stripControl } from '../shared/utils'
import {
  WorktreeError, availability, createWorktree, discardWorktree, findWorktree, isInside, keepWorktree, mergeWorktree,
  projectDir, reviewWorktree, type Review, type WorktreeInfo,
} from './worktree'

// ── Limits and names ─────────────────────────────────────────────────────────

/** Threads one plan may have. */
export const MAX_PLAN = 8
/** Threads one coordinator may have in all. */
export const MAX_THREADS = 24
const MAX_TITLE = 80
const MAX_TASK = 4000
const MAX_GOAL = 4000
/** A thread's report as the coordinator and the card get it. */
export const RESULT_CHARS = 4000
const STEP_CHARS = 100
const ERROR_CHARS = 300
/** Threads at once, by default: a local model serves one request at a time. */
export const DEFAULT_PARALLEL = 1
export const MAX_PARALLEL = 8

/** The coordinator's tools; offered only in a coordinator chat. */
export const THREAD_TOOLS: ReadonlySet<string> = new Set(['threads_start', 'threads_status', 'thread_send', 'thread_result'])
/** What a coordinator may call while it plans (plan mode): all but sending a thread work. */
export const THREAD_PLAN_TOOLS: ReadonlySet<string> = new Set(['threads_start', 'threads_status', 'thread_result'])

/** The name a thread's message from the coordinator's model carries (never the user's). */
export const COORDINATOR_FROM = 'coordinator'
/** The name the closing summary request carries. */
export const THREADS_FROM = 'threads'

export type ThreadAgent = 'localcode' | ForeignKind
export const THREAD_AGENTS: readonly ThreadAgent[] = ['localcode', ...FOREIGN_KINDS]
export const AGENT_LABEL: Record<ThreadAgent, string> = {
  localcode: 'LocalCode', claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', opencode: 'opencode',
}

/**
 * queued: waits for a free slot. starting: its chat and branch are being made.
 * waiting: a permission card waits for the user. stopped: LocalCode closed while it ran.
 */
export type ThreadStatus = 'queued' | 'starting' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'stopped'
export type ThreadOutcome = 'merged' | 'kept' | 'discarded'
export type ThreadAction = 'review' | 'merge' | 'keep' | 'discard'

const ACTIVE: ReadonlySet<ThreadStatus> = new Set(['starting', 'running', 'waiting'])
const ENDED: ReadonlySet<ThreadStatus> = new Set(['done', 'failed', 'cancelled', 'stopped'])
export const isActive = (s: ThreadStatus) => ACTIVE.has(s)
export const isEnded = (s: ThreadStatus) => ENDED.has(s)

export interface PlanItem { title: string; task: string; agent: ThreadAgent }

export interface ThreadRecord extends PlanItem {
  /** 1, 2, ...: how the user and the coordinator name it. */
  index: number
  status: ThreadStatus
  /** Its chat (a LocalCode chat or a chat with another agent); null until it starts. */
  chatId: string | null
  /** Its branch, when it works on one, and the branch that came from (what a merge goes into). */
  branch?: string
  base?: string
  /** Why it works in the project folder rather than on a branch of its own. */
  note?: string
  /** The latest step it took, as a short line. */
  lastStep?: string
  /** Its report: the answer of its latest turn. */
  result?: string
  error?: string
  startedAt?: number
  endedAt?: number
  outcome?: ThreadOutcome
}

export interface Board {
  version: 1
  coordinator: string
  cwd: string
  goal: string
  /** A plan the coordinator proposed and the user has not confirmed yet. */
  plan: PlanItem[] | null
  threads: ThreadRecord[]
  /** Queued threads wait until resumed (LocalCode closed while they waited). */
  paused: boolean
  /** The closing summary was asked for this round of threads. */
  summarized: boolean
  createdAt: number
  updatedAt: number
}

/** planning: waits for the coordinator's plan; proposed: for the user's; done: every thread ended. */
export type BoardState = 'planning' | 'proposed' | 'running' | 'paused' | 'done'

export interface BoardView {
  coordinator: string
  goal: string
  cwd: string
  state: BoardState
  paused: boolean
  /** Threads that may run at once (the setting). */
  parallel: number
  plan: PlanItem[] | null
  threads: ThreadRecord[]
  /** Other agents a thread may go to here (none in the terminal). */
  agents: ThreadAgent[]
}

/** How a chat list entry shows its place in threads. */
export type ThreadLink =
  | { thread: { coordinator: string; index: number; status: ThreadStatus; title: string } }
  | { threads: { total: number; running: number; waiting: number; queued: number; done: number; failed: number; state: BoardState } }

// ── Text ─────────────────────────────────────────────────────────────────────

const oneLine = (s: string, max: number) => {
  const t = stripControl(s.replace(/[\r\n\t]+/g, ' ')).replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t
}
const clip = (s: string, max: number) => {
  const t = stripControl(s).trim()
  return t.length > max ? `${t.slice(0, max)}\n[cut at ${max} characters]` : t
}

/** A plan from the coordinator's tool call or the user's edit; an error that says what is wrong. */
export function parsePlan(raw: unknown, agents: readonly ThreadAgent[] = THREAD_AGENTS): { plan: PlanItem[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: 'threads must be a list of {title, task, agent}.' }
  if (raw.length === 0) return { error: 'The plan has no threads.' }
  if (raw.length > MAX_PLAN) return { error: `A plan has at most ${MAX_PLAN} threads.` }
  const plan: PlanItem[] = []
  for (const [i, item] of raw.entries()) {
    const o = item as Record<string, unknown> | null
    if (!o || typeof o !== 'object') return { error: `Thread ${i + 1} is not an object.` }
    const task = typeof o.task === 'string' ? clip(o.task, MAX_TASK) : ''
    if (!task) return { error: `Thread ${i + 1} has no task.` }
    const title = oneLine(typeof o.title === 'string' && o.title.trim() ? o.title : task, MAX_TITLE)
    const agent = o.agent === undefined || o.agent === null || o.agent === '' ? 'localcode' : String(o.agent).toLowerCase()
    if (!THREAD_AGENTS.includes(agent as ThreadAgent)) return { error: `Thread ${i + 1}: unknown agent "${oneLine(agent, 40)}". Use one of: ${agents.join(', ')}.` }
    if (!agents.includes(agent as ThreadAgent)) return { error: `Thread ${i + 1}: ${AGENT_LABEL[agent as ThreadAgent]} threads run in the desktop app only. Use localcode here.` }
    plan.push({ title, task, agent: agent as ThreadAgent })
  }
  return { plan }
}

/** What /threads <goal> asks the coordinator's model. */
export function planPrompt(goal: string): string {
  return [
    `Break this goal into threads that run in parallel, each as a chat of its own on a branch of its own:`,
    '',
    goal,
    '',
    'Look at the project first if you need to (read only). Then call threads_start once, with 2 to 5 threads.',
    'Each thread needs a short title and a task that stands on its own: the thread sees only its task and the goal, not this conversation.',
    'Give each thread different files, so their branches merge cleanly. Use agent "localcode" unless the user asked for another agent.',
    'Do not do the work yourself. The user confirms the plan before anything starts.',
  ].join('\n')
}

/** What a thread's model gets as its first message. */
export function threadPrompt(board: Board, rec: ThreadRecord): string {
  const others = board.threads.filter((t) => t.index !== rec.index && t.status !== 'cancelled')
  return [
    `You work on one thread of a larger goal. Other threads work on the other parts at the same time, each on a branch of its own.`,
    '',
    `Goal: ${board.goal}`,
    '',
    `Your part (thread ${rec.index}, "${rec.title}"):`,
    rec.task,
    ...(others.length ? ['', 'The other threads (not yours to do):', ...others.map((t) => `- ${t.index}. ${t.title}`)] : []),
    '',
    'Do only your part, and stay out of files the other threads work on. Do not merge or push. When you are done, answer with a short report: what you changed (files), how you checked it, and what is left open.',
  ].join('\n')
}

/** The closing request to the coordinator once every thread ended. */
export function summaryPrompt(board: Board, round: ThreadRecord[]): string {
  return [
    `All ${round.length === 1 ? 'threads have' : `${round.length} threads have`} ended for the goal: ${board.goal}`,
    '',
    ...round.flatMap((t) => [
      `${t.index}. ${t.title} (${AGENT_LABEL[t.agent]}${t.branch ? `, branch ${t.branch}` : ''}): ${t.status}`,
      ...(t.result ? [`   Report: ${clip(t.result, 1500).replace(/\n/g, '\n   ')}`] : []),
      ...(t.error ? [`   Error: ${t.error}`] : []),
    ]),
    '',
    'Sum up for the user in a few lines: what each thread did, what failed, and what to check before merging. Do not merge anything: the user reviews, merges or discards each branch.',
  ].join('\n')
}

/** The coordinator's part of the system prompt. */
export function coordinatorSection(native: boolean): string {
  const tools = native ? '' : `

### Thread tools
- **threads_start**: Propose threads; they start once the user confirms the plan
  {"tool": "threads_start", "arguments": {"threads": [{"title": "API endpoint", "task": "Add GET /health to src/server.ts that returns {ok: true}, with a test.", "agent": "localcode"}]}}
- **threads_status**: Each thread's state, branch and latest step
  {"tool": "threads_status", "arguments": {}}
- **thread_result**: A thread's report
  {"tool": "thread_result", "arguments": {"thread": 1}}
- **thread_send**: Send a thread a message (it runs as soon as the thread is free)
  {"tool": "thread_send", "arguments": {"thread": 1, "text": "Also cover the error case."}}`
  return `

## Threads

You coordinate threads: parallel chats that each work on one part of a goal, on a branch of their own.
- threads_start proposes threads. They start only once the user confirms the plan, and the user may change it. After calling it, stop and wait.
- threads_status shows each thread's state; thread_result reads a thread's report; thread_send sends a thread a message.
- You hear from the threads on your own: a note appears here when one finishes, fails or waits for the user.
- The user reviews, merges or discards each thread's branch. Never merge or discard yourself.${tools}`
}

export function threadSchemas(planMode: boolean): ToolSchema[] {
  const all: ToolSchema[] = [
    {
      name: 'threads_start',
      description: 'Propose threads: parallel chats that each work on one part of the goal, on a branch of their own. They start only after the user confirms the plan (and may change it). Each task must stand on its own.',
      parameters: {
        type: 'object',
        properties: {
          threads: {
            type: 'array',
            description: `1 to ${MAX_PLAN} threads`,
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'A short title, 2 to 6 words' },
                task: { type: 'string', description: 'The whole task for this thread: what to change, where, and how to check it' },
                agent: { type: 'string', enum: [...THREAD_AGENTS], description: 'Who does it; localcode unless the user asked for another agent' },
              },
              required: ['title', 'task'],
            },
          },
        },
        required: ['threads'],
      },
    },
    { name: 'threads_status', description: "Each thread's state, branch and latest step.", parameters: { type: 'object', properties: {}, required: [] } },
    {
      name: 'thread_result',
      description: "A thread's report (the answer of its latest turn).",
      parameters: { type: 'object', properties: { thread: { type: 'integer', description: 'The thread number' } }, required: ['thread'] },
    },
    {
      name: 'thread_send',
      description: 'Send a thread a message. It runs as soon as the thread is free; each step it leads to asks the user first.',
      parameters: {
        type: 'object',
        properties: { thread: { type: 'integer', description: 'The thread number' }, text: { type: 'string', description: 'The message' } },
        required: ['thread', 'text'],
      },
    },
  ]
  return planMode ? all.filter((t) => THREAD_PLAN_TOOLS.has(t.name)) : all
}

const STATUS_TEXT: Record<ThreadStatus, string> = {
  queued: 'queued', starting: 'starting', running: 'running', waiting: 'waits for the user',
  done: 'done', failed: 'failed', cancelled: 'cancelled', stopped: 'stopped',
}

/** threads_status's answer, and /threads in the terminal. */
export function statusText(view: BoardView): string {
  if (!view.threads.length && !view.plan) return `No threads yet. Goal: ${view.goal || '(none)'}`
  const lines = [`Goal: ${view.goal}`]
  if (view.plan) lines.push(`A plan of ${view.plan.length} threads waits for the user's confirmation.`)
  for (const t of view.threads) {
    lines.push(`${t.index}. ${t.title} [${AGENT_LABEL[t.agent]}] ${STATUS_TEXT[t.status]}${t.branch ? `, branch ${t.branch}` : ''}${t.outcome ? `, ${t.outcome}` : ''}`)
    if (t.lastStep && !isEnded(t.status)) lines.push(`   latest step: ${t.lastStep}`)
    if (t.error) lines.push(`   error: ${t.error}`)
  }
  if (view.paused) lines.push('Queued threads wait until the user resumes them.')
  return lines.join('\n')
}

// ── Store ────────────────────────────────────────────────────────────────────

const CHAT_ID = /^c_[a-z0-9]{12}$/

export const threadsDir = () => path.join(localcodeHome(), 'threads')

function boardFile(id: string): string | null {
  return CHAT_ID.test(id) ? path.join(threadsDir(), `${id}.json`) : null
}

const STATUSES: readonly string[] = ['queued', 'starting', 'running', 'waiting', 'done', 'failed', 'cancelled', 'stopped']

function validBoard(b: any, id: string): b is Board {
  return !!b && b.version === 1 && b.coordinator === id && typeof b.cwd === 'string' && path.isAbsolute(b.cwd)
    && typeof b.goal === 'string' && Array.isArray(b.threads)
    && b.threads.every((t: any) => t && Number.isInteger(t.index) && typeof t.title === 'string' && typeof t.task === 'string'
      && THREAD_AGENTS.includes(t.agent) && STATUSES.includes(t.status) && (t.chatId === null || typeof t.chatId === 'string'))
    && (b.plan === null || Array.isArray(b.plan))
}

export function loadBoard(id: string): Board | null {
  const file = boardFile(id)
  if (!file) return null
  try {
    const b = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return validBoard(b, id) ? { ...b, paused: b.paused === true, summarized: b.summarized === true } : null
  } catch {
    return null
  }
}

export function saveBoard(b: Board): void {
  const file = boardFile(b.coordinator)
  if (!file) throw new Error(`Invalid chat id: ${b.coordinator}`)
  fs.mkdirSync(threadsDir(), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(b, null, 2), 'utf-8')
  fs.renameSync(tmp, file)
}

export function deleteBoard(id: string): void {
  const file = boardFile(id)
  if (file) fs.rmSync(file, { force: true })
}

function listBoardIds(): string[] {
  try {
    return fs.readdirSync(threadsDir()).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter((id) => CHAT_ID.test(id))
  } catch {
    return []
  }
}

/** The setting: threads that may run at once. */
export function parallelLimit(): number {
  const n = Number(ConfigManager.getInstance().get().threads?.parallel)
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_PARALLEL) : DEFAULT_PARALLEL
}

// ── Manager ──────────────────────────────────────────────────────────────────

/** A thread that went to another agent, as the front end runs it. */
export interface ForeignThread {
  id: string
  /** Sends `text` as the user's message (or, with `from`, as that sender's); resolves its stop reason. */
  prompt(text: string, opts?: { display?: string; from?: string }): Promise<string>
  cancel(): void
}

/** What a foreign thread reports back while it works. */
export interface ForeignSink {
  step(text: string): void
  text(delta: string): void
  waiting(on: boolean): void
}

/** What the manager needs from the front end (the ACP server or the terminal). */
export interface ThreadHost {
  /** A new LocalCode chat in `cwd`, live: its events reach the user like any chat's. */
  createChat(cwd: string, title: string): ChatSession
  /** The LocalCode chat `id`, opened from disk when it is not live; null when it is gone. */
  openChat(id: string): ChatSession | null
  /** A new chat with another agent in `cwd`; absent where there are none (the terminal). */
  startForeign?(agent: ForeignKind, cwd: string, title: string, sink: ForeignSink): ForeignThread
  /** The chat with another agent `id`, reopened; null when it is gone. */
  openForeign?(id: string, sink: ForeignSink): ForeignThread | null
  /** A board changed (its view), and when a thread's chat was made, before its first message. */
  changed(view: BoardView): void
  /** A note in the coordinator's chat (a thread started, ended or waits). */
  note(coordinator: string, text: string): void
  /**
   * Every thread ended: the coordinator's model sums up. `text` goes to the model, labelled as
   * not the user's (THREADS_FROM); the chat shows `display`.
   */
  summarize(coordinator: string, text: string, display: string): void
}

const fail = (error: string): ToolResult => ({ success: false, output: '', error })
const ok = (output: string): ToolResult => ({ success: true, output })

/** A user-facing refusal (the ACP server sends it as the error message). */
export class ThreadsError extends Error {}

/** A turn that ended on its own words that it stopped: not done. */
const STOPPED = /^(Task stopped|Stopped):|^Reached maximum iteration limit|^No response in \d+ seconds/

export class ThreadManager extends EventEmitter {
  private host: ThreadHost | null = null
  private readonly boards = new Map<string, Board>()
  /** Live LocalCode thread chats we listen to, by chat id: what stops listening. */
  private readonly watched = new Map<string, () => void>()
  private readonly foreign = new Map<string, ForeignThread>()
  /** Text of a foreign thread's running turn, by chat id. */
  private readonly foreignText = new Map<string, string>()
  /** Which board and thread a chat is, by chat id. */
  private readonly owners = new Map<string, { board: string; index: number }>()
  private ownersLoaded = false

  /** The front end that runs threads in this process; null detaches it. */
  attach(host: ThreadHost | null): void {
    if (host === null) {
      for (const stop of this.watched.values()) stop()
      this.watched.clear()
      this.foreign.clear()
      this.foreignText.clear()
    }
    this.host = host
  }

  get attached(): boolean { return this.host !== null }

  /** The agents a thread may go to in this front end. */
  agents(): ThreadAgent[] {
    return this.host?.startForeign ? [...THREAD_AGENTS] : ['localcode']
  }

  // ── Boards ──

  /** The board of coordinator `id`, from memory or disk; null when the chat coordinates nothing. */
  board(id: string): Board | null {
    let b = this.boards.get(id) ?? null
    if (b) return b
    b = loadBoard(id)
    if (!b) return null
    // Nothing runs that a closed LocalCode left running.
    let changed = false
    for (const t of b.threads) {
      if (isActive(t.status)) {
        t.status = 'stopped'
        t.error = 'LocalCode closed while it ran. Open the thread and send a message to go on.'
        t.endedAt = t.endedAt ?? Date.now()
        changed = true
      }
    }
    if (b.threads.some((t) => t.status === 'queued') && !b.paused) { b.paused = true; changed = true }
    this.boards.set(id, b)
    for (const t of b.threads) if (t.chatId) this.owners.set(t.chatId, { board: id, index: t.index })
    if (changed) saveBoard(b)
    return b
  }

  isCoordinator(id: string | undefined): boolean {
    return !!id && this.board(id) !== null
  }

  view(id: string): BoardView | null {
    const b = this.board(id)
    return b ? this.viewOf(b) : null
  }

  private viewOf(b: Board): BoardView {
    return {
      coordinator: b.coordinator, goal: b.goal, cwd: b.cwd, state: stateOf(b), paused: b.paused,
      parallel: parallelLimit(), plan: b.plan ? b.plan.map((p) => ({ ...p })) : null,
      threads: b.threads.map((t) => ({ ...t })), agents: this.agents(),
    }
  }

  /** Where chat `id` belongs: a thread of a coordinator, or a coordinator itself. */
  link(id: string): ThreadLink | null {
    this.loadOwners()
    const own = this.owners.get(id)
    if (own) {
      const t = this.board(own.board)?.threads.find((x) => x.index === own.index && x.chatId === id)
      if (t) return { thread: { coordinator: own.board, index: t.index, status: t.status, title: t.title } }
    }
    const b = this.board(id)
    if (!b) return null
    const n = (s: ThreadStatus[]) => b.threads.filter((t) => s.includes(t.status)).length
    return {
      threads: {
        total: b.threads.length, running: n(['starting', 'running']), waiting: n(['waiting']), queued: n(['queued']),
        done: n(['done']), failed: n(['failed', 'cancelled', 'stopped']), state: stateOf(b),
      },
    }
  }

  /** A chat list entry with its place in threads. */
  withLink<T extends { id: string }>(c: T): T & Partial<ThreadLink> {
    const l = this.link(c.id)
    return l ? { ...c, ...l } : c
  }

  private loadOwners(): void {
    if (this.ownersLoaded) return
    this.ownersLoaded = true
    for (const id of listBoardIds()) this.board(id)
  }

  private save(b: Board): void {
    b.updatedAt = Date.now()
    saveBoard(b)
    this.host?.changed(this.viewOf(b))
    this.emit('changed', b.coordinator)
  }

  // ── Plan ──

  /**
   * /threads <goal>: chat `coordinator` coordinates from now on. Returns what to
   * send its model, which proposes the plan with threads_start.
   */
  coordinate(coordinator: string, cwd: string, goal: string): string {
    const g = clip(goal, MAX_GOAL)
    if (!g) throw new ThreadsError('Say what the threads should do: /threads <goal>.')
    if (!boardFile(coordinator)) throw new ThreadsError('This chat cannot coordinate threads.')
    const b = this.board(coordinator)
    if (b) {
      b.goal = g
      b.plan = null
      this.save(b)
    } else {
      const now = Date.now()
      const nb: Board = { version: 1, coordinator, cwd, goal: g, plan: null, threads: [], paused: false, summarized: false, createdAt: now, updatedAt: now }
      this.boards.set(coordinator, nb)
      this.save(nb)
    }
    return planPrompt(g)
  }

  /** threads_start: the coordinator proposes; the user confirms. */
  propose(coordinator: string, raw: unknown): ToolResult {
    const b = this.board(coordinator)
    if (!b) return fail('This chat does not coordinate threads. The user starts that with /threads <goal>.')
    const parsed = parsePlan(raw, this.agents())
    if ('error' in parsed) return fail(parsed.error)
    if (b.threads.length + parsed.plan.length > MAX_THREADS) return fail(`A coordinator has at most ${MAX_THREADS} threads.`)
    b.plan = parsed.plan
    this.save(b)
    return ok(`Proposed ${parsed.plan.length} ${parsed.plan.length === 1 ? 'thread' : 'threads'}. The user sees the plan and starts it, perhaps after changing it. Stop here and wait: you will hear from the threads.`)
  }

  /** The user drops the proposed plan. */
  dropPlan(coordinator: string): BoardView {
    const b = this.need(coordinator)
    b.plan = null
    this.save(b)
    return this.viewOf(b)
  }

  /**
   * The user confirms the plan (`items`: as they changed it; default: as proposed). Its
   * threads queue and start as slots free up.
   */
  confirm(coordinator: string, items?: unknown): BoardView {
    if (!this.host) throw new ThreadsError('Threads cannot start here.')
    const b = this.need(coordinator)
    const raw = items === undefined ? b.plan : items
    if (!raw) throw new ThreadsError('There is no plan to start. Describe the goal with /threads <goal>.')
    const parsed = parsePlan(raw, this.agents())
    if ('error' in parsed) throw new ThreadsError(parsed.error)
    if (b.threads.length + parsed.plan.length > MAX_THREADS) throw new ThreadsError(`A coordinator has at most ${MAX_THREADS} threads.`)
    let next = b.threads.reduce((m, t) => Math.max(m, t.index), 0)
    for (const p of parsed.plan) b.threads.push({ ...p, index: ++next, status: 'queued', chatId: null })
    b.plan = null
    b.paused = false
    b.summarized = false
    this.save(b)
    this.schedule()
    return this.viewOf(b)
  }

  /** Queued threads wait no more. */
  resume(coordinator: string): BoardView {
    const b = this.need(coordinator)
    b.paused = false
    this.save(b)
    this.schedule()
    return this.viewOf(b)
  }

  private need(id: string): Board {
    const b = this.board(id)
    if (!b) throw new ThreadsError('This chat does not coordinate threads.')
    return b
  }

  private thread(b: Board, index: unknown): ThreadRecord {
    const n = typeof index === 'string' && /^\d+$/.test(index.trim()) ? Number(index) : index
    const t = Number.isInteger(n) ? b.threads.find((x) => x.index === n) : undefined
    if (!t) throw new ThreadsError(`There is no thread ${String(index)}.${b.threads.length ? ` Threads: 1 to ${b.threads.length}.` : ''}`)
    return t
  }

  // ── Running ──

  /** Local threads that hold a slot. */
  private running(): number {
    let n = 0
    for (const b of this.boards.values()) for (const t of b.threads) if (t.agent === 'localcode' && isActive(t.status)) n++
    return n
  }

  /** Starts what may start: threads with other agents at once, LocalCode's while a slot is free. */
  private schedule(): void {
    if (!this.host) return
    const boards = [...this.boards.values()].filter((b) => !b.paused).sort((a, b) => a.createdAt - b.createdAt)
    for (const b of boards) {
      for (const t of b.threads) {
        if (t.status !== 'queued') continue
        if (t.agent === 'localcode' && this.running() >= parallelLimit()) continue
        void this.start(b, t)
      }
    }
  }

  private async start(b: Board, t: ThreadRecord): Promise<void> {
    const host = this.host!
    t.status = 'starting'
    t.startedAt = Date.now()
    t.error = undefined
    this.save(b)
    try {
      if (t.agent === 'localcode') await this.startLocal(host, b, t)
      else this.startForeign(host, b, t)
    } catch (e) {
      t.status = 'failed'
      t.error = oneLine(e instanceof Error ? e.message : String(e), ERROR_CHARS)
      t.endedAt = Date.now()
      this.say(b, `Thread ${t.index} "${t.title}" could not start: ${t.error}`)
      this.save(b)
      this.afterEnd(b)
    }
  }

  private async startLocal(host: ThreadHost, b: Board, t: ThreadRecord): Promise<void> {
    // Its own branch when the folder can have one; else the project folder, said plainly.
    let cwd = b.cwd
    let made: { info: WorktreeInfo; cwd: string } | null = null
    const avail = await availability(b.cwd)
    if (avail.ok) {
      try {
        made = await createWorktree(b.cwd, t.title)
        cwd = made.cwd
        t.branch = made.info.branch
        t.base = made.info.base
      } catch (e) {
        t.note = `No separate branch: ${e instanceof WorktreeError ? e.message : String(e)} It works in your folder.`
      }
    } else {
      t.note = `No separate branch: ${avail.reason} It works in your folder.`
    }
    if (t.status !== 'starting') {
      // Cancelled while its branch was made.
      if (made) await discardWorktree(made.info).catch(() => undefined)
      t.branch = undefined
      t.base = undefined
      this.save(b)
      return
    }
    const session = host.createChat(cwd, t.title)
    session.title = t.title
    t.chatId = session.id
    this.owners.set(session.id, { board: b.coordinator, index: t.index })
    // A branch shows in the chat's header (as for a new chat on its own branch); working in your folder is said.
    if (t.note) session.notice(t.note)
    // On disk now, so the chat list has it from the start.
    session.moveTo(session.cwd)
    this.watch(session)
    // Clients learn of the chat before its first message.
    this.save(b)
    this.say(b, `Thread ${t.index} "${t.title}" started${t.branch ? ` on branch ${t.branch}` : ' in your folder'}.`)
    void session.prompt(threadPrompt(b, t), { display: t.task, title: t.title, unprompted: true })
  }

  private sinkFor(chatId: () => string | null): ForeignSink {
    return {
      step: (text) => this.onForeign(chatId(), (b, t) => {
        t.lastStep = oneLine(text, STEP_CHARS)
        if (t.status === 'waiting') t.status = 'running'
        return true
      }),
      text: (delta) => {
        const id = chatId()
        if (id) this.foreignText.set(id, (this.foreignText.get(id) ?? '') + delta)
      },
      waiting: (on) => this.onForeign(chatId(), (b, t) => {
        if (on && t.status !== 'waiting' && isActive(t.status)) {
          t.status = 'waiting'
          this.say(b, `Thread ${t.index} "${t.title}" waits for you.`)
          return true
        }
        if (!on && t.status === 'waiting') { t.status = 'running'; return true }
        return false
      }),
    }
  }

  private onForeign(id: string | null, fn: (b: Board, t: ThreadRecord) => boolean): void {
    const own = id ? this.owners.get(id) : undefined
    const b = own ? this.board(own.board) : null
    const t = b?.threads.find((x) => x.index === own!.index)
    if (b && t && fn(b, t)) this.save(b)
  }

  private startForeign(host: ThreadHost, b: Board, t: ThreadRecord): void {
    if (!host.startForeign) throw new ThreadsError(`${AGENT_LABEL[t.agent]} threads run in the desktop app only.`)
    let id: string | null = null
    const chat = host.startForeign(t.agent as ForeignKind, b.cwd, t.title, this.sinkFor(() => id))
    id = chat.id
    t.chatId = chat.id
    t.note = `${AGENT_LABEL[t.agent]} works in your folder: there is no separate branch for other agents.`
    this.owners.set(chat.id, { board: b.coordinator, index: t.index })
    this.foreign.set(chat.id, chat)
    t.status = 'running'
    this.save(b)
    this.say(b, `Thread ${t.index} "${t.title}" started with ${AGENT_LABEL[t.agent]} in your folder.`)
    this.runForeign(b, t, chat, threadPrompt(b, t), { display: t.task })
  }

  private runForeign(b: Board, t: ThreadRecord, chat: ForeignThread, text: string, opts: { display?: string; from?: string }): void {
    this.foreignText.set(chat.id, '')
    chat.prompt(text, opts).then(
      (stop) => this.ended(b, t, stop === 'cancelled' ? 'cancelled' : stop === 'end_turn' ? 'end_turn' : 'error', this.foreignText.get(chat.id) ?? '', stop === 'end_turn' || stop === 'cancelled' ? undefined : `${AGENT_LABEL[t.agent]} stopped: ${stop}.`),
      (e) => this.ended(b, t, 'error', '', oneLine(e instanceof Error ? e.message : String(e), ERROR_CHARS)),
    )
  }

  /** Follows a LocalCode thread's chat: its steps, its waits and the end of each turn. */
  private watch(session: ChatSession): void {
    if (this.watched.has(session.id)) return
    let lastError = ''
    const find = () => {
      const own = this.owners.get(session.id)
      const b = own ? this.board(own.board) : null
      const t = b?.threads.find((x) => x.index === own!.index && x.chatId === session.id)
      return b && t ? { b, t } : null
    }
    const onEvent = (e: ChatEvent) => {
      const f = find()
      if (!f) return
      const { b, t } = f
      switch (e.kind) {
        case 'user':
          if (t.status !== 'running' && t.status !== 'starting') {
            t.status = 'running'
            t.endedAt = undefined
            t.error = undefined
            this.save(b)
          } else if (t.status === 'starting') {
            t.status = 'running'
            this.save(b)
          }
          lastError = ''
          return
        case 'permission':
          if (e.from !== undefined || t.status === 'waiting') return
          t.status = 'waiting'
          this.save(b)
          this.say(b, `Thread ${t.index} "${t.title}" waits for you.`)
          return
        case 'tool_call': {
          if (e.parent) return
          const [verb, target] = describeTool(e.tool, e.args, session.cwd)
          t.lastStep = oneLine(`${verb} ${target}`, STEP_CHARS)
          if (t.status === 'waiting' && !session.waitingForPermission) t.status = 'running'
          this.save(b)
          return
        }
        case 'error':
          lastError = e.message
          return
        case 'done':
          this.ended(b, t, e.stopReason, e.response, lastError)
          return
      }
    }
    const onState = () => {
      const f = find()
      if (f && f.t.status === 'waiting' && !session.waitingForPermission) {
        f.t.status = 'running'
        this.save(f.b)
      }
    }
    session.on('event', onEvent)
    session.on('state', onState)
    this.watched.set(session.id, () => { session.off('event', onEvent); session.off('state', onState) })
  }

  private ended(b: Board, t: ThreadRecord, stop: StopReason, response: string, error?: string): void {
    const text = (response || '').trim()
    if (stop === 'cancelled') {
      t.status = 'cancelled'
    } else if (stop === 'error' || STOPPED.test(text)) {
      t.status = 'failed'
      t.error = oneLine(error || text || 'The turn ended with an error.', ERROR_CHARS)
    } else {
      t.status = 'done'
      t.error = undefined
    }
    if (text) t.result = clip(text, RESULT_CHARS)
    t.endedAt = Date.now()
    this.save(b)
    this.say(b, t.status === 'done'
      ? `Thread ${t.index} "${t.title}" is done.`
      : t.status === 'failed'
        ? `Thread ${t.index} "${t.title}" failed: ${t.error}`
        : `Thread ${t.index} "${t.title}" was stopped.`)
    this.afterEnd(b)
  }

  /** A slot came free; once all of a round ended, the coordinator sums up. */
  private afterEnd(b: Board): void {
    this.schedule()
    if (b.summarized || b.threads.length === 0 || b.threads.some((t) => !isEnded(t.status))) return
    b.summarized = true
    this.save(b)
    const n = b.threads.length
    this.say(b, `All ${n === 1 ? 'threads are' : `${n} threads are`} done. Review, merge or discard each branch.`)
    // Only threads that did something are worth a summary from the model.
    if (b.threads.some((t) => t.status === 'done' || t.status === 'failed')) {
      this.host?.summarize(b.coordinator, summaryPrompt(b, b.threads), 'All threads ended. Sum up what they did.')
    }
  }

  /** A note in the coordinator's chat. */
  private say(b: Board, text: string): void {
    this.host?.note(b.coordinator, text)
  }

  // ── What the user and the coordinator do with a thread ──

  /**
   * Sends thread `index` a message; it runs as soon as the thread is free. `from`: the coordinator's
   * model (labelled, so each step it leads to asks); none: the user's own.
   */
  async send(coordinator: string, index: unknown, text: string, from?: string): Promise<ThreadRecord> {
    const b = this.need(coordinator)
    const t = this.thread(b, index)
    if (!text.trim()) throw new ThreadsError('The message is empty.')
    if (!t.chatId) throw new ThreadsError(`Thread ${t.index} has not started yet.`)
    if (t.agent === 'localcode') {
      const session = this.host?.openChat(t.chatId)
      if (!session) throw new ThreadsError(`The chat of thread ${t.index} is gone.`)
      this.watch(session)
      void session.prompt(text, { ...(from !== undefined ? { from } : {}), unprompted: true })
    } else {
      let chat = this.foreign.get(t.chatId) ?? null
      if (!chat && this.host?.openForeign) {
        const id = t.chatId
        chat = this.host.openForeign(id, this.sinkFor(() => id))
        if (chat) this.foreign.set(id, chat)
      }
      if (!chat) throw new ThreadsError(`The chat of thread ${t.index} is gone.`)
      t.status = 'running'
      t.endedAt = undefined
      this.save(b)
      this.runForeign(b, t, chat, text, from !== undefined ? { from } : {})
    }
    return { ...t }
  }

  /** Stops thread `index`, or every thread of the board; queued ones never start. */
  cancel(coordinator: string, index?: unknown): BoardView {
    const b = this.need(coordinator)
    const list = index === undefined || index === null ? b.threads : [this.thread(b, index)]
    for (const t of list) {
      if (t.status === 'queued') {
        t.status = 'cancelled'
        t.endedAt = Date.now()
        continue
      }
      if (!isActive(t.status) || !t.chatId) {
        // Stopped while its branch was made: start() sees it.
        if (t.status === 'starting') t.status = 'cancelled'
        continue
      }
      if (t.agent === 'localcode') this.host?.openChat(t.chatId)?.cancel()
      else this.foreign.get(t.chatId)?.cancel()
    }
    this.save(b)
    this.afterEnd(b)
    return this.viewOf(b)
  }

  /**
   * Review, merge, keep or discard thread `index`'s branch, with the worktree
   * actions a chat has. Merge never forces: a conflict merges nothing.
   */
  async act(coordinator: string, index: unknown, action: ThreadAction): Promise<{ view: BoardView; message?: string; review?: Review; merged?: boolean; conflicts?: string[] }> {
    const b = this.need(coordinator)
    const t = this.thread(b, index)
    if (!t.chatId || t.agent !== 'localcode') throw new ThreadsError(`Thread ${t.index} has no branch of its own.`)
    const session = this.host?.openChat(t.chatId)
    if (!session) throw new ThreadsError(`The chat of thread ${t.index} is gone.`)
    const info = findWorktree(session.cwd)
    if (!info) throw new ThreadsError(t.outcome ? `Thread ${t.index}'s branch was ${t.outcome} already.` : `Thread ${t.index} has no branch of its own.`)
    if (action === 'review') return { view: this.viewOf(b), review: await worktreeCall(() => reviewWorktree(info)) }
    if (session.busy) throw new ThreadsError(`Thread ${t.index} is still working. Wait until its turn ends.`)
    if (action === 'merge') {
      const r = await worktreeCall(() => mergeWorktree(info, t.title))
      session.moveTo(session.cwd, r.message)
      if (r.merged) { t.outcome = 'merged'; this.save(b) }
      return { view: this.viewOf(b), message: r.message, merged: r.merged, ...(r.merged ? {} : { conflicts: r.conflicts }) }
    }
    const back = projectDir(info, session.cwd)
    await worktreeCall(() => (action === 'keep' ? keepWorktree(info, t.title) : discardWorktree(info)))
    forgetTrust(info)
    const message = action === 'keep'
      ? `Kept branch ${info.branch} and removed its folder. Back in your folder; git switch ${info.branch} picks it up.`
      : `Discarded branch ${info.branch} and its folder. Back in your folder.`
    session.moveTo(back, message)
    t.outcome = t.outcome === 'merged' && action === 'discard' ? 'merged' : action === 'keep' ? 'kept' : 'discarded'
    this.save(b)
    return { view: this.viewOf(b), message }
  }

  /** A chat's branch was merged, kept or discarded from the chat itself: its thread's card follows. */
  noteOutcome(chatId: string, outcome: ThreadOutcome): void {
    const own = this.owners.get(chatId)
    const b = own ? this.board(own.board) : null
    const t = b?.threads.find((x) => x.index === own!.index && x.chatId === chatId)
    if (!b || !t) return
    if (outcome === 'discarded' && t.outcome === 'merged') return
    t.outcome = outcome
    this.save(b)
  }

  /** A chat was deleted: a coordinator's threads stop and its board goes; a thread loses its chat. */
  forget(chatId: string): void {
    const b = this.board(chatId)
    if (b) {
      for (const t of b.threads) {
        if (!t.chatId || !isActive(t.status)) continue
        if (t.agent === 'localcode') this.host?.openChat(t.chatId)?.cancel()
        else this.foreign.get(t.chatId)?.cancel()
      }
      for (const t of b.threads) {
        if (t.status === 'queued') t.status = 'cancelled'
        if (t.chatId) this.owners.delete(t.chatId)
      }
      this.boards.delete(chatId)
      deleteBoard(chatId)
      return
    }
    const own = this.owners.get(chatId)
    this.owners.delete(chatId)
    this.watched.get(chatId)?.()
    this.watched.delete(chatId)
    this.foreign.delete(chatId)
    const ob = own ? this.board(own.board) : null
    const t = ob?.threads.find((x) => x.index === own!.index)
    if (!ob || !t) return
    if (!isEnded(t.status)) { t.status = 'cancelled'; t.endedAt = Date.now() }
    t.chatId = null
    t.note = 'Its chat was deleted.'
    this.save(ob)
    this.afterEnd(ob)
  }

  /** A thread's chat id, for the user's view; null while it has none. */
  chatOf(coordinator: string, index: unknown): string | null {
    return this.thread(this.need(coordinator), index).chatId
  }

  /** Whether chat `id` is a thread (so a stored one may be opened for its actions). */
  isThread(id: string): boolean {
    this.loadOwners()
    return this.owners.has(id)
  }

  /** The front end goes away: nothing more starts; boards on disk say what ran. */
  shutdown(): void {
    for (const b of this.boards.values()) {
      let changed = false
      for (const t of b.threads) if (t.status === 'queued' && !b.paused) { b.paused = true; changed = true }
      if (changed) saveBoard(b)
    }
    this.attach(null)
    this.boards.clear()
    this.owners.clear()
    this.ownersLoaded = false
  }
}

function stateOf(b: Board): BoardState {
  if (b.plan) return 'proposed'
  if (b.threads.some((t) => isActive(t.status))) return 'running'
  if (b.threads.some((t) => t.status === 'queued')) return b.paused ? 'paused' : 'running'
  return b.threads.length ? 'done' : 'planning'
}

async function worktreeCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof WorktreeError) throw new ThreadsError(e.message)
    throw e
  }
}

/** Trust given to a folder inside the worktree goes with it. */
function forgetTrust(info: WorktreeInfo): void {
  const cm = ConfigManager.getInstance()
  for (const t of cm.listTrusted()) if (isInside(t, info.path)) cm.untrustPath(t)
}

/** The one manager of this process. */
export const threads = new ThreadManager()

/** The coordinator's tools, called by its model. `owner` is the calling chat. */
export async function runThreadTool(tool: string, args: Record<string, unknown>, owner: string | undefined, manager: ThreadManager = threads): Promise<ToolResult> {
  if (!owner || !manager.isCoordinator(owner)) return fail('Only a chat that coordinates threads can use this. The user starts that with /threads <goal>.')
  try {
    switch (tool) {
      case 'threads_start': return manager.propose(owner, args.threads)
      case 'threads_status': return ok(statusText(manager.view(owner)!))
      case 'thread_result': {
        const view = manager.view(owner)!
        const n = typeof args.thread === 'string' ? Number(args.thread) : args.thread
        const t = view.threads.find((x) => x.index === n)
        if (!t) return fail(`There is no thread ${String(args.thread)}.`)
        if (!isEnded(t.status)) return ok(`Thread ${t.index} is ${STATUS_TEXT[t.status]}${t.lastStep ? `; latest step: ${t.lastStep}` : ''}. No report yet.`)
        return ok(t.result ? `Thread ${t.index} (${t.status}):\n${t.result}` : `Thread ${t.index} ${t.status} without a report.${t.error ? ` ${t.error}` : ''}`)
      }
      case 'thread_send': {
        const text = typeof args.text === 'string' ? args.text : ''
        const t = await manager.send(owner, args.thread, text, COORDINATOR_FROM)
        return ok(`Sent to thread ${t.index}. It runs the message as soon as it is free.`)
      }
      default: return fail(`Unknown tool: ${tool}`)
    }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}
