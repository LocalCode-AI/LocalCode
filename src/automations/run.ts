// One run of an automation: what its chat is called and asked, which permission requests it may
// answer itself (the --allow words of script mode, and nothing more), and a run from the command
// line (`localcode automations run <name>`) for people who drive it from their own scheduler.

import { ChatSession, type RuntimeLike } from '../core/ChatSession'
import type { ChatEvent, StopReason } from '../core/events'
import type { ToolPolicy } from '../agent/AgentRuntime'
import { acpToolTitle } from '../acp/toolKinds'
import { allowHint, isAllowed, type PermissionRequest } from '../script/run'
import { REVIEW_PROMPT } from '../shared/prompts'
import { scheduleText, stamp } from './schedule'
import { startRunRecord, updateRunRecord, type Automation, type RunResult, type RunTrigger } from './store'

/** The chat of a run: "Automation: Nightly review, 2026-12-02 09:00". */
export function runTitle(name: string, at: number): string {
  return `Automation: ${name}, ${stamp(at)}`
}

/** What the chat is asked: the prompt, or for /review the review prompt with "/review" shown. */
export function promptFor(a: Pick<Automation, 'prompt'>): { text: string; display?: string } {
  return a.prompt.trim() === '/review' ? { text: REVIEW_PROMPT, display: '/review' } : { text: a.prompt }
}

/** A permission request a run may answer itself: only the user's own kind (never another agent's), and only what `allow` names. */
export function allowsWithoutAsking(allow: readonly string[], e: Extract<ChatEvent, { kind: 'permission' }>): boolean {
  if (e.from !== undefined || !allow.length) return false
  const req: PermissionRequest = { tool: e.tool, args: e.args, dangerous: e.dangerous, ...(e.once ? { once: true } : {}) }
  return isAllowed([...allow], req)
}

/** The first note of a run's chat: what runs, and what it may do without asking. */
export function startNote(a: Pick<Automation, 'name' | 'schedule' | 'allow'>, missed?: number): string {
  const allowed = a.allow.length ? `Runs without asking: ${a.allow.join(', ')}. Everything else waits for you.` : 'Everything that would ask waits for you.'
  const late = missed !== undefined ? ` It was due at ${stamp(missed)}, while LocalCode was not running, and ran once now.` : ''
  return `Automation ${a.name} (${scheduleText(a.schedule)}).${late} ${allowed}`
}

/** How a run ended, from its turn's stop reason. */
export function resultOf(stop: StopReason): RunResult {
  return stop === 'error' ? 'failed' : stop === 'cancelled' ? 'cancelled' : 'done'
}

/** The first line of an error, for a run's note. */
export const firstLine = (s: string) => (s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? s).slice(0, 300)

export interface CliRunIo { out(s: string): void; err(s: string): void }
export interface CliRunDeps {
  /** Tests pass scripted runtimes. */
  createRuntime?: (toolPolicy: ToolPolicy) => RuntimeLike
  signal?: AbortSignal
  now?: () => number
}

/**
 * Runs an automation in this process, as its schedule would, and keeps the chat. Nobody is there
 * to answer, so what its `allow` does not cover is denied, and the run says so. Returns the exit
 * code: 0 done, 1 failed, denied or cancelled.
 */
export async function runFromCli(a: Automation, io: CliRunIo, deps: CliRunDeps = {}): Promise<number> {
  const now = deps.now ?? Date.now
  const at = now()
  const session = new ChatSession({ cwd: a.cwd, mode: a.mode, ...(deps.createRuntime ? { createRuntime: deps.createRuntime } : {}) })
  session.title = runTitle(a.name, at)
  const record = startRunRecord(a.id, { at, chatId: session.id, result: 'running', by: 'cli' as RunTrigger, pid: process.pid })
  let denied: string | undefined
  let error: string | undefined
  let text = ''
  session.on('event', (e: ChatEvent) => {
    if (e.kind === 'text') text += e.delta
    else if (e.kind === 'error') error ??= firstLine(e.message)
    else if (e.kind === 'permission') {
      const allow = allowsWithoutAsking(a.allow, e)
      if (!allow && !denied) {
        const req: PermissionRequest = { tool: e.tool, args: e.args, dangerous: e.dangerous, ...(e.once ? { once: true } : {}) }
        denied = `Not allowed without asking: ${acpToolTitle(e.tool, e.args, a.cwd)}. Add ${allowHint(req).replace(/^--allow /, '')} to what it may run, or run it from the app.`
        io.err(`localcode: ${denied}\n`)
      }
      session.answerPermission(e.id, allow ? 'allow' : 'deny')
    }
  })
  session.notice(startNote(a))
  const onAbort = () => session.cancel()
  deps.signal?.addEventListener('abort', onAbort, { once: true })
  let stop: StopReason
  try {
    const p = promptFor(a)
    stop = await session.prompt(p.text, { ...(p.display ? { display: p.display } : {}) })
  } finally {
    deps.signal?.removeEventListener('abort', onAbort)
  }
  if (denied) session.notice(`${denied} Nobody was there to ask, so it was denied.`)
  session.flush()
  const result = resultOf(stop)
  const note = result === 'failed' ? error ?? 'The run failed.' : denied
  if (record) updateRunRecord(a.id, record.id, { result, ...(note ? { note } : {}) })
  if (text.trim()) io.out(text.trim() + '\n')
  io.err(`localcode: ${a.name}: ${result}. The chat is "${session.title}".\n`)
  return result === 'done' && !denied ? 0 : 1
}
