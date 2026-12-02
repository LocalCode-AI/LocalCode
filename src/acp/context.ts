// `_localcode/context {sessionId}`: what fills a chat's context window, for the
// desktop app's breakdown next to its context bar. The ACP command /context
// answers with the same numbers as text.

import { ConfigManager } from '../config/ConfigManager'
import type { ChatSession } from '../core/ChatSession'
import { contextReport, type ContextReport } from '../core/contextUsage'
import { LLMRouter } from '../llm/LLMRouter'
import { RPC, type RpcPeer } from './rpc'

export interface ContextHost {
  session(id: string): ChatSession | null
  isAgentChat(id: unknown): boolean
}

/** The model's window: known already, or asked once (null when the server will not say). */
async function windowOf(session: ChatSession): Promise<number | null> {
  const llm = LLMRouter.forMode(ConfigManager.getInstance().get().llm, session.mode)
  return LLMRouter.knownContextLength(llm) ?? (await LLMRouter.contextLength(llm).catch(() => null))
}

/** The breakdown of what `session`'s next request takes. A chat has no folder: no project rules, tools or skills of one. */
export async function sessionContext(session: ChatSession): Promise<ContextReport> {
  return contextReport({
    cwd: session.kind === 'chat' ? null : session.cwd,
    mode: session.mode,
    history: session.history,
    limit: await windowOf(session),
    lastRequest: session.contextTokens,
  })
}

export function registerContext(peer: RpcPeer, host: ContextHost): void {
  peer.onRequest('_localcode/context', async (p: any) => {
    if (host.isAgentChat(p?.sessionId)) throw { code: RPC.INVALID_PARAMS, message: 'Only a LocalCode chat can show what fills its context.' }
    if (typeof p?.sessionId !== 'string') throw { code: RPC.INVALID_PARAMS, message: 'sessionId is required' }
    const session = host.session(p.sessionId)
    if (!session) throw { code: -32002, message: `Session not found: ${p.sessionId}` }
    return sessionContext(session)
  })
}
