// How LocalCode's tools look to an ACP client: the kind picks the icon, the
// title is the same "verb target" the TUI shows.

import { describeTool } from '../shared/toolText'

export type AcpToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other'

const KINDS: Record<string, AcpToolKind> = {
  read_file: 'read',
  list_files: 'read',
  lsp_hover: 'read',
  lsp_definition: 'read',
  write_file: 'edit',
  append_file: 'edit',
  edit_file: 'edit',
  create_dir: 'edit',
  copy_file: 'edit',
  delete_file: 'delete',
  move_file: 'move',
  find_files: 'search',
  search_files: 'search',
  web_search: 'search',
  run_shell: 'execute',
  shell_output: 'read',
  shell_stop: 'execute',
  run_tests: 'execute',
  lsp_check: 'execute',
  git_status: 'execute',
  git_diff: 'execute',
  git_log: 'execute',
  git_commit: 'execute',
  git_branch: 'execute',
  git_stash: 'execute',
  web_fetch: 'fetch',
  use_skill: 'read',
  agents_list: 'read',
  agent_read: 'read',
  agent_send: 'other',
  agent_start: 'execute',
  http_request: 'fetch',
  todo_write: 'think',
  // Starts a subagent: its own steps follow with _meta.localcode.parent.
  task: 'think',
  // A coordinator's threads (agent/threads.ts).
  threads_start: 'think',
  threads_status: 'read',
  thread_result: 'read',
  thread_send: 'other',
}

export function acpToolKind(tool: string): AcpToolKind {
  return KINDS[tool] ?? 'other'
}

/** `cwd` is the session's folder: paths inside it read relative to it. */
export function acpToolTitle(tool: string, args: Record<string, unknown>, cwd?: string): string {
  const [verb, target] = describeTool(tool, args ?? {}, cwd)
  return target ? `${verb} ${target}` : verb
}
