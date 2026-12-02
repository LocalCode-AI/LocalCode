// Messages while the agent works: `session/prompt` during a running turn waits
// in the chat's queue (its answer comes when its own turn ends), and
// `_localcode/steer` sends a message into the running turn, which the model
// gets before its next step. `_localcode/queue` tells the client what waits,
// whenever that changes. A stop (session/cancel) pauses the queue instead of
// emptying it: those messages run again only after `_localcode/queue/resume`.
// A queued message's turn starts on its own once the one before it ends, so it
// comes with `_localcode/turn` start and end, and its message as a
// user_message_chunk (`_meta.localcode.queued`) when it starts.
//
// Chats with Claude Code, Codex and the other agents have none of this: their
// prompts go to the agent's own process one after the other.

import type { ChatSession } from '../core/ChatSession'
import type { QueueState } from '../core/events'
import { RPC, type RpcPeer } from './rpc'

/** What the server tells this module about its chats. */
export interface QueueHost {
  /** The live LocalCode chat `id`, or null. */
  session(id: string): ChatSession | null
  /** `id` is a chat with another agent. */
  isAgentChat(id: unknown): boolean
}

const NOT_FOUND = -32002
const bad = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

/** The `_localcode/queue` notification of a chat. */
export function queueNotice(sessionId: string, state: QueueState) {
  return { sessionId, paused: state.paused, items: state.items }
}

export function registerQueue(peer: RpcPeer, host: QueueHost): void {
  const need = (p: any): ChatSession => {
    if (host.isAgentChat(p?.sessionId)) throw bad('Steering and the queue are not available in chats with other agents.')
    const session = typeof p?.sessionId === 'string' ? host.session(p.sessionId) : null
    if (!session) throw { code: NOT_FOUND, message: `Session not found: ${String(p?.sessionId)}` }
    return session
  }
  const text = (p: any): string => {
    if (typeof p?.text !== 'string' || !p.text.trim()) throw bad('text is required')
    return p.text
  }
  const id = (p: any): string => {
    if (typeof p?.id !== 'string' || !p.id) throw bad('id is required')
    return p.id
  }

  // Into the running turn. accepted false: nothing runs (any more), so send it as a prompt.
  peer.onRequest('_localcode/steer', (p: any) => {
    const session = need(p)
    const sent = session.steer(text(p))
    return sent ? { accepted: true, id: sent.id } : { accepted: false }
  })

  peer.onRequest('_localcode/queue/get', (p: any) => {
    const session = need(p)
    return queueNotice(session.id, session.queueState)
  })

  peer.onRequest('_localcode/queue/remove', (p: any) => {
    const session = need(p)
    if (!session.unqueue(id(p))) throw bad('That message is not waiting any more.')
    return queueNotice(session.id, session.queueState)
  })

  peer.onRequest('_localcode/queue/edit', (p: any) => {
    const session = need(p)
    const t = text(p)
    if (!session.editQueued(id(p), t)) throw bad('That message is not waiting any more.')
    return queueNotice(session.id, session.queueState)
  })

  peer.onRequest('_localcode/queue/resume', (p: any) => {
    const session = need(p)
    session.resume()
    return queueNotice(session.id, session.queueState)
  })
}
