// A chat's goal over ACP (core/goal.ts): the desktop app shows it as a quiet
// line above the composer, with Pause, Resume, Edit and Clear.
//
//   _localcode/goal/get    { sessionId }                     -> { goal: GoalView | null }
//   _localcode/goal/set    { sessionId, text, budget? }      -> { goal }   a new goal; starts when nothing runs
//   _localcode/goal/edit   { sessionId, text?, budget? }     -> { goal }   same goal, new words or budget
//   _localcode/goal/pause  { sessionId }                     -> { goal }   stops after the running step
//   _localcode/goal/resume { sessionId }                     -> { goal }
//   _localcode/goal/clear  { sessionId }                     -> { goal: null }
//   _localcode/goal        (notification) { sessionId, goal: GoalView | null }, whenever it changes
//
// budget: { steps?: 1..200, ms?: 10 s..24 h, tokens?: 1k..10M }; steps default to 20.
// The goal's own turns start without a session/prompt: each comes with
// `_localcode/turn` start and end, and its message as a user_message_chunk with
// `_meta.localcode.goal`. Chats with other agents have no goals.

import type { ChatSession } from '../core/ChatSession'
import { budgetSpent, GOAL_USAGE, goalLines, goalSetLines, parseGoalCommand, type GoalView } from '../core/goal'
import { RPC, type RpcPeer } from './rpc'

export interface GoalHost {
  /** The live LocalCode chat `id`, or null. */
  session(id: string): ChatSession | null
  /** `id` is a chat with another agent. */
  isAgentChat(id: unknown): boolean
}

const NOT_FOUND = -32002
const bad = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

/** The `_localcode/goal` notification of a chat. */
export function goalNotice(sessionId: string, goal: GoalView | null) {
  return { sessionId, goal }
}

/** Runs `fn`; a sentence it throws reaches the client as bad params. */
function asParams<T>(fn: () => T): T {
  try { return fn() } catch (e) { throw bad((e as Error)?.message ?? String(e)) }
}

export function registerGoal(peer: RpcPeer, host: GoalHost): void {
  const need = (p: any): ChatSession => {
    if (host.isAgentChat(p?.sessionId)) throw bad('Goals are not available in chats with other agents.')
    const session = typeof p?.sessionId === 'string' ? host.session(p.sessionId) : null
    if (!session) throw { code: NOT_FOUND, message: `Session not found: ${String(p?.sessionId)}` }
    return session
  }
  const reply = (session: ChatSession) => ({ goal: session.goal.view() })

  peer.onRequest('_localcode/goal/get', (p: any) => reply(need(p)))

  peer.onRequest('_localcode/goal/set', (p: any) => {
    const session = need(p)
    if (typeof p?.text !== 'string' || !p.text.trim()) throw bad('text is required')
    asParams(() => session.goal.set(p.text, p.budget))
    return reply(session)
  })

  peer.onRequest('_localcode/goal/edit', (p: any) => {
    const session = need(p)
    if (p?.text !== undefined && typeof p.text !== 'string') throw bad('text must be text')
    asParams(() => session.goal.edit(p?.text, p?.budget))
    return reply(session)
  })

  peer.onRequest('_localcode/goal/pause', (p: any) => {
    const session = need(p)
    asParams(() => session.goal.pause())
    return reply(session)
  })

  peer.onRequest('_localcode/goal/resume', (p: any) => {
    const session = need(p)
    asParams(() => session.goal.resume())
    return reply(session)
  })

  peer.onRequest('_localcode/goal/clear', (p: any) => {
    const session = need(p)
    session.goal.clear()
    return reply(session)
  })
}

/**
 * /goal typed in a client: what to say, said before the goal's first turn starts (so the
 * chat keeps the command and its answer in order).
 */
export function goalCommand(session: ChatSession, input: string, say: (text: string) => void): void {
  const cmd = parseGoalCommand(input.trim().replace(/^\/goal\b/, ''))
  const g = session.goal
  // Clients draw the answer as Markdown: each line a paragraph of its own.
  const lines = (l: string[]) => l.join('\n\n')
  try {
    switch (cmd.action) {
      case 'show': return say(lines(goalLines(g.view())))
      case 'error': return say(cmd.text)
      case 'pause': return say(lines(goalLines(g.view() ? g.pause() : null)))
      case 'clear':
        if (!g.view()) return say(lines(goalLines(null)))
        g.clear()
        return say('Goal cleared.')
      case 'resume': {
        if (!g.view()) return say(lines(goalLines(null)))
        // Checked first, so the answer stands before the next step starts.
        const v = g.view()!
        if (v.status === 'active') return say(lines(goalLines(v)))
        if (budgetSpent(v)) return say('The budget is used up. Set the goal again with more steps, time or tokens.')
        say(`Going on: ${v.text}`)
        g.resume()
        return
      }
      case 'set':
        say(lines(goalSetLines(cmd.text, cmd.budget)))
        g.set(cmd.text, cmd.budget)
        return
    }
  } catch (e) {
    say((e as Error)?.message ?? GOAL_USAGE)
  }
}
