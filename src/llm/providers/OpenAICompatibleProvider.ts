import type { LLMConfig } from '../../shared/types'
import { LMStudioProvider } from './LMStudioProvider'

// Any local server that speaks OpenAI's /v1/chat/completions: llama.cpp's llama-server, vLLM,
// Jan, LocalAI and the like. The chat, the stream and native tool calls work as with LM Studio;
// what differs is an optional API key and how the server tells its context window.

export const OPENAI_COMPATIBLE_URL = 'http://localhost:8080/v1'

/** The API key: LOCALCODE_API_KEY first, then `llm.apiKey` in config.json. Never logged or shown. */
export function apiKeyOf(config: Pick<LLMConfig, 'apiKey'>): string | undefined {
  return process.env.LOCALCODE_API_KEY?.trim() || config.apiKey?.trim() || undefined
}

const auth = (key: string | undefined): Record<string, string> => (key ? { Authorization: `Bearer ${key}` } : {})

/** Takes the key out of text a server sends back (some echo it in their errors). */
function redact(text: string, key: string | undefined): string {
  return key ? text.split(key).join('***') : text
}

const base = (baseURL?: string) => (baseURL || OPENAI_COMPATIBLE_URL).replace(/\/+$/, '')

/** A positive whole number, or undefined. */
const size = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined)

export class OpenAICompatibleProvider extends LMStudioProvider {
  protected override readonly label = 'OpenAI compatible server'
  protected override readonly defaultBaseURL = OPENAI_COMPATIBLE_URL

  protected override headers(config: Pick<LLMConfig, 'apiKey'>): Record<string, string> {
    return auth(apiKeyOf(config))
  }

  protected override errorText(text: string, config: Pick<LLMConfig, 'apiKey'>): string {
    return redact(text, apiKeyOf(config)).slice(0, 2000)
  }

  protected override httpError(status: number, text: string): Error {
    if (status === 401 || status === 403) {
      return new Error(
        `The ${this.label} refused the request (${status}). It needs an API key: set LOCALCODE_API_KEY, or "apiKey" under "llm" in config.json.`,
      )
    }
    return super.httpError(status, text)
  }

  /**
   * The context window, as far as the server tells: vLLM and some others list it with the model
   * in /v1/models (max_model_len, context_length), llama.cpp's server in /props (n_ctx).
   */
  override async contextLength(model: string, baseURL?: string, apiKey?: string): Promise<number | null> {
    const headers = auth(apiKeyOf({ apiKey }))
    try {
      const res = await fetch(`${base(baseURL)}/models`, { headers, signal: AbortSignal.timeout(3000) })
      if (res.ok) {
        const json = (await res.json()) as { data?: Array<Record<string, unknown>> }
        const entry = (json.data ?? []).find((m) => m?.id === model)
        const n = size(entry?.max_model_len) ?? size(entry?.context_length) ?? size(entry?.context_window)
        if (n) return n
      }
    } catch { /* try the next place */ }
    try {
      const res = await fetch(`${base(baseURL).replace(/\/v1$/, '')}/props`, { headers, signal: AbortSignal.timeout(3000) })
      if (!res.ok) return null
      const json = (await res.json()) as { default_generation_settings?: { n_ctx?: unknown }; n_ctx?: unknown }
      return size(json.default_generation_settings?.n_ctx) ?? size(json.n_ctx) ?? null
    } catch {
      return null
    }
  }

  /**
   * These servers do not say whether a model can call tools, so the answer is yes and the
   * router's one small test call decides (a server without tool support refuses or ignores it).
   */
  override async supportsTools(_model?: string, _baseURL?: string): Promise<boolean> {
    return true
  }

  override async checkHealth(baseURL?: string, apiKey?: string): Promise<boolean> {
    try {
      const res = await fetch(`${base(baseURL)}/models`, { headers: auth(apiKeyOf({ apiKey })), signal: AbortSignal.timeout(2000) })
      return res.ok
    } catch {
      return false
    }
  }

  override async listModels(baseURL?: string, apiKey?: string): Promise<string[]> {
    try {
      const res = await fetch(`${base(baseURL)}/models`, { headers: auth(apiKeyOf({ apiKey })), signal: AbortSignal.timeout(3000) })
      if (!res.ok) return []
      const json = (await res.json()) as { data?: Array<{ id?: unknown }> }
      return (json.data ?? []).map((m) => m?.id).filter((id): id is string => typeof id === 'string' && id !== '')
    } catch {
      return []
    }
  }
}
