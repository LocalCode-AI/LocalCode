// How tool activity reads in the transcript: a short verb, its target, and a
// one-line summary of the result.

import { relative, isAbsolute } from 'path'

const nice = (p: unknown, base?: string) => nicePath(p, base)

/** A model-written text on one row: no line breaks or control characters, at most 80 characters. */
const oneLineText = (v: unknown) => {
  const t = String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > 80 ? `${t.slice(0, 79)}…` : t
}

/** A path as the user thinks of it: relative to the project (`base`, the TUI's cwd by default) when inside it. */
export function nicePath(p: unknown, base: string = process.cwd()): string {
  const s = String(p ?? '')
  if (!s) return '.'
  if (!isAbsolute(s)) return s.replace(/\\/g, '/')
  const rel = relative(base, s)
  return (rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : s).replace(/\\/g, '/')
}

/** What a tool call does, as a lowercase verb and its target; paths read relative to `base`. */
export function describeTool(tool: string, a: Record<string, unknown>, base?: string): [string, string] {
  const nicePath = (p: unknown) => nice(p, base)
  switch (tool) {
    // A background command starts and keeps running (agent/tools/background.ts).
    case 'run_shell': return [a.background === true || a.background === 'true' ? 'start' : 'run', String(a.command ?? '')]
    case 'shell_output': return ['output', String(a.id ?? '')]
    case 'shell_stop': return ['stop', String(a.id ?? '')]
    case 'read_file': return ['read', nicePath(a.path)]
    case 'write_file': return ['write', nicePath(a.path)]
    case 'append_file': return ['append', nicePath(a.path)]
    case 'edit_file': return ['edit', nicePath(a.path)]
    case 'delete_file': return ['delete', nicePath(a.path)]
    case 'move_file': return ['move', `${nicePath(a.from)} → ${nicePath(a.to)}`]
    case 'copy_file': return ['copy', `${nicePath(a.from)} → ${nicePath(a.to)}`]
    case 'create_dir': return ['mkdir', nicePath(a.path)]
    case 'list_files': return ['list', nicePath(a.path || '.')]
    case 'find_files': return ['find', String(a.pattern ?? '')]
    case 'search_files': return ['search', `"${String(a.pattern ?? '')}"`]
    case 'git_status': return ['git', 'status']
    case 'git_diff': return ['git', 'diff']
    case 'git_log': return ['git', 'log']
    case 'git_commit': return ['commit', `"${String(a.message ?? '')}"`]
    case 'git_branch': return ['git', `branch ${String(a.action || 'list')}${a.name ? ' ' + String(a.name) : ''}`]
    case 'git_stash': return ['git', `stash ${String(a.action || 'push')}`]
    case 'run_tests': return ['test', '']
    case 'web_search': return ['search', `web "${String(a.query ?? '')}"`]
    case 'agents_list': return ['agents', '']
    case 'agent_read': return ['read agent', String(a.id ?? '')]
    case 'agent_send': return ['send', String(a.id ?? '')]
    case 'agent_start': return ['start', String(a.agent ?? '')]
    // A foreign agent's permission request, shown in the chat that started it.
    case 'agent_permission': return [`${String(a.agent ?? 'agent')}:`, String(a.title ?? '')]
    case 'use_skill': return ['skill', String(a.name ?? '')]
    case 'todo_write': return ['todos', 'update the list']
    case 'task': return ['agent', `${String(a.agent || 'explore')}: ${oneLineText(a.description || a.prompt)}`]
    // A coordinator's threads (agent/threads.ts).
    case 'threads_start': return ['threads', `propose ${Array.isArray(a.threads) ? a.threads.length : 0}`]
    case 'threads_status': return ['threads', 'status']
    case 'thread_result': return ['read', `thread ${String(a.thread ?? '')}`]
    case 'thread_send': return ['send', `thread ${String(a.thread ?? '')}`]
    case 'web_fetch': return ['fetch', String(a.url ?? '')]
    case 'http_request': return [String(a.method || 'get').toLowerCase(), String(a.url ?? '')]
    case 'lsp_check': return ['check', nicePath(a.path || '.')]
    case 'lsp_hover': return ['hover', `${nicePath(a.path)}:${a.line}:${a.col}`]
    case 'lsp_definition': return ['define', `${nicePath(a.path)}:${a.line}:${a.col}`]
    // A project's MCP server asking to start, and the servers' tools (mcp__<server>__<tool>).
    case 'mcp_server': return ['start MCP server', String(a.server ?? '')]
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
      if (mcp) return [`${mcp[1]}:`, mcp[2]]
      return [tool.replace(/_/g, ' '), '']
    }
  }
}

/** One-line summary of a tool's output, for the right edge of its row. */
export function summarizeOutput(output: string): string {
  const lines = output.split('\n').filter((l) => l.trim())
  if (lines.length === 0) return 'no output'
  const hits = /^Results for "/.test(lines[0]) ? lines.filter((l) => /^\d+\. /.test(l)).length : 0
  if (hits) return `${hits} results`
  if (lines.length === 1) {
    const only = lines[0].trim()
    return isAbsolute(only) ? nicePath(only) : only
  }
  return `${lines.length} lines`
}
