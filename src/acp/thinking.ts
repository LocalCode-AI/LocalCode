// Thinking on or off as an ACP session config option (category "thought_level"):
// session/new may carry it in `configOptions`, `config_option_update` sends it again
// whenever it changes (another model, another mode, the default in the settings), and
// session/set_config_option {configId: "thinking", value} sets it for that chat.
// A model that can not be told (llm/thinking.ts) has no such option: the list is empty,
// and a client shows no switch.

import { ConfigManager } from '../config/ConfigManager'
import type { ChatSession } from '../core/ChatSession'
import { LLMRouter } from '../llm/LLMRouter'
import {
  chatThinking,
  isThinkingSetting,
  shownThinking,
  thinkingChoices,
  type ThinkingSetting,
  type ThinkingSupport,
} from '../llm/thinking'
import { RPC, type RpcPeer } from './rpc'

export const THINKING_CONFIG_ID = 'thinking'

export interface ConfigOption {
  id: string
  name: string
  description: string
  category: 'thought_level'
  type: 'select'
  currentValue: string
  options: Array<{ value: string; name: string; description?: string }>
}

const NAMES: Record<ThinkingSetting, { name: string; description?: string }> = {
  auto: { name: 'Auto', description: 'The server decides' },
  on: { name: 'On' },
  off: { name: 'Off', description: 'Answer without thinking first' },
  low: { name: 'Low', description: 'Think briefly' },
  medium: { name: 'Medium' },
  high: { name: 'High', description: 'Think longest' },
}

/** The settings of the chat's model in its mode. */
function llmOf(session: ChatSession) {
  return LLMRouter.forMode(ConfigManager.getInstance().get().llm, session.mode)
}

/** The config options for `support` (empty when the model can not be told). */
export function optionsFor(session: ChatSession, support: ThinkingSupport | null): ConfigOption[] {
  const choices = thinkingChoices(support)
  if (!choices.length) return []
  const setting = chatThinking(session.thinking, llmOf(session).thinking)
  return [{
    id: THINKING_CONFIG_ID,
    name: 'Thinking',
    description: 'Whether the model thinks before it answers',
    category: 'thought_level',
    type: 'select',
    currentValue: shownThinking(setting, support),
    options: choices.map((v) => ({ value: v, ...NAMES[v] })),
  }]
}

export interface ThinkingHost {
  session(id: string): ChatSession | null
  sessions(): ChatSession[]
  isAgentChat(id: unknown): boolean
  update(sessionId: string, u: Record<string, unknown>): void
}

export interface ThinkingNews {
  /** The options right now, if the model's support is known already (for session/new). */
  initial(session: ChatSession): ConfigOption[] | undefined
  /** Find out and send `config_option_update` when the options changed since last sent. */
  announce(session: ChatSession): Promise<void>
  /** announce() for every open session (the model, the mode or a setting changed). */
  announceAll(): void
  /** A session closed: forget what it was sent. */
  forget(sessionId: string): void
}

export function registerThinking(peer: RpcPeer, host: ThinkingHost): ThinkingNews {
  /** What each session was last sent (or answered), as JSON. */
  const sent = new Map<string, string>()

  const remember = (session: ChatSession, options: ConfigOption[]) => {
    sent.set(session.id, JSON.stringify(options))
    return options
  }

  const current = async (session: ChatSession) => optionsFor(session, await LLMRouter.thinkingSupport(llmOf(session)))

  const news: ThinkingNews = {
    initial(session) {
      const support = LLMRouter.knownThinkingSupport(llmOf(session))
      return support === undefined ? undefined : remember(session, optionsFor(session, support))
    },
    async announce(session) {
      const options = await current(session).catch(() => [])
      // Closed while the server was asked.
      if (!host.session(session.id)) return
      const sig = JSON.stringify(options)
      // A session starts without options: an empty list is news only after a full one.
      if ((sent.get(session.id) ?? '[]') === sig) return
      sent.set(session.id, sig)
      host.update(session.id, { sessionUpdate: 'config_option_update', configOptions: options })
    },
    announceAll() {
      for (const s of host.sessions()) void news.announce(s)
    },
    forget(sessionId) {
      sent.delete(sessionId)
    },
  }

  peer.onRequest('session/set_config_option', async (p: any) => {
    const bad = (message: string) => ({ code: RPC.INVALID_PARAMS, message })
    if (host.isAgentChat(p?.sessionId)) throw bad('This agent has no LocalCode settings.')
    if (typeof p?.sessionId !== 'string') throw bad('sessionId is required')
    const session = host.session(p.sessionId)
    if (!session) throw { code: -32002, message: `Session not found: ${p.sessionId}` }
    if (p?.configId !== THINKING_CONFIG_ID) throw bad(`Unknown config option: ${String(p?.configId)}`)
    const support = await LLMRouter.thinkingSupport(llmOf(session))
    const choices = thinkingChoices(support)
    if (!choices.length) throw bad('This model can not be told to think or not.')
    if (!isThinkingSetting(p?.value) || !choices.includes(p.value)) throw bad(`thinking takes one of: ${choices.join(', ')}`)
    session.setThinking(p.value)
    return { configOptions: remember(session, optionsFor(session, support)) }
  })

  return news
}
