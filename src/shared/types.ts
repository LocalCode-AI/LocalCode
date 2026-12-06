export type LLMProvider = 'ollama' | 'lmstudio' | 'openai-compatible'

export interface LLMConfig {
  provider: LLMProvider
  model: string
  baseURL?: string
  /**
   * More servers of the same kind (llm/pool.ts): a request goes to one that has the model and the
   * least to do, and a server that is off is left out. Hostnames like mac-mini.local work too.
   */
  servers?: string[]
  /** openai-compatible only, sent as a bearer token; LOCALCODE_API_KEY wins. Never shown. */
  apiKey?: string
  temperature?: number
  maxTokens?: number
  /**
   * How tools reach the model: 'native' uses the server's tool API, 'text'
   * describes them in the prompt and parses JSON from the answer, 'auto'
   * (default) picks native when the model supports it.
   */
  toolMode?: 'auto' | 'native' | 'text'
  /** Model to use in plan / debug mode instead of `model` (build mode). */
  modeModels?: Partial<Record<'plan' | 'debug', string>>
  /**
   * Reasoning models: think or not (or how much). 'auto' (default) leaves it to
   * the server. The default for new chats; each chat can change its own.
   */
  thinking?: import('../llm/thinking').ThinkingSetting
}

/** What one streamed completion returns. */
export interface StreamResult {
  response: string
  /** Prompt + completion tokens of this request — the context in use. */
  totalTokens?: number
  /** Tokens the model generated in this request. */
  completionTokens?: number
  /** The answer was cut off at the max-tokens limit. */
  truncated?: boolean
  /** Calls made through the native tool API (when tools were offered). */
  toolCalls?: NativeToolCall[]
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  images?: string[]   // base64-encoded images for multimodal models
  /** Assistant message: tool calls made through the native tool API. */
  tool_calls?: NativeToolCall[]
  /** Tool message: which call this is the result of. */
  tool_call_id?: string
}

/** A tool call as the native (OpenAI-style) tool API returns it. */
export interface NativeToolCall {
  id: string
  name: string
  /** JSON text, exactly as the model produced it. */
  arguments: string
}

/** A tool offered through the native tool API. */
export interface ToolSchema {
  name: string
  description: string
  /** JSON Schema of the arguments object. */
  parameters: Record<string, unknown>
}

export interface Attachment {
  path: string
  name: string
  type: 'image' | 'file'
  data: string        // base64 for images, text content for files
  mimeType?: string
}

export interface ToolCall {
  tool: string
  arguments: Record<string, unknown>
}

export interface ToolResult {
  success: boolean
  output: string
  error?: string
  images?: string[]   // base64 screenshots / images returned by a tool
  meta?: {
    diffPath?: string
    diffOld?: string[]
    diffNew?: string[]
    diffStartLine?: number
    diffContextBefore?: string[]
    diffContextAfter?: string[]
    diffIsNew?: boolean   // true when the file was created (not updated)
  }
}

export interface AppConfig {
  llm: LLMConfig
  /** The terminal's colours: dark, light, contrast or one of yours from ~/.localcode/themes (/theme). */
  theme: string
  fontSize: number
  shell: string
  workspaceDir: string
  trustedPaths: string[]   // paths where write ops are auto-approved (+ all subpaths)
  disabledPlugins: string[]
  skills?: { disabled?: string[] }
  debugMode?: boolean
  /** Terminal UI. Unset means on. */
  ui?: {
    /** Hover fades, glows, the shimmer while thinking, smooth scrolling. */
    animations?: boolean
    /** Mouse: hover, clicks and drag-to-copy. Off leaves the mouse to the terminal. */
    mouse?: boolean
    /** Terminal bell when a task is done or a permission question waits. */
    bell?: boolean
    /** Vim keys in the prompt (normal and insert mode). Off unless turned on. */
    vimMode?: boolean
  }
  /**
   * The line under the prompt: false turns it off, a command (your own, from
   * this file only) replaces the built-in one with its first line of output.
   */
  statusLine?: boolean | { enabled?: boolean; type?: 'command'; command?: string; timeoutMs?: number }
  /** Discord status ("Rich Presence"). Off unless turned on. */
  discord?: { enabled?: boolean }
  /** Look for a new version at start. Unset means on. */
  updates?: { check?: boolean }
  /** Chats on the agent hub, so other agents on this computer can message them. Unset means on. */
  hub?: { enabled?: boolean }
  /** Other coding agents LocalCode can start over ACP (agent_start), by name: replaces the built-in command. */
  agents?: { commands?: Record<string, { command: string; args?: string[] }> }
  /** Language servers for lsp_hover / lsp_definition. */
  lsp?: {
    /** Install a missing language server on first use. Unset means on. */
    autoInstall?: boolean
  }
  /** The conversation the model sees. */
  context?: {
    /** Summarize it before the next prompt once the context window is nearly full. Unset means on. */
    autoCompact?: boolean
  }
  /** Threads of a coordinator chat (src/agent/threads.ts). */
  threads?: {
    /** LocalCode threads that run at once. Default 1: a local model serves one request at a time. */
    parallel?: number
  }
  /** MCP servers whose tools the agent gets, by name (Claude Code's format: command/args/env or url/headers). */
  mcpServers?: Record<string, unknown>
  /** How LocalCode uses MCP servers. */
  mcp?: {
    /** Servers turned off (user:<name> or project:<folder>:<name>). */
    disabled?: string[]
    /** Project servers allowed to start, by fingerprint of their config. */
    approved?: string[]
    /** Most MCP tools offered to the model at once (small models get lost in long lists). Default 25. */
    maxTools?: number
    /** How long one tool call may take, in seconds. Default 300. */
    toolTimeoutSec?: number
  }
  security: {
    /**
     * Not read: dangerous commands always ask. A permission rule naming one
     * exactly (permissions.allow) lets it run without asking.
     */
    allowDangerousCommands: boolean
    requireConfirmation: string[]
  }
  /** Permission rules: deny, then ask, then allow, by tool and command (security/permissionRules). */
  permissions?: { allow?: string[]; ask?: string[]; deny?: string[] }
  /** Dictation through your own Whisper server (src/voice). Off until `url` is set. */
  voice?: {
    /** The server, OpenAI compatible (/v1/audio/transcriptions). */
    url?: string
    /** The model name the server knows. Default whisper-1. */
    model?: string
    /** auto, de or en. */
    language?: string
  }
}

/** One step of a subagent, as its task step shows it. */
export interface SubStep {
  toolCall: ToolCall
  /** Set once it finished; the output is cut short (the row shows a summary). */
  result?: ToolResult
}

export interface AgentMessage {
  id: string
  type: 'thinking' | 'text' | 'command' | 'tool_call' | 'tool_result' | 'error' | 'done' | 'debug'
  content: string
  commandTitle?: string
  toolCall?: ToolCall
  toolResult?: ToolResult
  timestamp: number
  tokenCount?: number
  durationMs?: number
  /** Generation speed of the answer, in tokens per second. */
  tokensPerSec?: number
  /** A turn's end: the prompt tokens the server read and the model that ran, for /usage. */
  inputTokens?: number
  model?: string
  /** Your message: the key of where it began, for /rewind (this run of the app only). */
  turn?: string
  /** A task step (agent/subagents.ts): the subagent's own steps, in order. */
  subSteps?: SubStep[]
  debugInfo?: {
    iteration?: number
    tokens?: number
    elapsed?: number
    tool?: string
    success?: boolean
  }
}
