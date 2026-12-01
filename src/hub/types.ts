// Shared shapes of the agent hub: the registry entries, deliveries and events
// that LocalCode sessions on one computer exchange.

export type AgentState = 'idle' | 'working' | 'blocked' | 'done'
export type AgentKind = 'localcode' | 'foreign'

export interface AgentInfo {
  /** 'a_' + 6 base36, unique per hub. */
  id: string
  /** Chat title, or folder name until there is one, or the foreign agent's name. */
  name: string
  kind: AgentKind
  cwd: string
  state: AgentState
  pid: number
  updatedAt: number
}

/**
 * A prompt handed to the agent's owner. The owner calls `complete(deliveryId, ...)`
 * when the turn that ran it ends; that releases the sender and answers its wait.
 */
export interface Delivery { deliveryId: string; agentId: string; text: string; from: string; hops: number }

/**
 * A permission a foreign agent asks for, put to the human of the chat that
 * started it. Only Allow and Deny: a foreign request is never "always" allowed.
 * `signal` aborts when nobody answered in time (the request is then denied).
 */
export interface PermissionAsk { agent: string; title: string; reason: string; signal?: AbortSignal }

/** How the turn that ran a delivery ended. */
export type Completion = { answer: string } | { error: string }

export type HubEvent = { type: 'agent_added' | 'agent_updated' | 'agent_removed'; agent: AgentInfo }

export const AGENT_STATES: readonly AgentState[] = ['idle', 'working', 'blocked', 'done']
export const AGENT_KINDS: readonly AgentKind[] = ['localcode', 'foreign']

/** Hub-specific JSON-RPC error codes (the generic ones are `RPC` in src/acp/rpc.ts). */
export const HUB_ERROR = {
  NOT_FOUND: -32001,
  BUSY: -32002,
  TIMEOUT: -32003,
  REFUSED: -32004,
} as const

/** Deliveries that already went through this many agent-to-agent forwards are refused. */
export const MAX_HOPS = 3

/** The sender name of the person at this computer, sending from the app. */
export const HUMAN_SENDER = 'you'

/** Longest sender name a delivery carries, and longest agent name. */
export const SENDER_MAX = 40

/**
 * A sender's name as one clean line: control characters (line breaks too) become
 * spaces, quotes go, white space collapses, at most 40 characters. The name ends
 * up in chats and in the model's prompt, so it must not be able to break out of
 * its line or its quotes there.
 */
export function cleanSender(name: string): string {
  const one = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/"/g, '').replace(/\s+/g, ' ').trim()
  return Array.from(one).slice(0, SENDER_MAX).join('').trim()
}

/** An error with a JSON-RPC code (a number) or a local code such as 'NO_HUB'. */
export class HubError extends Error {
  constructor(public readonly code: number | string, message: string, public readonly data?: unknown) {
    super(message)
    this.name = 'HubError'
  }
}
