// The model's view of the agent hub: agents_list, agent_read, agent_send, and
// agent_start for another coding agent.
// "Self" is the chat whose turn calls the tool, found through the `owner` (chat id)
// the runtime already carries, so the tool plumbing needs no new parameter.

import { statSync } from 'fs'
import { resolve } from 'path'
import type { ToolResult } from '../shared/types'
import { isForeignKind, startForeign, unknownKind, type ForeignKind } from './foreign'
import { Presence } from './presence'
import { HUB_ERROR, HubError } from './types'

export const HUB_TOOLS = new Set(['agents_list', 'agent_read', 'agent_send', 'agent_start'])

/** How long agent_send with `wait` holds on for the other agent's answer. */
export const SEND_WAIT_MS = 120_000

export interface HubToolOptions {
  presence?: Presence
  waitMs?: number
  signal?: AbortSignal
  /** The chat's folder: agent_start's `cwd` is relative to it. */
  cwd?: string
}

const fail = (error: string): ToolResult => ({ success: false, output: '', error })
const ok = (output: string): ToolResult => ({ success: true, output })

export async function runHubTool(
  tool: string,
  args: Record<string, unknown>,
  owner: string | undefined,
  opts: HubToolOptions = {},
): Promise<ToolResult> {
  const presence = opts.presence ?? Presence.get()
  if (!presence.enabled()) return fail('The agent hub is turned off.')
  try {
    switch (tool) {
      case 'agents_list': return await list(presence, owner)
      case 'agent_read': return await read(presence, String(args.id ?? ''))
      case 'agent_send': return await send(presence, owner, args, opts.waitMs ?? SEND_WAIT_MS, opts.signal)
      case 'agent_start': return await start(presence, owner, args, opts.cwd ?? process.cwd())
      default: return fail(`Unknown tool: ${tool}`)
    }
  } catch (e) {
    return fail(explain(e, opts.waitMs ?? SEND_WAIT_MS))
  }
}

async function list(presence: Presence, owner: string | undefined): Promise<ToolResult> {
  const agents = await presence.list()
  const key = owner ? presence.keyOfChat(owner) : undefined
  const self = key ? presence.agentId(key) : undefined
  if (agents.length === 0) return ok('No agents.')
  return ok(agents.map((a) => `${a.id}  ${a.name}  ${a.kind}  ${a.state}  ${a.cwd}${a.id === self ? '  (you)' : ''}`).join('\n'))
}

async function read(presence: Presence, id: string): Promise<ToolResult> {
  if (!id) return fail('id is required.')
  const r = await presence.read(id)
  // A failed turn leaves '' behind: nothing to read either way.
  return ok(r.answer ? r.answer : 'No answer yet.')
}

async function send(presence: Presence, owner: string | undefined, args: Record<string, unknown>, waitMs: number, signal?: AbortSignal): Promise<ToolResult> {
  const id = String(args.id ?? '')
  const text = String(args.text ?? '')
  if (!id) return fail('id is required.')
  if (!text.trim()) return fail('text is required.')
  const key = owner ? presence.keyOfChat(owner) : undefined
  if (!key) return fail('This chat is not on the agent hub.')
  if (presence.agentId(key) === id) return fail('You cannot send a message to yourself.')
  const r = await presence.send(key, id, text, args.wait === true ? waitMs : undefined, signal)
  if (args.wait === true) return ok(r.answer ?? 'No answer yet.')
  return ok('Sent.')
}

/** One line for a permission card: a folder name cannot add lines of its own. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')

/**
 * agent_start's arguments checked against the chat's folder `base`: the agent
 * and the folder to start it in, or why not. Checked before the human is asked,
 * so the card names only an agent and a folder that exist.
 */
export function checkStart(base: string, args: Record<string, unknown>): { kind: ForeignKind; cwd: string; reason: string } | { error: string } {
  const kind = String(args.agent ?? '')
  if (!isForeignKind(kind)) return { error: unknownKind(oneLine(kind)) }
  const cwd = resolve(base, typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : '.')
  let dir = false
  try { dir = statSync(cwd).isDirectory() } catch { /* missing */ }
  if (!dir) return { error: `No such folder: ${oneLine(cwd)}` }
  return { kind, cwd, reason: `Start ${kind} in ${oneLine(cwd)}` }
}

async function start(presence: Presence, owner: string | undefined, args: Record<string, unknown>, base: string): Promise<ToolResult> {
  const checked = checkStart(base, args)
  if ('error' in checked) return fail(checked.error)
  // Its permission requests go to the human of the chat that started it, by the
  // chat's key: that one stays when the TUI starts a new chat id.
  const key = owner ? presence.keyOfChat(owner) : undefined
  const agent = await startForeign(checked.kind, checked.cwd, { askPermission: (req) => presence.askOwner(key, req) }, { presence })
  return ok(agent.id)
}

function explain(e: unknown, waitMs: number): string {
  if (e instanceof HubError) {
    if (e.code === HUB_ERROR.TIMEOUT) return `No answer within ${Math.round(waitMs / 1000)} s.`
    if (e.code === HUB_ERROR.NOT_FOUND) return e.message.startsWith('Agent not found') ? e.message : `Agent not found: ${e.message}`
    return e.message
  }
  return e instanceof Error ? e.message : String(e)
}

// ── Approval ─────────────────────────────────────────────────────────────────
// agent_send asks the human once per chat and target. Remembered in memory only.

const approved = new Set<string>()
const approvalKey = (owner: string | undefined, id: string) => `${owner ?? ''}|${id}`

export const sendApproved = (owner: string | undefined, id: string) => approved.has(approvalKey(owner, id))
export const approveSend = (owner: string | undefined, id: string) => { approved.add(approvalKey(owner, id)) }

/** The name of an agent, for the permission card; its id when it is not on the hub. */
export async function agentName(id: string, presence: Presence = Presence.get()): Promise<string> {
  try {
    return (await presence.list()).find((a) => a.id === id)?.name ?? id
  } catch {
    return id
  }
}
