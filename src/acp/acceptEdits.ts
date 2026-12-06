// "Accept edits" for one chat, as in Claude Code: file changes inside the chat's folder go through
// without the card; everything else asks as always (commands, the web, MCP tools, a dangerous step,
// a file outside the folder, and every step another agent asked for). Off by default, per chat,
// and only while the agent runs: it is a choice for this session, never stored.
//
//   _localcode/acceptEdits {sessionId, on?}   sets it (on: true or false) or reads it; answers {on}

import * as path from 'path'
import type { ChatEvent } from '../core/events'
import { allowsWithoutAsking } from '../automations/run'
import { isInside } from '../agent/worktree'

type PermissionEvent = Extract<ChatEvent, { kind: 'permission' }>

/** The paths a file tool names, as its arguments spell them. */
const PATH_ARGS = ['path', 'file_path', 'filePath', 'from', 'to', 'source', 'destination', 'target']

/** Whether a step is a file change that may go through in a chat with accept edits on. */
export function acceptsEdit(e: PermissionEvent, cwd: string): boolean {
  if (!cwd || e.dangerous || e.from !== undefined) return false
  if (!allowsWithoutAsking(['edit'], e)) return false
  const args = (e.args ?? {}) as Record<string, unknown>
  const paths = PATH_ARGS.map((k) => args[k]).filter((v): v is string => typeof v === 'string' && v.trim() !== '')
  if (!paths.length) return false
  return paths.every((p) => isInside(path.resolve(cwd, p), cwd))
}

export class AcceptEdits {
  private on = new Set<string>()
  set(sessionId: string, on: boolean): boolean {
    if (on) this.on.add(sessionId); else this.on.delete(sessionId)
    return on
  }
  has(sessionId: string): boolean { return this.on.has(sessionId) }
}
