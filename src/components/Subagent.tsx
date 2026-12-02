import React from 'react'
import { Box, Text } from 'ink'
import type { AgentMessage, SubStep, ToolCall, ToolResult } from '../shared/types'
import { describeTool, summarizeOutput } from '../shared/toolText'
import { theme, ICON } from '../shared/theme'

// ── A subagent's branch on the thread ────────────────────────────────────────
//
//   ├─ agent   explore: find the port                 2 steps
//   │   ├─ read     config.ts                         1 line
//   │   └─ search   "port"                            running
//
// Once it is done the branch folds back into its row, and its report shows:
//
//   ├─ agent   explore: find the port               ✓ 2 steps
//   │   The port is 8080, set in config.ts line 1.

/** Steps shown while it runs; older ones fold into one row. */
export const SUB_ROWS = 6
/** Lines of the report shown once it is done. */
export const REPORT_LINES = 3
/** What a step keeps of its output: the row shows a summary. */
const KEEP_OUTPUT = 2000

export const isTaskStep = (m: AgentMessage) => m.type === 'tool_call' && m.toolCall?.tool === 'task'

/** "3 steps" */
export function stepCount(steps: readonly SubStep[] | undefined): string {
  const n = steps?.length ?? 0
  return `${n} ${n === 1 ? 'step' : 'steps'}`
}

/**
 * The messages with a subagent's step added to (or finished on) its task step.
 * A step of a task the transcript does not show is dropped.
 */
export function withSubStep(
  messages: AgentMessage[],
  e: { parent: ToolCall; kind: 'tool_call'; toolCall: ToolCall } | { parent: ToolCall; kind: 'tool_result'; toolCall: ToolCall; result: ToolResult },
): AgentMessage[] {
  let i = messages.length - 1
  while (i >= 0 && !(messages[i].type === 'tool_call' && messages[i].toolCall === e.parent)) i--
  if (i < 0) return messages
  const task = messages[i]
  const steps = task.subSteps ?? []
  let next: SubStep[]
  if (e.kind === 'tool_call') {
    next = [...steps, { toolCall: e.toolCall }]
  } else {
    const at = steps.map((s) => s.toolCall).lastIndexOf(e.toolCall)
    const result: ToolResult = { success: e.result.success, output: (e.result.output || '').slice(0, KEEP_OUTPUT), ...(e.result.error ? { error: e.result.error } : {}) }
    // A step refused before it ran was never announced: it comes in with its result.
    next = at < 0 ? [...steps, { toolCall: e.toolCall, result }] : steps.map((s, j) => (j === at ? { ...s, result } : s))
  }
  const out = messages.slice()
  out[i] = { ...task, subSteps: next }
  return out
}

/** The report's first lines, one row each. */
function reportLines(output: string): string[] {
  return output.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, REPORT_LINES)
}

/** Rows the body under a task step takes (for the transcript's height estimate). */
export function subagentRows(steps: readonly SubStep[] | undefined, result: ToolResult | undefined): number {
  if (result) return result.success ? reportLines(result.output || '').length : 0
  const n = steps?.length ?? 0
  return Math.min(n, SUB_ROWS) + (n > SUB_ROWS ? 1 : 0)
}

const VERB_W = 8

/** Under a task step: its steps while it runs, its report once it is done. */
export const SubagentBody: React.FC<{ steps: readonly SubStep[] | undefined; result: ToolResult | undefined }> = ({ steps = [], result }) => {
  if (result) {
    // A failure says why on the row's own error line.
    if (!result.success) return null
    return (
      <Box flexDirection="column">
        {reportLines(result.output || '').map((line, i) => (
          <Text key={i} color={theme.textMuted} wrap="truncate-end">{'   '}{line}</Text>
        ))}
      </Box>
    )
  }
  const shown = steps.slice(-SUB_ROWS)
  const hidden = steps.length - shown.length
  return (
    <Box flexDirection="column">
      {hidden > 0 && (
        <Text color={theme.textFaint} wrap="truncate-end">{'   '}{ICON.rail}  {hidden} earlier {hidden === 1 ? 'step' : 'steps'}</Text>
      )}
      {shown.map((s, i) => {
        const [verb, target] = describeTool(s.toolCall.tool, s.toolCall.arguments)
        const last = i === shown.length - 1
        const failed = s.result && !s.result.success
        const summary = !s.result ? 'running' : failed ? `${ICON.fail} ${firstLine(s.result.error || 'failed')}` : summarizeOutput(s.result.output || '')
        return (
          <Box key={i}>
            <Box flexShrink={0}>
              <Text color={theme.thread}>{'   '}{last ? '└─' : ICON.tool} </Text>
              <Text color={theme.textMuted}>{verb.padEnd(VERB_W)}</Text>
            </Box>
            <Box flexGrow={1} minWidth={0}>
              <Text color={theme.textDim} wrap="truncate-end">{target}</Text>
            </Box>
            <Box flexShrink={0} marginLeft={2}>
              <Text color={failed ? theme.error : theme.textFaint} wrap="truncate-end">{summary}</Text>
            </Box>
          </Box>
        )
      })}
    </Box>
  )
}

const firstLine = (s: string) => {
  const line = s.split('\n')[0]
  return line.length > 40 ? `${line.slice(0, 39)}${ICON.ellipsis}` : line
}
