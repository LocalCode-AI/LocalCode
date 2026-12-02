import { ToolCall, ToolResult } from '../../shared/types'
import { globalRegistry } from '../../plugins/registry.js'
import { runShell } from './shell'
import { jobs } from './background'
import { activateSkill } from '../../skills/skills'
import { runHubTool } from '../../hub/tools'
import { runThreadTool } from '../threads'
import {
  readFileTool, writeFileTool, appendFileTool, editFileTool,
  deleteFileTool, moveFileTool, copyFileTool, createDirTool,
  listFilesTool, findFilesTool, searchFilesTool,
} from './filesystem'
import { webFetchTool, httpRequestTool } from './network'
import { webSearchTool } from './webSearch'
import { lspCheckTool, lspHoverTool, lspDefinitionTool } from './lsp'
import { gitBranchTool, gitCommitTool, gitLogTool, gitStashTool, runTestsTool } from './git'
import { todoWriteTool } from './todo'
import { isMcpTool, mcp } from '../../mcp/manager'

/**
 * Run one tool call. `onOutput` streams the live output of long-running tools
 * (shell commands, test runs) to the UI while they work; an aborted `signal`
 * kills the commands they started.
 */
export async function executeTool(
  toolCall: ToolCall,
  cwd: string,
  onOutput?: (chunk: string) => void,
  /** Tags file changes for undo, and tells the hub tools which chat is calling (a chat id). */
  owner?: string,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const { tool, arguments: args } = toolCall
  try {
    switch (tool) {
      // ── Shell ─────────────────────────────────────────────────────────────────
      case 'run_shell':
        // "background": true starts it and returns at once (tools/background.ts); not once the task is stopped.
        if (args.background === true || args.background === 'true') {
          if (signal?.aborted) return { success: false, output: '', error: 'Command stopped: the task was cancelled.' }
          return jobs.start(String(args.command || ''), String(args.cwd || cwd), { owner })
        }
        return runShell(String(args.command || ''), String(args.cwd || cwd), onOutput, signal)
      case 'shell_output':
        return jobs.read(String(args.id || ''), owner)
      case 'shell_stop':
        return jobs.stopTool(String(args.id || ''), owner)

      // ── File system ───────────────────────────────────────────────────────────
      case 'read_file':
        return readFileTool(
          String(args.path || ''),
          cwd,
          args.start_line ? Number(args.start_line) : undefined,
          args.end_line   ? Number(args.end_line)   : undefined,
          args.format     ? String(args.format)      : undefined,
        )
      case 'write_file':
        return writeFileTool(String(args.path || ''), String(args.content || ''), cwd, owner)
      case 'append_file':
        return appendFileTool(String(args.path || ''), String(args.content || ''), cwd, owner)
      case 'edit_file':
        return editFileTool(String(args.path || ''), String(args.old || ''), String(args.new || ''), cwd, owner)
      case 'delete_file':
        return deleteFileTool(String(args.path || ''), cwd, Boolean(args.recursive), owner)
      case 'move_file':
        return moveFileTool(String(args.from || ''), String(args.to || ''), cwd, owner)
      case 'copy_file':
        return copyFileTool(String(args.from || ''), String(args.to || ''), cwd, owner)
      case 'create_dir':
        return createDirTool(String(args.path || ''), cwd)
      case 'list_files':
        return listFilesTool(String(args.path || '.'), cwd, Boolean(args.recursive))
      case 'find_files':
        return findFilesTool(String(args.pattern || ''), String(args.path || '.'), cwd)
      case 'search_files':
        return searchFilesTool(String(args.pattern || ''), String(args.path || '.'), cwd)

      // ── Git ───────────────────────────────────────────────────────────────────
      case 'git_status':
        return runShell('git status', cwd, undefined, signal)
      case 'git_diff':
        return runShell(args.staged ? 'git diff --staged' : 'git diff', cwd, undefined, signal)
      case 'git_log':
        return gitLogTool(args.limit, cwd, signal)
      case 'git_commit':
        return gitCommitTool(String(args.message || 'chore: update'), cwd, signal)
      case 'git_branch':
        return gitBranchTool(String(args.action || 'list'), String(args.name || ''), cwd)
      case 'git_stash':
        return gitStashTool(String(args.action || 'push'), String(args.message || ''), cwd)

      // ── Testing ───────────────────────────────────────────────────────────────
      case 'run_tests':
        return runTestsTool(cwd, onOutput, signal)

      // ── Network ───────────────────────────────────────────────────────────────
      case 'web_search':
        return webSearchTool(String(args.query || ''), Number(args.limit) || undefined)
      case 'web_fetch':
        return webFetchTool(String(args.url || ''), String(args.format || 'text'))
      case 'http_request':
        return httpRequestTool(
          String(args.method || 'GET'),
          String(args.url || ''),
          args.headers as Record<string, string> | undefined,
          args.body,
        )

      // ── Skills ────────────────────────────────────────────────────────────────
      case 'use_skill': {
        const r = activateSkill(String(args.name || ''), cwd)
        return r.ok ? { success: true, output: r.text } : { success: false, output: '', error: r.error }
      }

      // ── To-do list (the chat's state only) ────────────────────────────────────
      case 'todo_write':
        return todoWriteTool(args)

      // ── Other agents ──────────────────────────────────────────────────────────
      case 'agents_list':
      case 'agent_read':
      case 'agent_send':
      case 'agent_start':
        return runHubTool(tool, args, owner, { signal, cwd })

      // ── A coordinator's threads (agent/threads.ts) ────────────────────────────
      case 'threads_start':
      case 'threads_status':
      case 'thread_send':
      case 'thread_result':
        return runThreadTool(tool, args, owner)

      // ── LSP / Diagnostics ─────────────────────────────────────────────────────
      case 'lsp_check':
        return lspCheckTool(String(args.path || '.'), cwd)
      case 'lsp_hover':
        return lspHoverTool(String(args.path || ''), Number(args.line || 1), Number(args.col || 1), cwd)
      case 'lsp_definition':
        return lspDefinitionTool(String(args.path || ''), Number(args.line || 1), Number(args.col || 1), cwd)

      default: {
        // ── MCP servers' tools: mcp__<server>__<tool> ──────────────────────────
        if (isMcpTool(tool)) return mcp.call(tool, args, cwd, signal)
        const regTool = globalRegistry.getTool(tool)
        if (regTool) {
          const output = await globalRegistry.executeTool(tool, args)
          return { success: !output.startsWith('Error'), output }
        }
        return { success: false, output: '', error: `Unknown tool: ${tool}` }
      }
    }
  } catch (err) {
    return { success: false, output: '', error: String(err) }
  }
}
