// Compaction: the conversation the model sees is replaced by a summary of it.
// /compact does it on request; with the autoCompact setting on (the default)
// it also happens on its own before a prompt, once the last request used most
// of the model's context window. Shared by the TUI, ChatSession (desktop app,
// hub) and the ACP /compact command, so all of them summarize the same way.

import { ConfigManager } from '../config/ConfigManager'
import { LLMRouter } from '../llm/LLMRouter'
import { COMPACT_SUMMARY_PROMPT } from '../shared/prompts'
import { prefs } from '../shared/settings'
import type { LLMConfig, Message } from '../shared/types'
import { answerText, parseThinking } from '../shared/utils'
import type { ChatMode } from './events'

/** From this share of the context window on, the next prompt compacts first. */
export const AUTO_COMPACT_SHARE = 0.85

/** What the chat shows after an automatic compaction. */
export const COMPACTED_NOTICE = 'Compacted the conversation to free up context.'

/** The history message that stands in for the conversation after a compaction. */
export function summaryMessage(summary: string): Message {
  return { role: 'assistant', content: `Summary of the conversation so far:\n${summary}` }
}

const TOOL_RESULT = /^Tool "[^"]*" (?:result:|failed with error:)/

/** The tool a history entry calls, when it is a tool call. */
function toolOf(content: string): string | null {
  if (!content.trimStart().startsWith('{')) return null
  try {
    const call = JSON.parse(content)
    return call && typeof call.tool === 'string' ? call.tool : null
  } catch {
    return null
  }
}

/**
 * The conversation the model sees, as text to summarize: prompts and answers,
 * tool calls as their names. Tool output is left out: it is the bulk of a long
 * conversation, and the answers already say what came of it.
 */
export function conversationDigest(history: Message[]): string {
  const lines: string[] = []
  for (const m of history) {
    if (m.role === 'system') continue
    if (m.role === 'user') {
      if (TOOL_RESULT.test(m.content)) continue
      const text = m.content.trim()
      if (text) lines.push(`User: ${text}`)
      continue
    }
    const tool = toolOf(m.content)
    if (tool) {
      lines.push(`  [${tool}]`)
      continue
    }
    const text = answerText(m.content).trim() || m.content.trim()
    if (text) lines.push(`Assistant: ${text}`)
  }
  return lines.join('\n')
}

/**
 * Asks the model for a summary of `digest`. Returns the summary without its
 * reasoning, '' when the model gave none. Throws when the request fails.
 */
export async function summarize(digest: string, llm: LLMConfig, signal?: AbortSignal, onToken?: (text: string) => void): Promise<string> {
  let text = ''
  const result = await LLMRouter.stream(
    [{ role: 'system', content: COMPACT_SUMMARY_PROMPT }, { role: 'user', content: digest }],
    llm,
    (t) => { text += t; onToken?.(text) },
    signal,
  )
  return parseThinking(result.response || text).response.trim()
}

/** Is an automatic compaction due: setting on, and the last request used AUTO_COMPACT_SHARE of the window? */
export function compactionDue(contextTokens: number, contextLimit: number | null | undefined, enabled: boolean): boolean {
  if (!enabled || !contextLimit || contextLimit <= 0 || contextTokens <= 0) return false
  return contextTokens / contextLimit >= AUTO_COMPACT_SHARE
}

/** What ChatSession needs for automatic compaction; tests pass a fake. */
export interface Compactor {
  /** Should the conversation be compacted before the next turn, given the context the last request used? */
  due(contextTokens: number, mode: ChatMode): boolean | Promise<boolean>
  /** A summary of the conversation, '' when there is none. Throws when the model cannot be asked. */
  summarize(history: Message[], mode: ChatMode, signal: AbortSignal): Promise<string>
}

/** The real one: the autoCompact setting, the model's context window, and the model itself. */
export const modelCompactor: Compactor = {
  async due(contextTokens, mode) {
    const cfg = ConfigManager.getInstance().get()
    if (!prefs(cfg).autoCompact || contextTokens <= 0) return false
    const llm = LLMRouter.forMode(cfg.llm, mode)
    const limit = LLMRouter.knownContextLength(llm) ?? await LLMRouter.contextLength(llm).catch(() => null)
    return compactionDue(contextTokens, limit, true)
  },
  summarize(history, mode, signal) {
    const digest = conversationDigest(history)
    if (!digest) return Promise.resolve('')
    return summarize(digest, LLMRouter.forMode(ConfigManager.getInstance().get().llm, mode), signal)
  },
}
