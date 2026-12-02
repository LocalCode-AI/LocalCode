// Subagents: the agent hands a self-contained part of a task (a wide search,
// reading many files, a summary) to a helper with a fresh context. The helper
// works with its own steps and returns only a short report, so the small
// context window of a local model is spent on what matters.
//
// Two are built in: "explore" (read-only tools) and "general" (the agent's
// tools, with the same permissions, rules and hooks). Your own are Markdown
// files in ~/.localcode/agents (yours, in every folder) and .localcode/agents
// (a project's, only once the folder is trusted), with a frontmatter:
//
//   ---
//   name: reviewer
//   description: Reviews a change for bugs and missing tests
//   tools: read_file, search_files, git_diff
//   model: qwen3-coder-30b
//   ---
//   The instructions the subagent follows.
//
// A subagent never starts another one, runs at most SUBAGENT_MAX_STEPS steps
// and SUBAGENT_TIMEOUT_MS long, and stops with the turn.

import * as fs from 'fs'
import * as path from 'path'
import { ConfigManager } from '../config/ConfigManager'
import { localcodeHome } from '../shared/home'
import { stripControl } from '../shared/utils'
import type { ToolSchema } from '../shared/types'
import { parseFrontmatter } from '../skills/skills'

/** The tool that starts a subagent. */
export const TASK_TOOL = 'task'

/** Steps (model replies) a subagent gets before it has to stop. */
export const SUBAGENT_MAX_STEPS = 25
/** How long a subagent may run, all steps together. */
export const SUBAGENT_TIMEOUT_MS = 10 * 60_000
/** The report the main agent gets back is cut to this many characters. */
export const SUBAGENT_REPORT_CHARS = 4000
/** The limits in force (tests lower them). */
export const subagentLimits = { maxSteps: SUBAGENT_MAX_STEPS, timeoutMs: SUBAGENT_TIMEOUT_MS }

/**
 * What "explore" may call: tools that only look. Not lsp_check and run_tests
 * (they run the project's own programs), not the hub's or a skill's tools.
 */
export const EXPLORE_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'list_files', 'find_files', 'search_files',
  'git_status', 'git_diff', 'git_log',
  'lsp_hover', 'lsp_definition',
  'web_search', 'web_fetch',
])

/** Never offered to a subagent: no nesting, and the to-do list is the chat's. */
const NEVER = new Set([TASK_TOOL, 'todo_write'])

export type SubagentSource = 'builtin' | 'user' | 'project'

export interface SubagentDef {
  name: string
  description: string
  /** The tools it may call; 'all' is every tool the main agent has (but no subagents). */
  tools: ReadonlySet<string> | 'all'
  /** A model of its own; used only when the server has it. */
  model?: string
  /** Its own instructions (a definition file's text). */
  prompt?: string
  source: SubagentSource
  /** The definition file, for your own. */
  file?: string
}

export const BUILTIN_SUBAGENTS: readonly SubagentDef[] = [
  {
    name: 'explore',
    description: 'Read-only: searches and reads the codebase (and the web) and reports what it found. For wide searches and questions that need many files read.',
    tools: EXPLORE_TOOLS,
    source: 'builtin',
  },
  {
    name: 'general',
    description: 'Has your tools, including writing files and running commands (each asks like yours). For a self-contained piece of work that takes many steps.',
    tools: 'all',
    source: 'builtin',
  },
]

/** Whether a subagent of this definition may call `tool`. */
export function subagentAllows(def: SubagentDef, tool: string): boolean {
  if (NEVER.has(tool)) return false
  return def.tools === 'all' || def.tools.has(tool)
}

const NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
const MAX_NAME = 40
export const MAX_SUBAGENTS = 50
const MAX_FILE_BYTES = 32 * 1024
const MAX_DESCRIPTION = 240
const MAX_MODEL = 200
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/

export interface SkippedSubagent { file: string; reason: string }

function realPath(p: string): string {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}

/** The definition folders, highest precedence first. A project's only when the folder is trusted. */
export function subagentRoots(cwd: string | null, trusted: boolean): Array<{ dir: string; scope: 'user' | 'project' }> {
  const user = path.join(localcodeHome(), 'agents')
  const roots: Array<{ dir: string; scope: 'user' | 'project' }> = []
  if (cwd && trusted) {
    const dir = path.join(path.resolve(cwd), '.localcode', 'agents')
    // In the home folder the project's folder is your own one.
    if (realPath(dir) !== realPath(user)) roots.push({ dir, scope: 'project' })
  }
  roots.push({ dir: user, scope: 'user' })
  return roots
}

function oneLine(text: string, max: number): string {
  const line = stripControl(text.replace(/[\r\n\t]+/g, ' ')).replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 3).trimEnd()}...` : line
}

/** "a, b c", "[a, b]" or a YAML list folded into "- a - b": the tool names in it. */
export function parseToolList(raw: string): string[] {
  return raw
    .replace(/^\s*\[|\]\s*$/g, '')
    .split(/[,\s]+/)
    .map((t) => t.replace(/^["']|["']$/g, '').trim())
    .filter((t) => t && t !== '-' && TOOL_NAME.test(t))
}

/** A definition file as a subagent; an error when it cannot be one. */
export function parseSubagentFile(text: string, fileName: string, source: 'user' | 'project'):
  { def: SubagentDef } | { error: string } {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n')
  if (lines[0].trimEnd() !== '---') return { error: 'no frontmatter (the file must start with ---)' }
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---')
  if (end < 0) return { error: 'frontmatter has no closing ---' }
  const fm = parseFrontmatter(lines.slice(1, end))
  const name = (fm.name ?? fileName.replace(/\.md$/i, '')).trim().toLowerCase()
  if (name.length > MAX_NAME || !NAME.test(name)) {
    return { error: 'the name needs lowercase letters and digits, with single - or _ between them' }
  }
  if (BUILTIN_SUBAGENTS.some((b) => b.name === name)) return { error: `"${name}" is a built-in subagent` }
  const prompt = lines.slice(end + 1).join('\n').trim()
  const description = oneLine(fm.description || prompt.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '') || '', MAX_DESCRIPTION)
  if (!description) return { error: 'no description' }
  // No tools named: it may only look. "all" (or "*") gives it the agent's tools.
  const listed = fm.tools === undefined ? null : parseToolList(fm.tools)
  const tools: SubagentDef['tools'] = listed === null
    ? EXPLORE_TOOLS
    : listed.some((t) => t === 'all' || t === '*') ? 'all' : new Set(listed.filter((t) => !NEVER.has(t)))
  if (tools !== 'all' && tools.size === 0) return { error: 'no usable tools listed' }
  const model = fm.model ? oneLine(fm.model, MAX_MODEL) : ''
  return { def: { name, description, tools, ...(model ? { model } : {}), ...(prompt ? { prompt } : {}), source } }
}

/** Your subagents and, in a trusted folder, the project's (a project's wins over yours of the same name). */
export function discoverSubagents(cwd: string | null, opts?: { trusted?: boolean }):
  { agents: SubagentDef[]; skipped: SkippedSubagent[] } {
  const trusted = opts?.trusted ?? (cwd ? ConfigManager.getInstance().isTrusted(cwd) : false)
  const byName = new Map<string, SubagentDef>()
  const skipped: SkippedSubagent[] = []
  for (const root of subagentRoots(cwd, trusted)) {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }) } catch { continue }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (!/\.md$/i.test(e.name)) continue
      const file = path.join(root.dir, e.name)
      let stat: fs.Stats
      try { stat = fs.statSync(file) } catch { skipped.push({ file, reason: 'unreadable' }); continue }
      if (!stat.isFile()) continue
      if (stat.size > MAX_FILE_BYTES) { skipped.push({ file, reason: `larger than ${MAX_FILE_BYTES / 1024} KB` }); continue }
      if (byName.size >= MAX_SUBAGENTS) { skipped.push({ file, reason: `more than ${MAX_SUBAGENTS} subagents` }); continue }
      let text: string
      try { text = fs.readFileSync(file, 'utf-8') } catch { skipped.push({ file, reason: 'unreadable' }); continue }
      const parsed = parseSubagentFile(text, e.name, root.scope)
      if ('error' in parsed) { skipped.push({ file, reason: parsed.error }); continue }
      if (byName.has(parsed.def.name)) continue
      byName.set(parsed.def.name, { ...parsed.def, file })
    }
  }
  return { agents: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), skipped }
}

/** The built-in subagents, then yours and the project's. A chat (no folder) gets none. */
export function availableSubagents(cwd: string | null): SubagentDef[] {
  if (!cwd) return []
  return [...BUILTIN_SUBAGENTS, ...discoverSubagents(cwd).agents]
}

/** The list for the system prompt: one line per subagent. */
export function subagentCatalog(defs: readonly SubagentDef[]): string {
  return defs.map((d) => `- ${d.name}: ${d.description}`).join('\n')
}

/** The task tool for the native tool API, its agent one of `defs`. */
export function taskSchema(defs: readonly SubagentDef[]): ToolSchema {
  return {
    name: TASK_TOOL,
    description: 'Hand a self-contained subtask to a subagent. It starts with a fresh context, works on its own and returns only a short report, which keeps your context small. Use it for wide searches, reading many files or summarizing; not for a single read or a small edit. It sees only your prompt, so say exactly what to find or do and what the report must contain.',
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: defs.map((d) => d.name), description: 'Which subagent' },
        description: { type: 'string', description: 'What it does, in 3 to 8 words (shown to the user)' },
        prompt: { type: 'string', description: 'The whole task: what to find or do and what to report back' },
      },
      required: ['agent', 'prompt'],
    },
  }
}

/** The report as the main agent gets it: trimmed and cut to SUBAGENT_REPORT_CHARS. */
export function clipReport(text: string): string {
  const t = text.trim()
  return t.length > SUBAGENT_REPORT_CHARS ? `${t.slice(0, SUBAGENT_REPORT_CHARS)}\n[report cut at ${SUBAGENT_REPORT_CHARS} characters]` : t
}
