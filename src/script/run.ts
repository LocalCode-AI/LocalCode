// Script mode: `localcode --json <task>` runs one task without the TUI and
// prints exactly one JSON object on stdout; `--json-stream` prints one JSON
// line per event and the same result object as its last line. Everything else
// goes to stderr. Nobody is there to answer a permission prompt, so whatever
// would ask is denied unless an --allow pattern grants it beforehand.

import { ChatSession, type RuntimeLike } from '../core/ChatSession'
import type { ChatEvent, StopReason } from '../core/events'
import type { ToolPolicy } from '../agent/AgentRuntime'
import { acpToolTitle } from '../acp/toolKinds'
import { TOOL_GROUPS, commandMatches } from '../security/permissionRules'
import { MCP_APPROVAL_TOOL } from '../mcp/manager'

export type OutputFormat = 'json' | 'json-stream'

export interface ScriptOptions {
  task: string
  format: OutputFormat
  /** --allow patterns, as given. */
  allow: string[]
  provider?: string
  model?: string
}

export const SCRIPT_USAGE = `Usage:
  localcode --json <task>                 Run the task, print one JSON result on stdout
  localcode --json-stream <task>          Print one JSON line per event, then the result
  localcode --output-format json|json-stream <task>

Options:
  --allow <pattern>   Allow what would ask for permission (repeatable):
                        edit      file changes (write, edit, append, delete, move, copy, mkdir)
                        shell     shell commands and the test runner (never dangerous ones)
                        git       commit, branch, stash
                        web       HTTP requests
                        <tool>    one tool by name, e.g. run_tests
                        "<cmd>"   a shell command and its arguments, e.g. "npm test"
                      Everything else is denied, and the result says so.
  --provider <p>      LLM provider
  --model <m>         Model

Exit codes: 0 done, 1 failed or denied, 2 bad arguments.
`

/** A command line that is not script mode: null. Bad arguments: an error. */
export function parseScriptArgs(args: string[]): ScriptOptions | { error: string } | null {
  let format: OutputFormat | null = null
  const allow: string[] = []
  const words: string[] = []
  let provider: string | undefined
  let model: string | undefined
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const value = (): string | null => {
      const v = args[i + 1]
      if (v === undefined) return null
      i++
      return v
    }
    if (a === '--json') format = 'json'
    else if (a === '--json-stream') format = 'json-stream'
    else if (a === '--output-format') {
      const v = value()
      if (v === 'json') format = 'json'
      else if (v === 'json-stream' || v === 'stream-json') format = 'json-stream'
      else return { error: `--output-format takes json or json-stream${v ? `, not "${v}"` : ''}.` }
    } else if (a === '--allow') {
      const v = value()
      if (v === null || !v.trim()) return { error: '--allow needs a pattern, e.g. --allow edit or --allow "npm test".' }
      allow.push(v.trim())
    } else if (a === '--provider') {
      const v = value()
      if (v === null) return { error: '--provider needs a value.' }
      provider = v
    } else if (a === '--model') {
      const v = value()
      if (v === null) return { error: '--model needs a value.' }
      model = v
    } else if (a === '--continue' || a === '-c') {
      return { error: '--continue works in the interactive TUI only.' }
    } else words.push(a)
  }
  if (!format) return allow.length ? { error: '--allow works with --json or --json-stream only.' } : null
  const task = words.join(' ').trim()
  if (!task) return { error: 'No task given.' }
  return { task, format, allow, ...(provider ? { provider } : {}), ...(model ? { model } : {}) }
}

// ── Permissions ──────────────────────────────────────────────────────────────

/** What an --allow word grants: the same words as in permission rules. */
export const ALLOW_GROUPS: Record<string, string[]> = TOOL_GROUPS

export interface PermissionRequest {
  tool: string
  args: Record<string, unknown>
  dangerous: boolean
  /** Asks every time (starting another agent): only its own name allows it. */
  once?: boolean
}

/** Whether the --allow patterns grant this request. */
export function isAllowed(patterns: string[], req: PermissionRequest): boolean {
  const command = req.tool === 'run_shell' ? String(req.args.command ?? '') : null
  for (const p of patterns) {
    // A command written out: only that command, dangerous or not, and nothing chained to it.
    if (command !== null && commandMatches(p, command, true)) return true
    // Groups never cover a dangerous command or a request that asks every time.
    if (req.dangerous || req.once) {
      if (p === req.tool && req.once && !req.dangerous) return true
      continue
    }
    if (p === req.tool) return true
    if (ALLOW_GROUPS[p]?.includes(req.tool)) return true
  }
  return false
}

/** The --allow that would grant it, for the message. */
export function allowHint(req: PermissionRequest): string {
  if (req.tool === 'run_shell') return `--allow ${JSON.stringify(String(req.args.command ?? '').trim())}`
  const group = req.once ? undefined : Object.keys(ALLOW_GROUPS).find((g) => ALLOW_GROUPS[g].includes(req.tool))
  return `--allow ${group ?? req.tool}`
}

// ── Running ──────────────────────────────────────────────────────────────────

export type ToolStatus = 'completed' | 'failed' | 'denied' | 'cancelled'
export type ScriptStopReason = StopReason | 'denied'

export interface ScriptResult {
  result: string
  stopReason: ScriptStopReason
  toolCalls: Array<{ tool: string; title: string; status: ToolStatus }>
  usage: { contextTokens?: number; outputTokens?: number; tokensPerSec?: number }
  durationMs: number
  /** What went wrong, when stopReason is error or denied. */
  error?: string
}

export interface ScriptIo {
  /** stdout: the JSON and nothing else. */
  out(s: string): void
  /** stderr: everything a human may want to read. */
  err(s: string): void
}

export interface ScriptDeps {
  cwd: string
  /** Tests pass scripted runtimes. */
  createRuntime?: (toolPolicy: ToolPolicy) => RuntimeLike
  /** Aborting it cancels the run (SIGINT). */
  signal?: AbortSignal
}

/** The JSON line for one event: its kind becomes "type". */
function eventLine(e: ChatEvent, extra: Record<string, unknown> = {}): string {
  const { kind, ...rest } = e
  return JSON.stringify({ type: kind, ...rest, ...extra })
}

/** Runs one task; returns the exit code. */
export async function runScript(opts: ScriptOptions, io: ScriptIo, deps: ScriptDeps): Promise<number> {
  const started = Date.now()
  const session = new ChatSession({
    cwd: deps.cwd,
    // A script run is not a chat to come back to, and it never compacts.
    persist: false,
    compactor: null,
    ...(deps.createRuntime ? { createRuntime: deps.createRuntime } : {}),
  })
  const stream = opts.format === 'json-stream'
  let text = ''
  let error: string | undefined
  let denied: string | undefined
  let contextTokens: number | undefined
  let outputTokens: number | undefined
  let tokensPerSec: number | undefined
  const tools = new Map<string, { tool: string; title: string; status: ToolStatus | 'running' }>()
  const title = (tool: string, args: Record<string, unknown>) => acpToolTitle(tool, args, deps.cwd)

  session.on('event', (e: ChatEvent) => {
    switch (e.kind) {
      case 'text': text += e.delta; break
      case 'tool_call':
        if (!tools.has(e.id)) tools.set(e.id, { tool: e.tool, title: title(e.tool, e.args), status: 'running' })
        else tools.get(e.id)!.status = 'running'
        break
      case 'tool_result': {
        const t = tools.get(e.id)
        if (t && t.status !== 'denied') t.status = e.success ? 'completed' : 'failed'
        break
      }
      case 'usage': contextTokens = e.contextTokens; break
      case 'error':
        error = e.message
        io.err(`localcode: ${e.message}\n`)
        break
      case 'done':
        if (e.tokenCount !== undefined) outputTokens = e.tokenCount
        if (e.tokensPerSec !== undefined) tokensPerSec = e.tokensPerSec
        break
      case 'permission': {
        const req: PermissionRequest = { tool: e.tool, args: e.args, dangerous: e.dangerous, ...(e.once ? { once: true } : {}) }
        // A foreign agent's request never reaches a script run; deny it all the same.
        const allow = e.from === undefined && isAllowed(opts.allow, req)
        tools.set(e.id, { tool: e.tool, title: title(e.tool, e.args), status: allow ? 'running' : 'denied' })
        if (!allow && e.tool === MCP_APPROVAL_TOOL) {
          // Not starting a project's MCP server fails nothing: the task runs without its tools.
          io.err(`localcode: The project's MCP server ${String(e.args.server ?? '')} was not started. Allow it once with /mcp on in the TUI, or here with --allow ${MCP_APPROVAL_TOOL}.\n`)
        } else if (!allow && !denied) {
          denied = `Not allowed in script mode: ${title(e.tool, e.args)}. ${e.dangerous ? 'It is a dangerous command. ' : ''}Allow it with ${allowHint(req)}.`
          io.err(`localcode: ${denied}\n`)
        }
        if (stream) io.out(eventLine(e, { decision: allow ? 'allow' : 'deny' }) + '\n')
        session.answerPermission(e.id, allow ? 'allow' : 'deny')
        return
      }
    }
    if (stream) io.out(eventLine(e) + '\n')
  })

  const onAbort = () => session.cancel()
  deps.signal?.addEventListener('abort', onAbort, { once: true })
  let stop: StopReason
  try {
    stop = await session.prompt(opts.task)
  } finally {
    deps.signal?.removeEventListener('abort', onAbort)
  }

  const stopReason: ScriptStopReason = stop === 'end_turn' && denied ? 'denied' : stop
  const result: ScriptResult = {
    result: text.trim(),
    stopReason,
    toolCalls: [...tools.values()].map((t) => ({ tool: t.tool, title: t.title, status: t.status === 'running' ? 'cancelled' : t.status })),
    usage: {
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(tokensPerSec !== undefined ? { tokensPerSec: Math.round(tokensPerSec * 10) / 10 } : {}),
    },
    durationMs: Date.now() - started,
    ...(stopReason === 'denied' ? { error: denied } : stopReason === 'error' ? { error: error ?? 'The task failed.' } : {}),
  }
  io.out((stream ? JSON.stringify({ type: 'result', ...result }) : JSON.stringify(result, null, 2)) + '\n')
  return stopReason === 'end_turn' ? 0 : 1
}
