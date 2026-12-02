// Thinking on or off for reasoning models (Qwen3, DeepSeek R1, gpt-oss, Magistral ...).
//
// Each server has its own way to ask for it, and only some models listen:
//   Ollama      /api/show tells (`thinking.values`, or the "thinking" capability);
//               the chat request takes `think: true | false | "low" | "medium" | "high"`.
//   LM Studio   /api/v1/models tells (`capabilities.reasoning.allowed_options`, 0.4.8 and
//               later); /v1/chat/completions takes `reasoning_effort` ("none" is off).
//   llama.cpp   /props shows the chat template: `enable_thinking` in it goes through
//               `chat_template_kwargs`, `reasoning_effort` levels the same way (or as the
//               request field on servers that list `reasoning_effort_levels`).
// Any other server (vLLM, Jan, LocalAI) does not say, so no switch is offered there:
// a setting the server would ignore is a promise LocalCode can not keep.

export type ThinkingSetting = 'auto' | 'on' | 'off' | 'low' | 'medium' | 'high'
/** A setting that asks the server for something; auto asks for nothing. */
export type ThinkingValue = Exclude<ThinkingSetting, 'auto'>

export const THINKING_SETTINGS: ThinkingSetting[] = ['auto', 'on', 'off', 'low', 'medium', 'high']
export const THINKING_LEVELS = ['low', 'medium', 'high'] as const

export function isThinkingSetting(v: unknown): v is ThinkingSetting {
  return typeof v === 'string' && (THINKING_SETTINGS as string[]).includes(v)
}

export const isLevel = (v: unknown): v is (typeof THINKING_LEVELS)[number] =>
  typeof v === 'string' && (THINKING_LEVELS as readonly string[]).includes(v)

/** What a model on its server can be asked for, and how. */
export interface ThinkingSupport {
  /** The values the server understands for this model, in the order they are offered. */
  options: ThinkingValue[]
  /** The request fields that ask for `value` (one of `options`). */
  params(value: ThinkingValue): Record<string, unknown>
}

const ORDER: ThinkingValue[] = ['on', 'off', 'low', 'medium', 'high']

/** Options in the usual order, each once. */
export function ordered(options: Iterable<ThinkingValue>): ThinkingValue[] {
  const set = new Set(options)
  return ORDER.filter((o) => set.has(o))
}

/**
 * What a person can pick for this model: auto first, then what the server understands.
 * Empty when there is nothing to switch (no support, or the model always thinks).
 */
export function thinkingChoices(support: ThinkingSupport | null | undefined): ThinkingSetting[] {
  if (!support) return []
  const real = support.options.filter((o) => o !== 'on')
  return real.length ? ['auto', ...ordered(support.options)] : []
}

/**
 * What to ask the server for, given the setting and what the model understands; null asks
 * for nothing (the server's own default). A level on a model that only knows on and off
 * means on; anything else the model does not understand asks for nothing.
 */
export function resolveThinking(setting: ThinkingSetting | undefined, support: ThinkingSupport | null | undefined): ThinkingValue | null {
  if (!setting || setting === 'auto' || !support) return null
  if (support.options.includes(setting)) return setting
  if (isLevel(setting) && support.options.includes('on')) return 'on'
  return null
}

/** The setting as shown for this model: the chat's own, or what it amounts to here. */
export function shownThinking(setting: ThinkingSetting, support: ThinkingSupport | null | undefined): ThinkingSetting {
  if (thinkingChoices(support).includes(setting)) return setting
  return resolveThinking(setting, support) ?? 'auto'
}

/** The next choice after `current` (shift: before), for the key that cycles it. */
export function nextThinking(current: ThinkingSetting, choices: ThinkingSetting[], dir = 1): ThinkingSetting {
  if (!choices.length) return current
  const i = choices.indexOf(current)
  if (i === -1) return choices[0]
  return choices[(i + dir + choices.length) % choices.length]
}

/** The setting a chat uses: its own, else the default from the config, else auto. */
export function chatThinking(own: ThinkingSetting | undefined, fallback: unknown): ThinkingSetting {
  return own ?? (isThinkingSetting(fallback) ? fallback : 'auto')
}

/** The name a gpt-oss model goes by on any server. */
export const GPT_OSS = /gpt-oss/i
