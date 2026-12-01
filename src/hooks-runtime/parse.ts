// Hooks as written in a config file: events, which tools they match, their
// time limit and a short name. No file access here, so settings code can use it.

export type HookEvent = 'sessionStart' | 'userPromptSubmit' | 'preToolUse' | 'postToolUse' | 'stop'
export type HookSource = 'user' | 'project'

/** In the order they happen in a turn. */
export const HOOK_EVENTS: HookEvent[] = ['sessionStart', 'userPromptSubmit', 'preToolUse', 'postToolUse', 'stop']

/** The events whose `match` names tools; the others run for every turn. */
export const TOOL_EVENTS = new Set<HookEvent>(['preToolUse', 'postToolUse'])

export const DEFAULT_TIMEOUT_S = 30
export const MAX_TIMEOUT_S = 600

export interface Hook {
  event: HookEvent
  /** The command line, run by the shell, with placeholders such as {file}. */
  run: string
  /** Tool names or groups (edit, shell, git, web, read, mcp); empty: every tool. */
  match: string[]
  timeoutMs: number
  /** What the chat calls it: "Hook: prettier ran". */
  name: string
  source: HookSource
}

export interface HookList {
  /** The hooks that run, the user's first. */
  active: Hook[]
  user: Hook[]
  /** The project's hooks, also when they do not run. */
  project: Hook[]
  /** The project's settings file; null without a folder. */
  projectFile: string | null
  /** Whether the folder is trusted, so its hooks run. */
  projectTrusted: boolean
  /** Entries that were left out, and why. */
  problems: string[]
}

const EVENT_BY_KEY = new Map(HOOK_EVENTS.map((e) => [e.toLowerCase(), e]))

/** Tool names in each group a `match` may name. */
const GROUPS: Record<string, (tool: string) => boolean> = {
  edit: (t) => ['write_file', 'append_file', 'edit_file', 'delete_file', 'move_file', 'copy_file', 'create_dir'].includes(t),
  shell: (t) => t === 'run_shell' || t === 'run_tests',
  git: (t) => t.startsWith('git_'),
  web: (t) => t === 'web_search' || t === 'web_fetch' || t === 'http_request',
  read: (t) => ['read_file', 'list_files', 'find_files', 'search_files'].includes(t),
  mcp: (t) => t.startsWith('mcp__'),
}

/** Whether a hook of a tool event runs for `tool`. */
export function matchesTool(hook: Hook, tool: string): boolean {
  if (!hook.match.length) return true
  return hook.match.some((m) => {
    if (m === '*' || m === tool) return true
    if (GROUPS[m]?.(tool)) return true
    // "mcp__github__*": every tool whose name starts so.
    return m.length > 1 && m.endsWith('*') && tool.startsWith(m.slice(0, -1))
  })
}

/** Wrappers that only start the real program: the name is the program after them. */
const LAUNCHERS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'yarn', 'npm', 'bun', 'exec', 'dlx', 'run', 'node', 'deno', 'python', 'python3', 'py', 'uv', 'uvx', 'sh', 'bash', 'zsh', 'pwsh', 'powershell', 'cmd', 'call', '&'])

/** "npx prettier --write {file}" is "prettier". */
export function hookName(run: string): string {
  const words = run.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ''))
  // Flags are skipped too: "-y", and cmd's "/c".
  const program = words.find((w) => w && !w.startsWith('-') && !/^\/[a-z]$/i.test(w) && !LAUNCHERS.has(w.toLowerCase())) ?? words[0] ?? 'hook'
  // A path names its file, without the ending: ".localcode/hooks/guard.js" is "guard".
  const base = program.split(/[\\/]/).filter(Boolean).pop() ?? program
  const name = base.replace(/\.(?:c?js|mjs|ts|py|sh|ps1|cmd|bat|exe)$/i, '')
  return oneLine(name || 'hook', 40)
}

/** Text as one short line: no control characters, at most `max` characters. */
export function oneLine(s: string, max: number): string {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t
}

function matchList(v: unknown): string[] | null {
  const parts = typeof v === 'string' ? v.split(/[|,]/) : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null
  if (!parts) return null
  const list = parts.map((p) => p.trim()).filter(Boolean)
  return list.includes('*') ? [] : list
}

/** The hooks in a "hooks" value, and what was wrong with the rest. */
export function parseHooks(raw: unknown, source: HookSource): { hooks: Hook[]; problems: string[] } {
  const hooks: Hook[] = []
  const problems: string[] = []
  if (raw === undefined || raw === null) return { hooks, problems }
  const where = source === 'user' ? 'config.json' : '.localcode/settings.json'
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push(`${where}: "hooks" must be an object of events`)
    return { hooks, problems }
  }
  for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
    const event = EVENT_BY_KEY.get(key.toLowerCase())
    if (!event) {
      problems.push(`${where}: unknown event "${oneLine(key, 40)}" (events: ${HOOK_EVENTS.join(', ')})`)
      continue
    }
    if (!Array.isArray(list)) {
      problems.push(`${where}: ${event} must be a list`)
      continue
    }
    list.forEach((entry, i) => {
      const e = typeof entry === 'string' ? { run: entry } : entry
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        problems.push(`${where}: ${event} ${i + 1} is not a hook`)
        return
      }
      const o = e as Record<string, unknown>
      const run = typeof o.run === 'string' ? o.run : typeof o.command === 'string' ? o.command : ''
      if (!run.trim()) {
        problems.push(`${where}: ${event} ${i + 1} has no "run" command`)
        return
      }
      const rawMatch = o.match ?? o.matcher
      const match = rawMatch === undefined ? [] : matchList(rawMatch)
      if (match === null) {
        problems.push(`${where}: ${event} ${i + 1} has a "match" that is not text`)
        return
      }
      const t = typeof o.timeout === 'number' && Number.isFinite(o.timeout) && o.timeout > 0 ? o.timeout : DEFAULT_TIMEOUT_S
      hooks.push({
        event,
        run: run.trim(),
        match,
        timeoutMs: Math.round(Math.min(t, MAX_TIMEOUT_S) * 1000),
        name: typeof o.name === 'string' && o.name.trim() ? oneLine(o.name, 40) : hookName(run),
        source,
      })
    })
  }
  return { hooks, problems }
}

