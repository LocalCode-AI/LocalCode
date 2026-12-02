import { Message, LLMConfig, StreamResult, ToolSchema } from '../shared/types'
import { OllamaProvider } from './providers/OllamaProvider'
import { LMStudioProvider } from './providers/LMStudioProvider'
import { OpenAICompatibleProvider } from './providers/OpenAICompatibleProvider'
import { resolveThinking, type ThinkingSupport } from './thinking'

export { DEFAULT_URLS, providerLabel, unreachableHelp } from './providerInfo'

const ollama   = new OllamaProvider()
const lmstudio = new LMStudioProvider()
const openaiCompatible = new OpenAICompatibleProvider()
const toolSupport = new Map<string, Promise<boolean>>()
/** The last context window each model reported, for callers that must not wait on the server. */
const knownContext = new Map<string, number>()
/** Whether native tool calling works, once supportsTools() has found out (or the server said no). */
const knownTools = new Map<string, boolean>()
const modelKey = (c: LLMConfig) => `${c.provider}|${c.baseURL ?? ''}|${c.model}`
/** What each model understands of thinking on or off, once asked (see thinkingSupport). */
const thinking = new Map<string, Promise<ThinkingSupport | null>>()
const knownThinking = new Map<string, ThinkingSupport | null>()

export class LLMRouter {
  static async stream(
    messages: Message[],
    config: LLMConfig,
    onToken: (token: string) => void,
    /** Aborting it cancels the request on the server too. */
    signal?: AbortSignal,
    /** Offered through the native tool API; omit for text mode. */
    tools?: ToolSchema[],
    onToolDelta?: (text: string) => void,
  ): Promise<StreamResult> {
    // Thinking on, off or a level: only in the way this server understands for this model.
    const extra = config.thinking && config.thinking !== 'auto' ? await LLMRouter.thinkingParams(config) : undefined
    switch (config.provider) {
      case 'ollama':
        return ollama.stream(messages, config, onToken, signal, tools, onToolDelta, extra)
      case 'lmstudio':
        return lmstudio.stream(messages, config, onToken, signal, tools, onToolDelta, extra)
      case 'openai-compatible':
        return openaiCompatible.stream(messages, config, onToken, signal, tools, onToolDelta, extra)
      default:
        throw new Error(`Unknown provider: ${config.provider}. Use "ollama", "lmstudio" or "openai-compatible".`)
    }
  }

  /** The request fields for the config's thinking setting; none for auto or when the model would not understand them. */
  private static async thinkingParams(config: LLMConfig): Promise<Record<string, unknown> | undefined> {
    const support = await LLMRouter.thinkingSupport(config)
    const value = resolveThinking(config.thinking, support)
    return value && support ? support.params(value) : undefined
  }

  /**
   * Whether the model can be told to think or not, and how (llm/thinking.ts). Asked once per
   * model and process; a server that did not answer is asked again next time.
   */
  static thinkingSupport(config: LLMConfig): Promise<ThinkingSupport | null> {
    const key = modelKey(config)
    let known = thinking.get(key)
    if (!known) {
      const ask = config.provider === 'ollama' ? ollama.thinkingSupport(config.model, config.baseURL)
        : config.provider === 'lmstudio' ? lmstudio.thinkingSupport(config.model, config.baseURL)
        : config.provider === 'openai-compatible' ? openaiCompatible.thinkingSupport(config.model, config.baseURL, config.apiKey)
        : Promise.resolve(null)
      known = ask.then(
        (s) => (knownThinking.set(key, s), s),
        () => (thinking.delete(key), null),
      )
      thinking.set(key, known)
    }
    return known
  }

  /** What thinkingSupport() found for this model, without asking; undefined until it has. */
  static knownThinkingSupport(config: LLMConfig): ThinkingSupport | null | undefined {
    return knownThinking.get(modelKey(config))
  }

  /** The model's context window in tokens, or null if the server won't say. */
  static async contextLength(config: LLMConfig): Promise<number | null> {
    let n: number | null
    switch (config.provider) {
      case 'ollama':
        n = await ollama.contextLength(config.model, config.baseURL)
        break
      case 'lmstudio':
        n = await lmstudio.contextLength(config.model, config.baseURL)
        break
      case 'openai-compatible':
        n = await openaiCompatible.contextLength(config.model, config.baseURL, config.apiKey)
        break
      default:
        return null
    }
    if (n) knownContext.set(modelKey(config), n)
    return n
  }

  /** The window contextLength() last found for this model, without asking the server again. */
  static knownContextLength(config: LLMConfig): number | null {
    return knownContext.get(modelKey(config)) ?? null
  }

  /**
   * Whether native tool calling really works for this model. The server's
   * capability flag is not enough: a custom prompt template (seen in LM
   * Studio) can drop the tool definitions, and the model never sees them.
   * So a model that claims support gets one tiny test call. Checked once per
   * model and process; concurrent callers share the same check.
   */
  static supportsTools(config: LLMConfig): Promise<boolean> {
    const key = `${config.provider}|${config.baseURL ?? ''}|${config.model}`
    let known = toolSupport.get(key)
    if (!known) {
      known = (async () => {
        const claims =
          config.provider === 'ollama' ? await ollama.supportsTools(config.model, config.baseURL)
          : config.provider === 'lmstudio' ? await lmstudio.supportsTools(config.model, config.baseURL)
          : config.provider === 'openai-compatible' ? await openaiCompatible.supportsTools(config.model, config.baseURL)
          : false
        return claims && (await LLMRouter.probeTools(config))
      })()
      known.then((v) => { knownTools.set(key, v) }, () => {})
      toolSupport.set(key, known)
    }
    return known
  }

  /** One short request offering a "ping" tool: does the model call it? */
  private static async probeTools(config: LLMConfig): Promise<boolean> {
    try {
      const result = await LLMRouter.stream(
        [{ role: 'user', content: 'Call the ping tool now. Do not answer with text.' }],
        { ...config, maxTokens: 512, temperature: 0 },
        () => {},
        AbortSignal.timeout(30_000),
        [{ name: 'ping', description: 'Check that tool calling works.', parameters: { type: 'object', properties: {}, required: [] } }],
      )
      return !!result.toolCalls?.some((c) => c.name === 'ping')
    } catch {
      return false
    }
  }

  /** What supportsTools() found for this model, without asking; null until it has. */
  static knownToolSupport(config: LLMConfig): boolean | null {
    return knownTools.get(modelKey(config)) ?? null
  }

  /** Remember that the server rejected native tools for this model. */
  static markNoTools(config: LLMConfig): void {
    knownTools.set(modelKey(config), false)
    toolSupport.set(`${config.provider}|${config.baseURL ?? ''}|${config.model}`, Promise.resolve(false))
  }

  /** The LLM settings for a mode: plan/debug may name their own model. */
  static forMode(config: LLMConfig, mode: string): LLMConfig {
    const override = config.modeModels?.[mode as 'plan' | 'debug']
    return override ? { ...config, model: override } : config
  }

  /** The models the configured server offers; empty when it does not answer. */
  static listModels(config: Pick<LLMConfig, 'provider' | 'baseURL' | 'apiKey'>): Promise<string[]> {
    switch (config.provider) {
      case 'ollama': return ollama.listModels(config.baseURL)
      case 'openai-compatible': return openaiCompatible.listModels(config.baseURL, config.apiKey)
      default: return lmstudio.listModels(config.baseURL)
    }
  }

  /** Whether the configured server answers. */
  static checkHealth(config: Pick<LLMConfig, 'provider' | 'baseURL' | 'apiKey'>): Promise<boolean> {
    switch (config.provider) {
      case 'ollama': return ollama.checkHealth(config.baseURL)
      case 'openai-compatible': return openaiCompatible.checkHealth(config.baseURL, config.apiKey)
      default: return lmstudio.checkHealth(config.baseURL)
    }
  }

  static getOllamaProvider():   OllamaProvider   { return ollama }
  static getLMStudioProvider(): LMStudioProvider { return lmstudio }
  static getOpenAICompatibleProvider(): OpenAICompatibleProvider { return openaiCompatible }
}
