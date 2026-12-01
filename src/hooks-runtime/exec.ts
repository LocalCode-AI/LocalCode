// Runs one hook command: the user's command line through the same shell as
// run_shell, the event as JSON on stdin, a time limit, capped output, and the
// whole process tree killed on timeout or when the task is cancelled.

import { spawn, type ChildProcess } from 'child_process'
import { getShell, killTree, shellPath } from '../agent/tools/shell'

/** Output kept from each stream. */
export const MAX_HOOK_OUTPUT = 64 * 1024
/** After a kill, how long to wait for the process to report its end. */
const KILL_GRACE_MS = 3000

export interface HookRun {
  /** Exit code; null when it did not end on its own (timeout, cancel, could not start). */
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  /** It could not be started. */
  error?: string
}

export interface HookRunOptions {
  cwd: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

const win = process.platform === 'win32'

// ── Placeholders ─────────────────────────────────────────────────────────────

/** {file}, {tool}, {cwd}: replaced by their values, quoted for the shell. */
export const PLACEHOLDERS = ['file', 'tool', 'cwd'] as const
export type Placeholder = (typeof PLACEHOLDERS)[number]

/**
 * Characters that are never put into a command line, even quoted: a value
 * passes through PowerShell and, for npx and other .cmd launchers, through
 * cmd.exe, which still reads % and " inside quotes. Such a value is refused.
 */
const UNSAFE = /[\u0000-\u001f\u007f"$`%!&|<>^;]/

/** One value as a single literal argument for the shell run_shell uses. */
export function shellQuote(value: string, windows = win): string {
  // PowerShell: in single quotes nothing expands; a quote, including the
  // typographic ones PowerShell also reads as quotes, is doubled.
  if (windows) return `'${value.replace(/['‘’‚‛]/g, (q) => q + q)}'`
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export type Expanded =
  | { ok: true; command: string }
  /** A placeholder has no value for this event (no file): the hook does not run. */
  | { ok: false; missing: Placeholder }
  /** A value has characters a shell could run: the hook does not run. */
  | { ok: false; unsafe: Placeholder }

/** The command line with its placeholders filled in. */
export function expandCommand(run: string, values: Partial<Record<Placeholder, string>>, windows = win): Expanded {
  for (const name of PLACEHOLDERS) {
    if (!run.includes(`{${name}}`)) continue
    const v = values[name]
    if (v === undefined || v === '') return { ok: false, missing: name }
    if (UNSAFE.test(v)) return { ok: false, unsafe: name }
  }
  const command = run.replace(/\{(file|tool|cwd)\}/g, (_, name: Placeholder) => shellQuote(values[name]!, windows))
  return { ok: true, command }
}

// ── Running ──────────────────────────────────────────────────────────────────

/**
 * PowerShell ends with 1 for any failed native command; this passes the
 * program's own exit code on, so exit 2 still blocks.
 */
const PS_EXIT = '\nif ($LASTEXITCODE) { exit $LASTEXITCODE }'

export function runHookCommand(command: string, input: unknown, opts: HookRunOptions): Promise<HookRun> {
  if (opts.signal?.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: true })
  return new Promise((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let child: ChildProcess

    const finish = (r: HookRun) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolvePromise(r)
    }
    const result = (code: number | null): HookRun => ({
      code: timedOut || aborted ? null : code, stdout, stderr, timedOut, aborted,
    })
    const stop = () => {
      killTree(child)
      // A grandchild that keeps the pipes open must not keep the turn waiting.
      killTimer = setTimeout(() => finish(result(null)), KILL_GRACE_MS)
    }
    const onAbort = () => {
      if (settled) return
      aborted = true
      stop()
    }

    const shell = getShell()
    try {
      child = spawn(/powershell|pwsh/i.test(shell) ? command + PS_EXIT : command, {
        cwd: shellPath(opts.cwd),
        shell,
        env: opts.env ?? process.env,
        windowsHide: true,
        // Its own process group on POSIX, so killTree takes the whole tree.
        detached: !win,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolvePromise({ code: null, stdout: '', stderr: '', timedOut: false, aborted: false, error: (err as Error)?.message ?? String(err) })
      return
    }

    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      stop()
    }, opts.timeoutMs)
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    const keep = (have: string, chunk: Buffer) => (have.length >= MAX_HOOK_OUTPUT ? have : (have + chunk.toString('utf-8')).slice(0, MAX_HOOK_OUTPUT))
    child.stdout?.on('data', (c: Buffer) => { stdout = keep(stdout, c) })
    child.stderr?.on('data', (c: Buffer) => { stderr = keep(stderr, c) })
    child.on('error', (err) => {
      finish({ code: null, stdout, stderr, timedOut, aborted, error: err.message })
    })
    child.on('close', (code) => finish(result(code)))
    // A hook that does not read its input closes stdin early: not an error.
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify(input))
  })
}
