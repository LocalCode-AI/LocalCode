import React from 'react'
import { Box, Text } from 'ink'
import type { AgentMessage, ToolCall, ToolResult } from '../shared/types'
import { parseTodos, todoProgress, type TodoItem, type TodoStatus } from '../agent/tools/todo'
import { theme } from '../shared/theme'

// The model's to-do list (todo_write) in the transcript: one entry per turn
// that ticks off in place, instead of a new list every time it changes.
//
//   ├─ todos    Add the setting                  1 of 3
//   │     ✓ Find the config loader
//   │     ■ Add the setting
//   │     □ Run the tests

/** A todo_write that went through: drawn as the list. A refused one stays a failed step. */
export const isTodoList = (m: AgentMessage): boolean =>
  m.type === 'tool_result' && m.toolCall?.tool === 'todo_write' && !!m.toolResult?.success

/** The entries of a list message (its call's arguments, checked the way the tool checked them). */
export function todosOf(m: AgentMessage): TodoItem[] {
  const parsed = parseTodos(m.toolCall?.arguments.todos)
  return parsed.ok ? parsed.todos : []
}

let seq = 0
const listId = () => `todo-${Date.now().toString(36)}-${++seq}`

/**
 * The messages with a new version of the list: the turn's list is updated
 * where it stands (it glows again, like a fresh entry); a turn without one
 * gets it at the end. A turn ends at its answer or at the next message.
 */
export function upsertTodoList(prev: AgentMessage[], toolCall: ToolCall, toolResult: ToolResult): AgentMessage[] {
  const now = Date.now()
  for (let i = prev.length - 1; i >= 0; i--) {
    const m = prev[i]
    if (m.type === 'done' || m.type === 'text') break
    if (isTodoList(m)) {
      const next = prev.slice()
      // A new id remounts the row, so it glows like a fresh entry.
      next[i] = { ...m, id: listId(), toolCall, toolResult, timestamp: now }
      return next
    }
  }
  return [...prev, { id: listId(), type: 'tool_result', content: '', toolCall, toolResult, timestamp: now }]
}

const GLYPH: Record<TodoStatus, string> = { pending: '□', in_progress: '■', completed: '✓' }
// Getters: the theme can change while the app runs (/theme).
const GLYPH_COLOR: Record<TodoStatus, string> = {
  get pending() { return theme.textFaint }, get in_progress() { return theme.primary }, get completed() { return theme.success },
}
// Done steps step back; the running one is the brightest line.
const TEXT_COLOR: Record<TodoStatus, string> = {
  get pending() { return theme.text }, get in_progress() { return theme.textBright }, get completed() { return theme.textDim },
}

/** The header's target: the step in progress, else the next open one. */
export function currentTodo(todos: TodoItem[]): string {
  return (todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status === 'pending'))?.content ?? ''
}

/** "2 of 5", or "all done". */
export function todoSummary(todos: TodoItem[]): string {
  const { done, total } = todoProgress(todos)
  if (!total) return 'empty'
  return done === total ? 'all done' : `${done} of ${total}`
}

/** The rows under the list's header. */
export const TodoRows: React.FC<{ todos: TodoItem[] }> = ({ todos }) => (
  <Box flexDirection="column">
    {todos.map((t, i) => (
      <Box key={i}>
        <Box flexShrink={0}>
          <Text color={GLYPH_COLOR[t.status]}>{'   '}{GLYPH[t.status]} </Text>
        </Box>
        <Box flexGrow={1} minWidth={0}>
          <Text color={TEXT_COLOR[t.status]} wrap="truncate-end">{t.content}</Text>
        </Box>
      </Box>
    ))}
  </Box>
)
