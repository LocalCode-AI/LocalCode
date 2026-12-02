// /fork (also /branch) in the TUI: the conversation up to now, or up to your
// message N and its answer, goes on as a fork, and the original stays as a
// saved session (/session load <name> brings it back).
//
//   /fork             the whole conversation
//   /fork 3           up to your third message and its answer (the numbers /rewind shows)
//   /fork worktree    the fork also gets a branch of its own, when the session works on one
//
// The files stay as they are: a fork copies the conversation, not the folder.

import type { AgentMessage, Message } from '../shared/types'
import { forkCommand, forkTitle } from '../core/fork'
import { WorktreeError, findWorktree, forkWorktree } from '../agent/worktree'

/** A message you typed (not another agent's, not a note like "> [steer]"). */
const isOwn = (m: AgentMessage) => m.type === 'text' && m.content.startsWith('> ') && !m.content.startsWith('> [')

/** A session name from a title: letters, digits and dashes, unique among `taken`. */
export function sessionName(title: string, taken: string[]): string {
  const base = title.normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[^\w.-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 40) || 'chat'
  const used = new Set(taken.map((t) => t.toLowerCase()))
  if (!used.has(base.toLowerCase())) return base
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`.toLowerCase())) return `${base}-${n}`
}

export interface ForkPlan {
  /** What the fork keeps of the transcript. */
  messages: AgentMessage[]
  /** What the model remembers in the fork; null: rebuild it from `messages`. */
  conv: Message[] | null
  /** Rewind marks of messages the fork no longer has. */
  dropped: string[]
}

/** What `/fork [n]` keeps; an error says why it cannot. */
export function planFork(
  messages: AgentMessage[], conv: Message[], message: number | undefined, running: boolean,
  marks: Map<string, { conv: Message[] }>,
): ForkPlan | { error: string } {
  const own: number[] = []
  messages.forEach((m, i) => { if (isOwn(m)) own.push(i) })
  if (own.length === 0) return { error: 'There is nothing to fork yet.' }
  if (message !== undefined && message > own.length) {
    return { error: `There is no message ${message} of yours. This conversation has ${own.length === 1 ? 'one' : own.length}.` }
  }
  // While the agent works, its turn (from your last message on) stays here: only what is finished is copied.
  const finished = running ? own[own.length - 1] : messages.length
  if (running && message === own.length) {
    return { error: 'The agent is still working on that message. Fork from an earlier one, or once it is done.' }
  }
  const cut = Math.min(finished, message !== undefined && message < own.length ? own[message] : messages.length)
  if (!own.some((i) => i < cut)) return { error: 'Nothing is finished to fork yet. Wait until the first answer is done.' }
  if (cut === messages.length) return { messages: [...messages], conv: [...conv], dropped: [] }
  const next = messages[cut]
  const mark = next.turn ? marks.get(next.turn) : undefined
  return {
    messages: messages.slice(0, cut),
    conv: mark ? [...mark.conv] : null,
    dropped: messages.slice(cut).map((m) => m.turn).filter((t): t is string => !!t),
  }
}

export interface ForkCommandContext {
  cwd: string
  title: string
  running: boolean
  messages: AgentMessage[]
  conv: Message[]
  marks: Map<string, { conv: Message[] }>
  /** Saved sessions, and saving one. */
  sessions: { list(): string[]; save(name: string, messages: AgentMessage[]): void }
  /** The fork replaces the conversation on screen and in the model's memory (null: rebuild it). */
  apply(plan: ForkPlan, title: string): void
  /** The session works in `cwd` from now on (the fork's own worktree). */
  moveTo(cwd: string): void
  say(title: string, lines: string[]): void
  error(text: string): void
}

export async function tuiForkCommand(input: string, ctx: ForkCommandContext): Promise<void> {
  const parsed = forkCommand(input)
  if (!parsed) return
  if ('error' in parsed) return ctx.error(parsed.error)
  const plan = planFork(ctx.messages, ctx.conv, parsed.message, ctx.running, ctx.marks)
  if ('error' in plan) return ctx.error(plan.error)
  const info = parsed.worktree ? findWorktree(ctx.cwd) : null
  if (parsed.worktree && !info) return ctx.error('This session does not work on a separate branch, so its fork cannot get one. /worktree makes one.')
  if (parsed.worktree && ctx.running) return ctx.error('The agent is still working. Stop it with ctrl+c first, or fork without a worktree.')

  const title = forkTitle(ctx.title || 'Chat')
  // While the agent works, its turn stays where it runs: the finished part is saved as the fork.
  if (ctx.running) {
    const forkName = sessionName(title, ctx.sessions.list())
    ctx.sessions.save(forkName, plan.messages)
    const n = plan.messages.filter(isOwn).length
    return ctx.say('fork', [
      `Saved what is finished as session ${forkName}: ${n === 1 ? 'one message' : `${n} messages`} of yours, with their answers.`,
      `The agent goes on here. /session load ${forkName} opens the fork once it is done.`,
    ])
  }
  let moved: Awaited<ReturnType<typeof forkWorktree>> | null = null
  if (info) {
    try {
      moved = await forkWorktree(info, ctx.cwd, title)
    } catch (e) {
      return ctx.error(e instanceof WorktreeError ? e.message : `Could not make a branch for the fork: ${(e as Error)?.message ?? String(e)}`)
    }
  }
  // The original, as it is now, stays as a saved session.
  const name = sessionName(ctx.title || 'chat', ctx.sessions.list())
  ctx.sessions.save(name, ctx.messages)
  ctx.apply(plan, title)
  const lines = [
    `You are in the fork now: ${plan.messages.filter(isOwn).length === 1 ? 'one message' : `${plan.messages.filter(isOwn).length} messages`} of yours, with their answers.`,
    `The original is saved as session ${name}. /session load ${name} brings it back.`,
  ]
  if (moved && info) {
    ctx.moveTo(moved.cwd)
    lines.push(`Working on branch ${moved.info.branch}, a copy of ${info.branch} with its changes. ${info.branch} and its folder stay as they are.`)
  } else {
    lines.push('The files stay as they are: a fork copies the conversation, not the folder.')
  }
  ctx.say('fork', lines)
}
