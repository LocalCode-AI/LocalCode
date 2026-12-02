// A goal (/goal): one lasting aim per chat that the agent works toward over
// many turns. After each turn a short self-check asks the model whether the goal
// is reached; when it is not, the next turn starts on its own, until the goal is
// met, the budget (steps, time or tokens) is used up, or the user steps in.
// Only the system pauses or resumes a goal: the model has no tool for it, it
// only answers the check. A goal is saved with its chat and comes back paused
// after a restart, never running on its own.
//
// Shared by ChatSession (desktop app, ACP) and the TUI; both give a GoalHost.

import { ConfigManager } from '../config/ConfigManager'
import { LLMRouter } from '../llm/LLMRouter'
import type { Message } from '../shared/types'
import { parseThinking, stripControl } from '../shared/utils'
import { conversationDigest } from './compact'
import type { ChatMode, StopReason } from './events'

/** active: works on it. paused: waits for you. met: the check found it reached. exhausted: the budget is used up. */
export type GoalStatus = 'active' | 'paused' | 'met' | 'exhausted'
/** What an active goal is doing right now: a turn runs, the check runs, a permission waits for you, or nothing. */
export type GoalPhase = 'working' | 'checking' | 'waiting' | 'idle'

/** steps: turns (always set, DEFAULT_GOAL_STEPS unless asked). ms: working time. tokens: tokens the model wrote. */
export interface GoalBudget { steps: number; ms?: number; tokens?: number }
export interface GoalUsed { steps: number; ms: number; tokens: number }

export interface StoredGoal {
  text: string
  status: GoalStatus
  budget: GoalBudget
  used: GoalUsed
  /** Why it is paused, met or used up, in a sentence. */
  note?: string
  /** What the last check found missing (or why it is met). */
  check?: string
  createdAt: number
  updatedAt: number
}

/** A goal as clients see it. */
export interface GoalView extends StoredGoal { phase: GoalPhase }

/** What the self-check found. blocked: it cannot go on without the user (a question, a decision). */
export interface GoalVerdict { verdict: 'met' | 'not_met' | 'blocked'; reason: string }

/** Asks whether a goal is reached; tests pass a fake. Throws when the model cannot be asked. */
export interface GoalJudge {
  check(goal: string, history: Message[], mode: ChatMode, signal: AbortSignal): Promise<GoalVerdict>
}

/** Turns a goal may take when its budget names none: a goal never runs forever. */
export const DEFAULT_GOAL_STEPS = 20
export const MAX_GOAL_STEPS = 200
export const MAX_GOAL_TEXT = 2000
const MIN_MS = 10_000
const MAX_MS = 24 * 3600_000
const MIN_TOKENS = 1000
const MAX_TOKENS = 10_000_000
/** The newest part of the conversation the check reads. */
const CHECK_DIGEST = 8000
const REASON_MAX = 200

export const GOAL_USAGE = 'Usage: /goal <what to reach> [--steps 20] [--time 30m] [--tokens 200k]  |  /goal pause|resume|clear'

// ── Parsing ──────────────────────────────────────────────────────────────────

export type GoalCommand =
  | { action: 'show' }
  | { action: 'pause' | 'resume' | 'clear' }
  | { action: 'set'; text: string; budget: GoalBudget }
  | { action: 'error'; text: string }

/** "30m", "90s", "2h", "45" (minutes) as milliseconds; null when it is none. */
export function parseDuration(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr)?$/i.exec(s.trim())
  if (!m) return null
  const n = Number(m[1])
  const unit = (m[2] ?? 'm').toLowerCase()
  const ms = n * (unit.startsWith('s') ? 1000 : unit.startsWith('h') ? 3600_000 : 60_000)
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null
}

/** "200k", "1.5m", "50000" as a token count; null when it is none. */
export function parseTokens(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(k|m)?$/i.exec(s.trim())
  if (!m) return null
  const n = Number(m[1]) * (m[2]?.toLowerCase() === 'k' ? 1000 : m[2]?.toLowerCase() === 'm' ? 1_000_000 : 1)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

/**
 * A budget as a client sent it: whole steps from 1 to 200, time from 10 s to 24 h, tokens from 1k
 * to 10M. Throws a sentence when a value is out of range or not a number.
 */
export function cleanBudget(raw: unknown): GoalBudget {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN)
  const out: GoalBudget = { steps: DEFAULT_GOAL_STEPS }
  if (b.steps !== undefined && b.steps !== null) {
    const n = num(b.steps)
    if (!Number.isInteger(n) || n < 1 || n > MAX_GOAL_STEPS) throw new Error(`Steps take a whole number from 1 to ${MAX_GOAL_STEPS}.`)
    out.steps = n
  }
  if (b.ms !== undefined && b.ms !== null) {
    const n = num(b.ms)
    if (!(n >= MIN_MS && n <= MAX_MS)) throw new Error('Time takes 10 seconds to 24 hours.')
    out.ms = Math.round(n)
  }
  if (b.tokens !== undefined && b.tokens !== null) {
    const n = num(b.tokens)
    if (!(n >= MIN_TOKENS && n <= MAX_TOKENS)) throw new Error('Tokens take 1k to 10M.')
    out.tokens = Math.round(n)
  }
  return out
}

/** The goal text as it is kept: one line of plain text, control characters out, capped. */
export function cleanGoalText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return stripControl(raw).replace(/\s+/g, ' ').trim().slice(0, MAX_GOAL_TEXT)
}

/** /goal with what came after it. */
export function parseGoalCommand(rest: string): GoalCommand {
  const words = rest.trim()
  if (!words) return { action: 'show' }
  const lower = words.toLowerCase()
  if (lower === 'pause' || lower === 'resume' || lower === 'clear') return { action: lower }
  if (lower === 'stop') return { action: 'pause' }
  const raw: Record<string, number> = {}
  const flag = /(?:^|\s)--(steps|turns|time|tokens)(?:=|\s+)(\S+)/gi
  let bad: string | null = null
  const text = words.replace(flag, (_m, name: string, value: string) => {
    const key = name.toLowerCase()
    if (key === 'steps' || key === 'turns') {
      const n = Number(value)
      if (!Number.isInteger(n)) bad = `Steps take a whole number from 1 to ${MAX_GOAL_STEPS}.`
      else raw.steps = n
    } else if (key === 'time') {
      const ms = parseDuration(value)
      if (ms === null) bad = 'Time takes a duration like 30m, 90s or 2h.'
      else raw.ms = ms
    } else {
      const n = parseTokens(value)
      if (n === null) bad = 'Tokens take a number like 50000, 200k or 1m.'
      else raw.tokens = n
    }
    return ' '
  })
  if (bad) return { action: 'error', text: bad }
  const goal = cleanGoalText(text)
  if (!goal) return { action: 'error', text: GOAL_USAGE }
  try {
    return { action: 'set', text: goal, budget: cleanBudget(raw) }
  } catch (e) {
    return { action: 'error', text: (e as Error).message }
  }
}

// ── Words ────────────────────────────────────────────────────────────────────

/** "45s", "12m", "1h 05m". */
export function shortDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** "950", "12k", "1.2M". */
export function shortTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

/** "step 3 of 20 · 4m of 30m · 12k of 200k tokens": while a step runs, the step it is on. */
export function budgetText(g: Pick<StoredGoal, 'budget' | 'used'> & Partial<Pick<GoalView, 'status' | 'phase'>>): string {
  const running = g.status === 'active' && (g.phase === 'working' || g.phase === 'waiting')
  const parts = [`step ${Math.min(g.used.steps + (running ? 1 : 0), g.budget.steps)} of ${g.budget.steps}`]
  if (g.budget.ms) parts.push(`${shortDuration(g.used.ms)} of ${shortDuration(g.budget.ms)}`)
  if (g.budget.tokens) parts.push(`${shortTokens(g.used.tokens)} of ${shortTokens(g.budget.tokens)} tokens`)
  return parts.join(' · ')
}

/** "20 steps · 30m · 200k tokens": what a budget allows. */
export function budgetLimits(b: GoalBudget): string {
  return [`${b.steps} ${b.steps === 1 ? 'step' : 'steps'}`, ...(b.ms ? [shortDuration(b.ms)] : []), ...(b.tokens ? [`${shortTokens(b.tokens)} tokens`] : [])].join(' · ')
}

/** What /goal says once a goal is set, line by line. */
export function goalSetLines(text: string, budget: GoalBudget): string[] {
  return [`Goal set: ${text}`, `Budget: ${budgetLimits(budget)}. After each step a short check asks whether it is reached; /goal pause stops it.`]
}

/** One word for where the goal stands. */
export function goalStateWord(g: Pick<GoalView, 'status' | 'phase'>): string {
  if (g.status === 'met') return 'met'
  if (g.status === 'exhausted') return 'budget used up'
  if (g.status === 'paused') return 'paused'
  if (g.phase === 'waiting') return 'waiting for you'
  if (g.phase === 'checking') return 'checking'
  return 'working'
}

/** What /goal says about a goal, a few lines. */
export function goalLines(g: GoalView | null): string[] {
  if (!g) return ['No goal in this chat. /goal <what to reach> sets one.']
  const lines = [`Goal: ${g.text}`, `${goalStateWord(g)} · ${budgetText(g)}`]
  if (g.note) lines.push(g.note)
  else if (g.check && g.status === 'active') lines.push(`Last check: ${g.check}`)
  if (g.status === 'active') lines.push('/goal pause stops after this step.')
  else if (g.status === 'paused') lines.push('/goal resume goes on, /goal clear drops it.')
  return lines
}

// ── Prompts ──────────────────────────────────────────────────────────────────

const JUDGE_PROMPT = [
  'You check whether a goal is reached. You only judge; you do not do any of the work.',
  'Read the goal and the conversation, then answer with exactly one line:',
  'MET: <why it is reached>',
  'NOT MET: <what is still missing, in a few words>',
  'BLOCKED: <the question or decision only the user can answer>',
  'Say MET only when the conversation shows the goal is reached (checked, not just claimed as planned).',
  'Say BLOCKED only when the assistant cannot go on without the user.',
].join('\n')

/** What the model gets as the first step of a goal. */
export function goalStartPrompt(goal: string): string {
  return [
    `Work toward this goal over as many steps as it takes: ${goal}`,
    '',
    'Start with the first concrete step. After each step LocalCode checks whether the goal is reached and asks you to go on when it is not.',
  ].join('\n')
}

/** What the model gets when a check found the goal not reached yet. */
export function goalContinuePrompt(goal: string, missing?: string): string {
  return [
    `Keep working toward the goal. The check after your last step found it is not reached yet${missing ? `: ${missing}` : '.'}`,
    '',
    `Goal: ${goal}`,
    '',
    'Take the next concrete step. Only ask the user when you truly cannot go on without them.',
  ].join('\n')
}

/** One line of the model's words, safe to show and to put in a chat message. */
function reasonLine(s: string): string {
  const t = stripControl(s).replace(/\s+/g, ' ').trim()
  return t.length > REASON_MAX ? t.slice(0, REASON_MAX - 1).trimEnd() + '…' : t
}

/** The verdict in a model's answer; an unclear answer counts as not met. */
export function parseVerdict(answer: string): GoalVerdict {
  const text = parseThinking(answer).response
  const m = /(?:^|\n)[\s*_#>`-]*(NOT[\s_-]+MET|MET|BLOCKED)\b\**\s*[:.\-]?\s*([^\n]*)/i.exec(text)
  if (!m) return { verdict: 'not_met', reason: 'The check gave no clear answer.' }
  const word = m[1].toUpperCase().replace(/[\s_-]+/g, ' ')
  const reason = reasonLine(m[2].replace(/\*+$/, ''))
  return { verdict: word === 'MET' ? 'met' : word === 'BLOCKED' ? 'blocked' : 'not_met', reason }
}

/** The real judge: the chat's model, thinking off, on the newest part of the conversation. */
export const modelGoalJudge: GoalJudge = {
  async check(goal, history, mode, signal) {
    const digest = conversationDigest(history)
    const recent = digest.length > CHECK_DIGEST ? '…' + digest.slice(-CHECK_DIGEST) : digest
    const llm = { ...LLMRouter.forMode(ConfigManager.getInstance().get().llm, mode), thinking: 'off' as const }
    let text = ''
    const result = await LLMRouter.stream(
      [
        { role: 'system', content: JUDGE_PROMPT },
        { role: 'user', content: `Goal: ${goal}\n\nConversation (newest last):\n${recent || '(nothing yet)'}\n\nIs the goal reached?` },
      ],
      llm,
      (t) => { text += t },
      signal,
    )
    return parseVerdict(result.response || text)
  },
}

// ── Running a goal ───────────────────────────────────────────────────────────

/** What a goal needs from its chat. */
export interface GoalHost {
  /** A turn runs, or a message of yours is about to start one. */
  busy(): boolean
  /** A permission prompt of the running turn waits for its answer. */
  waiting(): boolean
  /** The conversation the model has, for the check. */
  history(): Message[]
  mode(): ChatMode
  /** Starts a turn for the goal: `prompt` goes to the model, `display` is what the chat shows. */
  start(prompt: string, display: string): void
  /** The goal changed (null: it was cleared). */
  changed(view: GoalView | null): void
  /** Save the chat (the goal is part of it). */
  save(): void
}

export interface TurnOutcome { stopReason: StopReason; tokens?: number }

/** What the chat shows for a goal's turns. */
export const goalDisplay = {
  start: (goal: string) => `Goal: ${goal}`,
  resume: (goal: string) => `Goal resumed: ${goal}`,
  next: (missing: string) => `Goal not met yet${missing ? `: ${missing}` : '. Going on.'}`,
}

/** A saved goal as it comes back: one that was active is paused, never running on its own. */
export function restoredGoal(raw: unknown): StoredGoal | null {
  const g = raw as Partial<StoredGoal> | null
  if (!g || typeof g !== 'object') return null
  const text = cleanGoalText(g.text)
  if (!text) return null
  let budget: GoalBudget
  try { budget = cleanBudget(g.budget) } catch { budget = { steps: DEFAULT_GOAL_STEPS } }
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
  const used = { steps: n(g.used?.steps), ms: n(g.used?.ms), tokens: n(g.used?.tokens) }
  const status: GoalStatus = g.status === 'met' || g.status === 'exhausted' || g.status === 'paused' ? g.status : 'paused'
  const wasActive = g.status === 'active'
  return {
    text, status, budget, used,
    ...(wasActive ? { note: 'Paused when LocalCode restarted. Resume to go on.' } : typeof g.note === 'string' && g.note ? { note: reasonLine(g.note) } : {}),
    ...(typeof g.check === 'string' && g.check ? { check: reasonLine(g.check) } : {}),
    createdAt: n(g.createdAt) || Date.now(),
    updatedAt: n(g.updatedAt) || Date.now(),
  }
}

/** The budget part that ran out, as a sentence; null while some is left. */
export function budgetSpent(g: Pick<StoredGoal, 'budget' | 'used'>): string | null {
  if (g.used.steps >= g.budget.steps) return `Stopped: all ${g.budget.steps} steps are used.`
  if (g.budget.ms && g.used.ms >= g.budget.ms) return `Stopped: the ${shortDuration(g.budget.ms)} are used.`
  if (g.budget.tokens && g.used.tokens >= g.budget.tokens) return `Stopped: the ${shortTokens(g.budget.tokens)} tokens are used.`
  return null
}

/**
 * Keeps a chat's goal and drives it: the host reports each turn's end, the runner checks the goal
 * and starts the next turn, and says whenever anything changed. Working time counts only while a
 * turn or the check runs, not while a permission waits for you or the goal is paused.
 */
export class GoalRunner {
  private g: StoredGoal | null
  private phaseNow: GoalPhase = 'idle'
  private checking: AbortController | null = null
  /** Counts goal changes, so a check that comes back late is dropped. */
  private gen = 0
  /** When working time last started counting; null while it does not. */
  private clockAt: number | null = null
  private sig = ''
  private disposed = false

  constructor(private readonly host: GoalHost, private readonly judge: GoalJudge = modelGoalJudge, stored?: unknown, private readonly deferMs = 0) {
    this.g = stored === undefined ? null : restoredGoal(stored)
    this.sig = this.signature()
  }

  /** The goal as saved; null when there is none. */
  get stored(): StoredGoal | null {
    if (!this.g) return null
    this.tick()
    return { ...this.g, budget: { ...this.g.budget }, used: { ...this.g.used } }
  }

  view(): GoalView | null {
    const g = this.stored
    return g ? { ...g, phase: this.phase() } : null
  }

  /** A new goal: it starts now when nothing runs, else after the running turn. */
  set(text: string, budget?: unknown): GoalView {
    const clean = cleanGoalText(text)
    if (!clean) throw new Error('A goal needs some words.')
    const b = cleanBudget(budget)
    this.abortCheck()
    const now = Date.now()
    this.g = { text: clean, status: 'active', budget: b, used: { steps: 0, ms: 0, tokens: 0 }, createdAt: now, updatedAt: now }
    this.gen++
    if (!this.host.busy()) this.host.start(goalStartPrompt(clean), goalDisplay.start(clean))
    this.changed()
    return this.view()!
  }

  /** Changes the words or the budget of the goal; what it used so far stays. */
  edit(text?: string, budget?: unknown): GoalView {
    const g = this.need()
    if (text !== undefined) {
      const clean = cleanGoalText(text)
      if (!clean) throw new Error('A goal needs some words.')
      g.text = clean
    }
    if (budget !== undefined) g.budget = cleanBudget(budget)
    // More budget lets a goal that ran out go on (resume), and a used-up one says so again.
    if (g.status === 'exhausted' && !budgetSpent(g)) {
      g.status = 'paused'
      g.note = 'The budget has room again. Resume to go on.'
    }
    g.updatedAt = Date.now()
    this.changed()
    return this.view()!
  }

  /** Stops after the running step (that step keeps running). */
  pause(note = 'Paused. Resume to go on.'): GoalView {
    const g = this.need()
    if (g.status !== 'active') return this.view()!
    this.tick()
    this.abortCheck()
    g.status = 'paused'
    g.note = note
    g.updatedAt = Date.now()
    this.gen++
    this.changed()
    return this.view()!
  }

  /** Goes on: the next step starts now when nothing runs. Throws when the budget is used up. */
  resume(): GoalView {
    const g = this.need()
    if (g.status === 'active') return this.view()!
    const spent = budgetSpent(g)
    if (spent) throw new Error('The budget is used up. Give the goal more steps, time or tokens first.')
    g.status = 'active'
    delete g.note
    g.updatedAt = Date.now()
    this.gen++
    if (!this.host.busy()) this.host.start(goalContinuePrompt(g.text, g.check), goalDisplay.resume(g.text))
    this.changed()
    return this.view()!
  }

  /** Takes a saved goal (a session picked up again): one that was active comes back paused. */
  load(stored: unknown): void {
    this.abortCheck()
    this.g = restoredGoal(stored)
    this.gen++
    this.changed()
  }

  clear(): void {
    if (!this.g) return
    this.abortCheck()
    this.g = null
    this.gen++
    this.changed()
  }

  /** The user stopped the running turn: the goal waits for them. */
  stopped(): void {
    if (this.g?.status === 'active') this.pause('Paused: you stopped the task.')
  }

  /** A turn of the chat ended, the goal's or any other. */
  turnEnded(r: TurnOutcome): void {
    const g = this.g
    if (!g || g.status !== 'active' || this.disposed) return
    this.tick()
    g.used.steps++
    if (r.tokens && r.tokens > 0) g.used.tokens += Math.round(r.tokens)
    g.updatedAt = Date.now()
    if (r.stopReason === 'cancelled') return this.stopped()
    if (r.stopReason === 'error') return void this.pause('Paused: the last step failed. Resume to try again.')
    this.changed()
    const gen = this.gen
    const go = () => { if (gen === this.gen) void this.afterTurn() }
    if (this.deferMs > 0) setTimeout(go, this.deferMs).unref?.()
    else queueMicrotask(go)
  }

  /** Something the phase hangs on changed (a turn started, a permission came or was answered). */
  refresh(): void {
    this.changed()
  }

  dispose(): void {
    this.disposed = true
    this.abortCheck()
    this.gen++
  }

  // ── inside ──

  private need(): StoredGoal {
    if (!this.g) throw new Error('There is no goal in this chat.')
    return this.g
  }

  private phase(): GoalPhase {
    if (!this.g || this.g.status !== 'active') return this.host.busy() ? 'working' : 'idle'
    if (this.checking) return 'checking'
    if (this.host.waiting()) return 'waiting'
    return this.host.busy() ? 'working' : 'idle'
  }

  /** Working time counts while an active goal works or checks. */
  private tick(): void {
    const g = this.g
    const now = Date.now()
    if (this.clockAt !== null && g) g.used.ms += now - this.clockAt
    const counting = !!g && g.status === 'active' && !this.disposed && (this.checking !== null || (this.host.busy() && !this.host.waiting()))
    this.clockAt = counting ? now : null
  }

  private signature(): string {
    const v = this.g ? { ...this.g, used: { ...this.g.used, ms: 0 }, updatedAt: 0, phase: this.phase() } : null
    return JSON.stringify(v)
  }

  private changed(): void {
    if (this.disposed) return
    this.tick()
    const sig = this.signature()
    if (sig === this.sig) return
    this.sig = sig
    this.host.save()
    this.host.changed(this.view())
  }

  private abortCheck(): void {
    this.checking?.abort()
    this.checking = null
  }

  private async afterTurn(): Promise<void> {
    const g = this.g
    // A message of yours runs first; its end comes back here.
    if (!g || g.status !== 'active' || this.host.busy() || this.checking || this.disposed) return
    const gen = this.gen
    const ctl = new AbortController()
    this.tick()
    this.checking = ctl
    this.changed()
    let verdict: GoalVerdict
    try {
      verdict = await this.judge.check(g.text, [...this.host.history()], this.host.mode(), ctl.signal)
    } catch (err) {
      if (gen !== this.gen || ctl.signal.aborted) return
      this.tick()
      this.checking = null
      return void this.pause(`Paused: could not check the goal (${reasonLine((err as Error)?.message ?? String(err))}).`)
    }
    if (gen !== this.gen || this.g !== g || ctl.signal.aborted) return
    this.tick()
    this.checking = null
    g.check = verdict.reason || undefined
    if (!g.check) delete g.check
    g.updatedAt = Date.now()
    if (verdict.verdict === 'met') {
      g.status = 'met'
      g.note = verdict.reason ? `Goal met: ${verdict.reason}` : 'Goal met.'
      return this.changed()
    }
    if (verdict.verdict === 'blocked') {
      return void this.pause(`Needs you: ${verdict.reason || 'the agent cannot go on alone.'}`)
    }
    const spent = budgetSpent(g)
    if (spent) {
      g.status = 'exhausted'
      g.note = spent
      return this.changed()
    }
    // A message of yours came in while it checked: it runs first, and the goal goes on after it.
    if (this.host.busy()) return this.changed()
    // The check's words are the model's: an "@path" in them must not attach a file to the next step.
    const missing = verdict.reason.replace(/@/g, '')
    this.host.start(goalContinuePrompt(g.text, missing), goalDisplay.next(missing))
    this.changed()
  }
}
