// Threads over ACP (src/agent/threads.ts): a coordinator chat's board, the
// plan the user confirms, and what the user does with each thread.
//
//   _localcode/threads/get     { sessionId }                    -> BoardView | null
//   _localcode/threads/start   { sessionId, threads? }          -> BoardView   (the plan, as the user changed it)
//   _localcode/threads/drop    { sessionId }                    -> BoardView   (the proposed plan goes)
//   _localcode/threads/resume  { sessionId }                    -> BoardView   (queued threads wait no more)
//   _localcode/threads/cancel  { sessionId, thread? }           -> BoardView   (one thread, or all of them)
//   _localcode/threads/send    { sessionId, thread, text }      -> { thread }  (your message to a thread)
//   _localcode/threads/act     { sessionId, thread, action }    -> { board, message?, review?, merged?, conflicts? }
//   _localcode/threads/changed (notification)                   { sessionId, board }
//
// `sessionId` is the coordinator's chat. A coordinator begins with the slash
// command /threads <goal> (session/prompt). Thread chats are LocalCode chats
// (or chats with another agent) like any other: session/load opens them, and
// `_localcode/chats/list` says where each belongs (`thread` on a thread,
// `threads` on a coordinator). `changed` comes before a new thread's first
// update, so a client knows the chat before it shows anything of it.

import { titleFrom } from '../core/ChatSession'
import type { StopReason } from '../core/events'
import { ThreadsError, statusText, threads, type ThreadAction, type ThreadManager } from '../agent/threads'
import type { CommandContext } from './commands'
import { RPC, type RpcPeer } from './rpc'

export interface ThreadsHost {
  /** `id` is a chat with another agent. */
  isAgentChat(id: unknown): boolean
}

const NOT_FOUND = -32002
const bad = (message: string) => ({ code: RPC.INVALID_PARAMS, message })
const ACTIONS: readonly ThreadAction[] = ['review', 'merge', 'keep', 'discard']

export const THREADS_USAGE = 'Usage: /threads <goal>. The chat plans threads for the goal, you confirm the plan, and each thread works on a branch of its own.'

/** /threads <goal> in a project chat: it coordinates from now on, and its model proposes the plan. */
export async function threadsSlash(ctx: CommandContext, manager: ThreadManager = threads): Promise<StopReason> {
  const goal = (ctx.input ?? '').trim().replace(/^\/threads\b/i, '').trim()
  if (!goal) {
    const view = manager.view(ctx.session.id)
    ctx.say(view ? statusText(view) : THREADS_USAGE)
    return 'end_turn'
  }
  let prompt: string
  try {
    prompt = manager.coordinate(ctx.session.id, ctx.session.cwd, goal)
  } catch (e) {
    ctx.say((e as Error).message)
    return 'end_turn'
  }
  return ctx.session.prompt(prompt, { display: `/threads ${goal}`, title: titleFrom(goal) })
}

export function registerThreads(peer: RpcPeer, host: ThreadsHost, manager: ThreadManager = threads): void {
  const coordinator = (p: any): string => {
    if (host.isAgentChat(p?.sessionId)) throw bad('Threads are coordinated from LocalCode chats only.')
    if (typeof p?.sessionId !== 'string' || !p.sessionId) throw bad('sessionId is required')
    if (!manager.isCoordinator(p.sessionId)) throw { code: NOT_FOUND, message: 'This chat does not coordinate threads. Start with /threads <goal>.' }
    return p.sessionId
  }
  /** The manager's refusals reach the client as they are. */
  const run = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof ThreadsError) throw bad(e.message)
      throw e
    }
  }

  peer.onRequest('_localcode/threads/get', (p: any) => {
    if (typeof p?.sessionId !== 'string') throw bad('sessionId is required')
    return host.isAgentChat(p.sessionId) ? null : manager.view(p.sessionId)
  })

  peer.onRequest('_localcode/threads/start', (p: any) => {
    const id = coordinator(p)
    return run(() => manager.confirm(id, p?.threads))
  })

  peer.onRequest('_localcode/threads/drop', (p: any) => {
    const id = coordinator(p)
    return run(() => manager.dropPlan(id))
  })

  peer.onRequest('_localcode/threads/resume', (p: any) => {
    const id = coordinator(p)
    return run(() => manager.resume(id))
  })

  peer.onRequest('_localcode/threads/cancel', (p: any) => {
    const id = coordinator(p)
    return run(() => manager.cancel(id, p?.thread))
  })

  peer.onRequest('_localcode/threads/send', (p: any) => {
    const id = coordinator(p)
    if (typeof p?.text !== 'string' || !p.text.trim()) throw bad('text is required')
    // Your own message: the thread takes it as the user's.
    return run(async () => ({ thread: await manager.send(id, p?.thread, p.text) }))
  })

  peer.onRequest('_localcode/threads/act', (p: any) => {
    const id = coordinator(p)
    if (!ACTIONS.includes(p?.action)) throw bad(`action is one of: ${ACTIONS.join(', ')}`)
    return run(async () => {
      const { view, ...rest } = await manager.act(id, p?.thread, p.action)
      return { board: view, ...rest }
    })
  })
}
