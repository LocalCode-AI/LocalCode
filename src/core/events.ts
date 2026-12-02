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
  // queued: the message waited for an earlier turn, so a client has not shown it yet. late: it was
  // a steer the turn ended before, so it runs as a turn of its own that no session/prompt asked for.
  // goal: the chat's goal (/goal) started this turn on its own; no client asked for it.
  | { kind: 'user'; text: string; from?: string; attachments?: string[]; queued?: true; late?: true; goal?: true }
  // A message you sent into the running turn: the model got it before its next step.
  | { kind: 'steer'; text: string }
  | { kind: 'text'; delta: string }
  | { kind: 'thought'; delta: string }
  // parent: a subagent's step, the id of the task call that started it (agent/subagents.ts).
  | { kind: 'tool_call'; id: string; tool: string; args: Record<string, unknown>; parent?: string }
  | { kind: 'tool_output'; id: string; chunk: string; parent?: string }
  | { kind: 'tool_result'; id: string; success: boolean; output: string; error?: string; diff?: DiffInfo; parent?: string }
  // once: only Allow and Deny are offered. from: a foreign agent asks, outside this chat's turns.
  | { kind: 'permission'; id: string; tool: string; args: Record<string, unknown>; reason: string; dangerous: boolean; diff?: DiffInfo; once?: true; from?: string
      /** An allow rule the card may offer ("Always allow npm test"): answering 'rule' stores it. */
      rule?: string
      /** A subagent's step: the task call it belongs to, and the subagent's name. */
      parent?: string; subagent?: string }
  | { kind: 'usage'; contextTokens: number }
  | { kind: 'notice'; text: string }
  | { kind: 'mode'; mode: ChatMode }
  // at: when the turn ended; inputTokens: the prompt tokens the server read; model: the model that ran.
  // Turns from before /usage have none of the three (core/usage.ts).
  | { kind: 'done'; stopReason: StopReason; response: string; tokenCount?: number; tokensPerSec?: number; durationMs?: number
      at?: number; inputTokens?: number; model?: string }
  | { kind: 'error'; message: string; code?: ErrorCode }
  // The model's to-do list (todo_write), whole each time: the latest one is the chat's list.
  | { kind: 'plan'; entries: PlanEntry[] }
export interface PlanEntry { content: string; status: 'pending' | 'in_progress' | 'completed' }
/**
 * A message waiting for its turn (prompt), or sent into the running one and not seen by the model yet (steer).
 * late: a steer the turn ended before, waiting as a message of its own; no session/prompt waits for it.
 */
export interface QueuedItem { id: string; text: string; kind: 'prompt' | 'steer'; from?: string; late?: true }
/** paused: a stop left these waiting; they run again only when resumed. */
export interface QueueState { paused: boolean; items: QueuedItem[] }
/** always: trust the folder; rule: store the permission event's rule. */
export type PermissionChoice = 'allow' | 'always' | 'rule' | 'deny'
