import { Message, LLMConfig, StreamResult, ToolSchema, NativeToolCall } from '../../shared/types'
import { ToolsNotSupportedError } from './LMStudioProvider'
import { streamGuard, StreamStalledError, STREAM_IDLE_MS } from '../streamGuard'
import { GPT_OSS, THINKING_LEVELS, isLevel, ordered, type ThinkingSupport, type ThinkingValue } from '../thinking'

/** Ollama's context window when the model doesn't set num_ctx itself. */
const OLLAMA_DEFAULT_NUM_CTX = 4096

export class OllamaProvider {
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
    const baseURL = config.baseURL || 'http://localhost:11434'
    let fullResponse = ''
    const toolCalls: NativeToolCall[] = []
    // Newer Ollama sends the reasoning in message.thinking; the UI expects it
    // inside <think> … </think>, as when it comes inline.
    let inThinking = false
    const emit = (text: string) => {
      onToken(text)
      fullResponse += text
    }
    const endThinking = () => {
      if (!inThinking) return
      inThinking = false
      emit('</think>\n')
    }

    const response = await fetch(`${baseURL}/api/chat`, {
      method: 'POST',
      signal: guard.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.model || 'deepseek-coder',
        messages: messages.map(m => {
          const msg: Record<string, unknown> = { role: m.role, content: m.content }
          if (m.images?.length) msg.images = m.images
          // Ollama takes tool-call arguments as an object, not as JSON text.
          if (m.tool_calls?.length) {
            msg.tool_calls = m.tool_calls.map((tc) => {
              let args: unknown = {}
              try { args = JSON.parse(tc.arguments) } catch {}
              return { function: { name: tc.name, arguments: args } }
            })
          }
          return msg
        }),
        ...(tools?.length
          ? { tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) }
          : {}),
        stream: true,
        options: {
          temperature: config.temperature ?? 0.1,
          num_predict: config.maxTokens ?? 8192,
        },
        ...extra,
      }),
    })

    if (!response.ok) {
      const text = await response.text()
      if (tools?.length && response.status >= 400 && response.status < 500 && /tool/i.test(text)) {
        throw new ToolsNotSupportedError(text.slice(0, 300))
      }
      throw new Error(`Ollama error ${response.status}: ${text}`)
    }

    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    // A JSON line can arrive split across two network chunks — keep the
    // incomplete tail until the rest arrives (it was dropped before).
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      guard.alive()

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines.filter(l => l.trim())) {
        try {
          const data = JSON.parse(line)
          const thought = typeof data.message?.thinking === 'string' ? data.message.thinking : ''
          if (thought) {
            if (!inThinking) emit('<think>')
            inThinking = true
            emit(thought)
          }
          const token = data.message?.content || ''
          if (token) {
            endThinking()
            emit(token)
          }
          for (const tc of data.message?.tool_calls ?? []) {
            if (!tc.function?.name) continue
            endThinking()
            const args = typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments ?? {})
            toolCalls.push({ id: `call_${Date.now().toString(36)}_${toolCalls.length}`, name: tc.function.name, arguments: args })
            onToolDelta?.(`\n{"tool": ${JSON.stringify(tc.function.name)}, "arguments": ${args}}`)
          }
          if (data.done) {
            endThinking()
            const promptTokens: number = data.prompt_eval_count ?? 0
            const completionTokens: number = data.eval_count ?? 0
            return {
              response: fullResponse,
              totalTokens: promptTokens + completionTokens || undefined,
              completionTokens: completionTokens || undefined,
              truncated: data.done_reason === 'length',
              ...(toolCalls.length ? { toolCalls } : {}),
            }
          }
        } catch {}
      }
    }

    endThinking()
    return { response: fullResponse, ...(toolCalls.length ? { toolCalls } : {}) }
  }

  /**
   * What the model understands of `think`: newer Ollama lists it in /api/show
   * (`thinking.values`: true/false or level names), older (0.9 and later) only
   * says "thinking" among the capabilities, which means on and off (gpt-oss: levels).
   * Null when the model does not think. Throws when the server does not answer.
   */
  async thinkingSupport(model: string, baseURL = 'http://localhost:11434'): Promise<ThinkingSupport | null> {
    const res = await fetch(`${baseURL}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) return null
    const data = await res.json() as { capabilities?: unknown; thinking?: { values?: unknown } }
    const found: ThinkingValue[] = []
    const values = data.thinking?.values
    if (Array.isArray(values)) {
      for (const v of values) {
        if (v === true) found.push('on')
        else if (v === false) found.push('off')
        else if (isLevel(v)) found.push(v)
      }
      // values: [false] is a model that does not think.
      if (!found.some((o) => o !== 'off')) return null
    } else if (Array.isArray(data.capabilities) && data.capabilities.includes('thinking')) {
      // gpt-oss takes levels and cannot stop thinking.
      found.push(...(GPT_OSS.test(model) ? THINKING_LEVELS : (['on', 'off'] as const)))
    } else {
      return null
    }
    return {
      options: ordered(found),
      params: (v) => ({ think: v === 'on' ? true : v === 'off' ? false : v }),
    }
  }

  /** Whether the model can use the native tool API ("tools" capability). */
  async supportsTools(model: string, baseURL = 'http://localhost:11434'): Promise<boolean> {
    try {
      const res = await fetch(`${baseURL}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) return false
      const data = await res.json() as { capabilities?: string[] }
      return !!data.capabilities?.includes('tools')
    } catch {
      return false
    }
  }

  /** The context window the model runs with, or null if unknown. */
  async contextLength(model: string, baseURL = 'http://localhost:11434'): Promise<number | null> {
    try {
      const res = await fetch(`${baseURL}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) return null
      const data = await res.json() as { parameters?: string; model_info?: Record<string, unknown> }
      // An explicit num_ctx in the Modelfile is what Ollama actually uses.
      const m = /(?:^|\n)\s*num_ctx\s+(\d+)/.exec(data.parameters ?? '')
      if (m) return Number(m[1])
      return OLLAMA_DEFAULT_NUM_CTX
    } catch {
      return null
    }
  }

  async listModels(baseURL = 'http://localhost:11434'): Promise<string[]> {
    try {
      const res = await fetch(`${baseURL}/api/tags`, {
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) return []
      const data = await res.json() as { models?: { name: string }[] }
      return (data.models || []).map(m => m.name)
    } catch {
      return []
    }
  }

  async checkHealth(baseURL = 'http://localhost:11434'): Promise<boolean> {
    try {
      const res = await fetch(`${baseURL}/api/tags`, {
        signal: AbortSignal.timeout(3000),
      })
      return res.ok
    } catch {
      return false
    }
  }
}
