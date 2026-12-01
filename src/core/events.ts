export type ChatMode = 'build' | 'plan' | 'debug'
export type StopReason = 'end_turn' | 'cancelled' | 'error'
/** isNew: the change creates the file. */
export interface DiffInfo { path: string; oldText: string; newText: string; isNew?: boolean }
export type ErrorCode = 'provider_unreachable' | 'model_not_found' | 'stream_stalled'
export type ChatEvent =
  | { kind: 'user'; text: string; from?: string; attachments?: string[] }
  | { kind: 'text'; delta: string }
  | { kind: 'thought'; delta: string }
  | { kind: 'tool_call'; id: string; tool: string; args: Record<string, unknown> }
  | { kind: 'tool_output'; id: string; chunk: string }
  | { kind: 'tool_result'; id: string; success: boolean; output: string; error?: string; diff?: DiffInfo }
  // once: only Allow and Deny are offered. from: a foreign agent asks, outside this chat's turns.
  | { kind: 'permission'; id: string; tool: string; args: Record<string, unknown>; reason: string; dangerous: boolean; diff?: DiffInfo; once?: true; from?: string }
  | { kind: 'usage'; contextTokens: number }
  | { kind: 'notice'; text: string }
  | { kind: 'mode'; mode: ChatMode }
  | { kind: 'done'; stopReason: StopReason; response: string; tokenCount?: number; tokensPerSec?: number; durationMs?: number }
  | { kind: 'error'; message: string; code?: ErrorCode }
export type PermissionChoice = 'allow' | 'always' | 'deny'
