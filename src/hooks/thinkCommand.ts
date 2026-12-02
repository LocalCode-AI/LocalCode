// /think in the terminal, and ctrl+t: thinking on, off, auto or a level for this
// chat, for models that can be told (llm/thinking.ts). The words come from here so
// the command, the key and their tests share them.

import { isThinkingSetting, nextThinking, shownThinking, thinkingChoices, type ThinkingSetting, type ThinkingSupport } from '../llm/thinking'

export type ThinkReply =
  | { kind: 'done'; text: string; set?: ThinkingSetting }
  | { kind: 'error'; text: string }

const NOT_HERE = 'This model can not be told to think or not (the server does not say how). Thinking stays as the model does it.'

/** The setting for the status line; null when the model can not be told (nothing to show). */
export function thinkingStatus(setting: ThinkingSetting, support: ThinkingSupport | null | undefined): ThinkingSetting | null {
  return thinkingChoices(support).length ? shownThinking(setting, support) : null
}

/** /think with what came after it, for a chat whose setting is `current`. */
export function thinkCommand(rest: string, current: ThinkingSetting, support: ThinkingSupport | null | undefined): ThinkReply {
  const choices = thinkingChoices(support)
  const want = rest.trim().toLowerCase()
  if (!want) {
    if (!choices.length) return { kind: 'done', text: NOT_HERE }
    return { kind: 'done', text: `Thinking: ${shownThinking(current, support)}. This model takes: ${choices.join(', ')}. ctrl+t switches.` }
  }
  if (!isThinkingSetting(want)) return { kind: 'error', text: 'Usage: /think on  |  /think off  |  /think auto  |  /think low, medium or high' }
  if (!choices.length) return { kind: 'error', text: NOT_HERE }
  if (!choices.includes(want)) return { kind: 'error', text: `This model takes: ${choices.join(', ')}.` }
  return { kind: 'done', text: want === 'auto' ? 'Thinking: auto, the server decides.' : `Thinking ${want} for this chat.`, set: want }
}

/** ctrl+t: the next setting this model takes, or null when it takes none. */
export function cycleThinking(current: ThinkingSetting, support: ThinkingSupport | null | undefined, dir = 1): ThinkingSetting | null {
  const choices = thinkingChoices(support)
  if (!choices.length) return null
  return nextThinking(shownThinking(current, support), choices, dir)
}
