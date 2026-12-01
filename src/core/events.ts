export type ChatMode = 'build' | 'plan' | 'debug'
export type StopReason = 'end_turn' | 'cancelled' | 'error'
import type { Hunk } from '../agent/hunks'
/**
 * isNew: the change creates the file. hunks: a permission's change in two or
 * more hunks; the answer may reject some of them (answerPermission's rejectHunks).
 */
export interface DiffInfo { path: string; oldText: string; newText: string; isNew?: boolean; hunks?: Hunk[] }
export type ErrorCode = 'provider_unreachable' | 'model_not_found' | 'stream_stalled'
export type ChatEvent =
  | { kind: 'user'; text: string; from?: string; attachments?: string[] }
  | { kind: 'text'; delta: string }
  | { kind: 'thought'; delta: string }
  | { kind: 'tool_call'; id: string; tool: string; args: Record<string, unknown> }
  | { kind: 'tool_output'; id: string; chunk: string }
  | { kind: 'tool_result'; id: string; success: boolean; output: string; error?: string; diff?: DiffInfo }
  // once: only Allow and Deny are offered. from: a foreign agent asks, outside this chat's turns.
  | { kind: 'permission'; id: string; tool: string; args: Record<string, unknown>; reason: string; dangerous: boolean; diff?: DiffInfo; once?: true; from?: string
      /** An allow rule the card may offer ("Always allow npm test"): answering 'rule' stores it. */
      rule?: string }
  | { kind: 'usage'; contextTokens: number }
  | { kind: 'notice'; text: string }
  | { kind: 'mode'; mode: ChatMode }
  | { kind: 'done'; stopReason: StopReason; response: string; tokenCount?: number; tokensPerSec?: number; durationMs?: number }
  | { kind: 'error'; message: string; code?: ErrorCode }
  // The model's to-do list (todo_write), whole each time: the latest one is the chat's list.
  | { kind: 'plan'; entries: PlanEntry[] }
export interface PlanEntry { content: string; status: 'pending' | 'in_progress' | 'completed' }
/** always: trust the folder; rule: store the permission event's rule. */
export type PermissionChoice = 'allow' | 'always' | 'rule' | 'deny'
