// todo_write: the model keeps a visible to-do list for a task and ticks it off.
// It only changes the chat's state (no files, no commands), so it never asks
// for permission. The list is the whole list every time: the latest call wins.

import type { ToolResult } from '../../shared/types'

export type TodoStatus = 'pending' | 'in_progress' | 'completed'
export interface TodoItem { content: string; status: TodoStatus }

/** More is no longer a checklist, and keeps a runaway model from filling the screen. */
export const MAX_TODOS = 50
/** One line in the TUI, a short row in the app. */
export const MAX_TODO_CHARS = 200

const STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed']
// Small models drift from the schema's words; these mean the same.
const ALIASES: Record<string, TodoStatus> = {
  todo: 'pending', open: 'pending', not_started: 'pending',
  inprogress: 'in_progress', in_progress: 'in_progress', active: 'in_progress', doing: 'in_progress', running: 'in_progress', started: 'in_progress',
  done: 'completed', complete: 'completed', finished: 'completed',
}

function statusOf(raw: unknown): TodoStatus | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if ((STATUSES as readonly string[]).includes(s)) return s as TodoStatus
  return ALIASES[s] ?? null
}

/** One line of plain text: control characters (terminal escapes) out, white space folded, length capped. */
function cleanText(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const t = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > MAX_TODO_CHARS ? t.slice(0, MAX_TODO_CHARS - 1).trimEnd() + '…' : t
}

export type ParsedTodos = { ok: true; todos: TodoItem[] } | { ok: false; error: string }

/** The list a call sends, checked; the error tells the model how to fix it. */
export function parseTodos(raw: unknown): ParsedTodos {
  let list = raw
  // Some models send the array as a JSON string.
  if (typeof list === 'string') {
    try { list = JSON.parse(list) } catch { return { ok: false, error: '"todos" must be an array of {"content", "status"} objects.' } }
  }
  if (!Array.isArray(list)) return { ok: false, error: '"todos" must be an array of {"content", "status"} objects.' }
  if (list.length > MAX_TODOS) return { ok: false, error: `At most ${MAX_TODOS} to-dos. Merge small steps into bigger ones.` }
  const todos: TodoItem[] = []
  for (const [i, item] of list.entries()) {
    if (!item || typeof item !== 'object') return { ok: false, error: `To-do ${i + 1} is not an object with "content" and "status".` }
    const rec = item as Record<string, unknown>
    const text = typeof rec.content === 'string' ? rec.content : typeof rec.text === 'string' ? rec.text : ''
    const content = cleanText(text)
    if (!content) return { ok: false, error: `To-do ${i + 1} has no "content".` }
    const status = rec.status === undefined ? 'pending' : statusOf(rec.status)
    if (!status) return { ok: false, error: `To-do ${i + 1} has an unknown status "${String(rec.status)}". Use pending, in_progress or completed.` }
    todos.push({ content, status })
  }
  if (todos.filter((t) => t.status === 'in_progress').length > 1) {
    return { ok: false, error: 'Only one to-do can be in_progress at a time. Mark the others pending or completed.' }
  }
  return { ok: true, todos }
}

const MARK: Record<TodoStatus, string> = { pending: '[ ]', in_progress: '[>]', completed: '[x]' }

/** How many are done, for a header such as "2 of 5". */
export function todoProgress(todos: TodoItem[]): { done: number; total: number } {
  return { done: todos.filter((t) => t.status === 'completed').length, total: todos.length }
}

/** The list as the model reads it back. */
export function formatTodos(todos: TodoItem[]): string {
  if (!todos.length) return 'The to-do list is now empty.'
  const { done, total } = todoProgress(todos)
  const head = done === total ? `All ${total} to-dos are done.` : `Updated the to-do list (${done} of ${total} done):`
  const lines = todos.map((t) => `${MARK[t.status]} ${t.content}`)
  const tail = done === total ? [] : ['Keep it current: mark a step in_progress before you start it and completed as soon as it is done.']
  return [head, ...lines, ...tail].join('\n')
}

export function todoWriteTool(args: Record<string, unknown>): ToolResult {
  const parsed = parseTodos(args.todos)
  if (!parsed.ok) return { success: false, output: '', error: parsed.error }
  return { success: true, output: formatTodos(parsed.todos) }
}
