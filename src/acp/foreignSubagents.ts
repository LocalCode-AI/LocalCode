// Subagents of other agents, drawn like LocalCode's own. Claude Code's ACP adapter marks each step a
// subagent takes with `_meta.claudeCode.parentToolUseId`, the id of the Agent (or Task) call that
// started it. LocalCode's own subagents say the same with `_meta.localcode.parent` on a step and
// `_meta.localcode.subagent` on the call; the desktop app draws those as a branch under the call.
// So each update is given LocalCode's marks, and the subagent's own words (its thinking and its
// messages to the main agent) stay off the main thread: its report arrives as the call's result.

export type Update = { sessionUpdate: string; [key: string]: unknown }

/** Claude Code's tools that start a subagent. */
const STARTS_SUBAGENT = new Set(['Agent', 'Task'])
const NAME_MAX = 40

const record = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {})

function subagentName(input: unknown): string {
  const i = record(input)
  const raw = typeof i.subagent_type === 'string' && i.subagent_type.trim() ? i.subagent_type : 'subagent'
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX) || 'subagent'
}

/**
 * The update with LocalCode's subagent marks, or null when it belongs on the subagent's own branch
 * only. `names` keeps each started subagent's name by its call, for the steps it takes later.
 */
export function markSubagents(u: Update, names: Map<string, string>): Update | null {
  const meta = record(u._meta)
  const claude = record(meta.claudeCode)
  const parent = typeof claude.parentToolUseId === 'string' && claude.parentToolUseId ? claude.parentToolUseId : null
  const isTool = u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update'
  if (parent && !isTool) {
    // A subagent's text and thinking: its report comes back as the result of its call.
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') return null
    return u
  }
  if (!isTool) return u
  const toolName = typeof claude.toolName === 'string' ? claude.toolName : ''
  const starts = u.sessionUpdate === 'tool_call' && STARTS_SUBAGENT.has(toolName) && !parent
  if (!parent && !starts) return u
  const localcode = { ...record(meta.localcode) }
  if (parent && parent !== u.toolCallId) localcode.parent = parent
  if (starts && typeof u.toolCallId === 'string') {
    localcode.subagent = subagentName(u.rawInput)
    names.set(u.toolCallId, localcode.subagent)
    // A long chat starts many; the oldest names go first.
    if (names.size > 500) names.delete(names.keys().next().value!)
  } else if (parent) {
    localcode.subagent = names.get(parent) ?? 'subagent'
  }
  return { ...u, _meta: { ...meta, localcode } }
}
