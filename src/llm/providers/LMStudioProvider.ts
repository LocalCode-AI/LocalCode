import { Message, LLMConfig, StreamResult, ToolSchema, NativeToolCall } from '../../shared/types'
import { streamGuard, StreamStalledError, STREAM_IDLE_MS } from '../streamGuard'
import { ordered, type ThinkingSupport, type ThinkingValue } from '../thinking'

const DEFAULT_BASE_URL = 'http://localhost:1234/v1'

/** Thrown when the server rejects the native tool API (so the caller can fall back to text mode). */
export class ToolsNotSupportedError extends Error {
  constructor(detail: string) {
    super(`The server rejected native tool calling: ${detail}`)
    this.name = 'ToolsNotSupportedError'
  }
}

/** A message in the OpenAI chat format LM Studio speaks. */
function toWire(m: Message): Record<string, unknown> {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content }
  if (m.role === 'assistant' && m.tool_calls?.length) {
    return {
      role: 'assistant',
      content: m.content || '',
      tool_calls: m.tool_calls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    }
  }
  if (!m.images?.length) return { role: m.role, content: m.content }
  return {
    role: m.role,
    content: [
      { type: 'text', text: m.content },
      ...m.images.map((img) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${img}` } })),
    ],
  }
}

export class LMStudioProvider {
  /** How errors name the server. */
  protected readonly label: string = 'LM Studio'
  protected readonly defaultBaseURL: string = DEFAULT_BASE_URL

  /** Extra request headers (an API key); none for LM Studio. */
  protected headers(_config: Pick<LLMConfig, 'apiKey'>): Record<string, string> {
    return {}
  }

  /** The server's error text as it may be shown. */
  protected errorText(text: string, _config: Pick<LLMConfig, 'apiKey'>): string {
    return text
  }

  /** The error for a refused request. */
  protected httpError(status: number, text: string): Error {
    return new Error(`${this.label} error ${status}: ${text}`)
  }

  async stream(
    messages: Message[],
    config: LLMConfig,
    onToken: (token: string) => void,
    signal?: AbortSignal,
    tools?: ToolSchema[],
    /** Native tool calls as they are written, rendered as {"tool": …} text. */
    onToolDelta?: (text: string) => void,
    /** More request fields (thinking on or off), from LLMRouter. */
    extra?: Record<string, unknown>,
  ): Promise<StreamResult> {
    const guard = streamGuard(signal)
    try {
      return await this.streamInner(messages, config, onToken, guard, tools, onToolDelta, extra)
    } catch (err) {
      if (guard.stalled) throw new StreamStalledError(STREAM_IDLE_MS / 1000)
      throw err
    } finally {
      guard.dispose()
    }
  }

  private async streamInner(
    messages: Message[],
    config: LLMConfig,
    onToken: (token: string) => void,
    guard: ReturnType<typeof streamGuard>,
    tools?: ToolSchema[],
    onToolDelta?: (text: string) => void,
    extra?: Record<string, unknown>,
  ): Promise<StreamResult> {
    const baseURL = (config.baseURL || this.defaultBaseURL).replace(/\/$/, '')
    let fullResponse = ''
    let totalTokens: number | undefined
    let completionTokens: number | undefined
    let truncated = false
    // Native tool calls arrive in pieces, keyed by index.
    const calls: Array<{ id?: string; name: string; arguments: string }> = []
    // Some setups send the reasoning in a separate field; the UI expects it
    // inside <think> … </think>, as when it comes inline.
    let inReasoning = false
    const emit = (text: string) => {
      onToken(text)
      fullResponse += text
    }

    const response = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      signal: guard.signal,
      headers: { 'Content-Type': 'application/json', ...this.headers(config) },
      body: JSON.stringify({
        model: config.model,
        messages: messages.map(toWire),
        stream: true,
        stream_options: { include_usage: true },
        temperature: config.temperature ?? 0.1,
        max_tokens: config.maxTokens ?? 8192,
        ...(tools?.length
          ? {
              tools: tools.map((t) => ({
                type: 'function',
                function: { name: t.name, description: t.description, parameters: t.parameters },
              })),
              tool_choice: 'auto',
            }
          : {}),
        ...extra,
      }),
    })

    if (!response.ok) {
      const text = this.errorText(await response.text(), config)
      if (tools?.length && response.status >= 400 && response.status < 500 && /tool/i.test(text)) {
        throw new ToolsNotSupportedError(text.slice(0, 300))
      }
      throw this.httpError(response.status, text)
    }

    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const finish = (): StreamResult => {
      if (inReasoning) emit('</think>\n')
      const toolCalls: NativeToolCall[] = calls
        .filter((c) => c && c.name)
        .map((c, i) => ({ id: c.id || `call_${Date.now().toString(36)}_${i}`, name: c.name, arguments: c.arguments || '{}' }))
      return { response: fullResponse, totalTokens, completionTokens, truncated, ...(toolCalls.length ? { toolCalls } : {}) }
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      guard.alive()

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        const data = line.slice(6).trim()
        if (data === '[DONE]') return finish()

        try {
          const parsed = JSON.parse(data)
          const choice = parsed.choices?.[0]
          const delta = choice?.delta ?? {}
          if (delta.reasoning_content) {
            if (!inReasoning) {
              emit('<think>')
              inReasoning = true
            }
            emit(delta.reasoning_content)
          }
          if (delta.content) {
            if (inReasoning) {
              emit('</think>\n')
              inReasoning = false
            }
            emit(delta.content)
          }
          for (const tc of delta.tool_calls ?? []) {
            const i = typeof tc.index === 'number' ? tc.index : calls.length
            const fresh = !calls[i]
            const cur = (calls[i] ??= { name: '', arguments: '' })
            if (tc.id) cur.id = tc.id
            if (tc.function?.name) cur.name += tc.function.name
            if (fresh && inReasoning) {
              emit('</think>\n')
              inReasoning = false
            }
            if (fresh) onToolDelta?.(`\n{"tool": ${JSON.stringify(cur.name)}, "arguments": `)
            if (tc.function?.arguments) {
              cur.arguments += tc.function.arguments
              onToolDelta?.(tc.function.arguments)
            }
          }
          if (choice?.finish_reason === 'length') truncated = true
          if (parsed.usage?.total_tokens) {
            totalTokens = parsed.usage.total_tokens
            completionTokens = parsed.usage.completion_tokens
          }
        } catch {}
      }
    }

    return finish()
  }

  /**
   * The context window the model is loaded with (or can be loaded with), from
   * LM Studio's own REST API next to the OpenAI-compatible one. Null if the
   * server doesn't tell.
   */
  async contextLength(model: string, baseURL?: string): Promise<number | null> {
    const info = await this.modelInfo(model, baseURL)
    return info?.loaded_context_length || info?.max_context_length || null
  }

  /** Whether the model can use the native tool API ("tool_use" capability). */
  async supportsTools(model: string, baseURL?: string): Promise<boolean> {
    const info = await this.modelInfo(model, baseURL)
    return !!info?.capabilities?.includes('tool_use')
  }

  /**
   * What LM Studio (0.4.8 and later) says the model understands, from /api/v1/models:
   * `capabilities.reasoning.allowed_options` ("off", "on", "low", "medium", "high").
   * The same version takes `reasoning_effort` in /v1/chat/completions, "none" for off.
   * Null when the model has no such options. Throws when the server does not answer.
   */
  async thinkingSupport(model: string, baseURL?: string): Promise<ThinkingSupport | null> {
    const root = (baseURL || DEFAULT_BASE_URL).replace(/\/$/, '').replace(/\/v1$/, '')
    const res = await fetch(`${root}/api/v1/models`, { signal: AbortSignal.timeout(3000) })
    // An older LM Studio without this API: it would not understand the field either.
    if (!res.ok) return null
    const json = (await res.json()) as { models?: Array<Record<string, any>> }
    const entry = (json.models ?? []).find((m) =>
      m?.key === model || (Array.isArray(m?.loaded_instances) && m.loaded_instances.some((i: any) => i?.id === model)))
    const allowed = entry?.capabilities?.reasoning?.allowed_options
    if (!Array.isArray(allowed)) return null
    const options = ordered(allowed.filter((o): o is ThinkingValue => ['on', 'off', 'low', 'medium', 'high'].includes(o)))
    if (!options.length) return null
    return {
      options,
      // A model that only knows on and off reads any effort but "none" as on.
      params: (v) => ({ reasoning_effort: v === 'off' ? 'none' : v === 'on' ? 'high' : v }),
    }
  }

  private async modelInfo(model: string, baseURL?: string): Promise<{
    loaded_context_length?: number
    max_context_length?: number
    capabilities?: string[]
  } | null> {
    try {
      const root = (baseURL || DEFAULT_BASE_URL).replace(/\/$/, '').replace(/\/v1$/, '')
      const res = await fetch(`${root}/api/v0/models/${model}`, { signal: AbortSignal.timeout(3000) })
      if (!res.ok) return null
      return (await res.json()) as {
        loaded_context_length?: number
        max_context_length?: number
        capabilities?: string[]
      }
    } catch { return null }
  }

  async checkHealth(baseURL?: string): Promise<boolean> {
    try {
      const url = (baseURL || DEFAULT_BASE_URL).replace(/\/$/, '')
      const res = await fetch(`${url}/models`, { signal: AbortSignal.timeout(2000) })
      return res.ok
    } catch { return false }
  }

  async listModels(baseURL?: string): Promise<string[]> {
    try {
      const url = (baseURL || DEFAULT_BASE_URL).replace(/\/$/, '')
      const res = await fetch(`${url}/models`, { signal: AbortSignal.timeout(3000) })
      if (!res.ok) return []
      const json = await res.json() as { data?: Array<{ id: string }> }
      return (json.data ?? []).map(m => m.id)
    } catch { return [] }
  }
}
