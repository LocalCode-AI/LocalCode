import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { normalize } from 'path'
import { ToolResult } from '../../shared/types'

/** Live children, so a dying agent (ACP stdin closed) can take them along. */
const live = new Set<ChildProcess>()
function track(child: ChildProcess): void {
  live.add(child)
  child.once('close', () => live.delete(child))
  child.once('error', () => live.delete(child))
}

/**
 * Children get their own process group only where someone will kill them as a
 * group (ACP mode). In the TUI they stay in the terminal's session, so closing
 * the terminal still ends them.
 */
let detachChildren = false
export function setDetachChildren(v: boolean): void { detachChildren = v }

/** Kill one command and its process tree. */
export function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(-pid, 'SIGKILL') // own process group, see detached below
    }
  } catch {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
}

/** Kill every running command and its process tree. Safe to call at exit. */
export function killAllChildren(): void {
  for (const child of live) killTree(child)
  live.clear()
}

/** Kill `child` once `signal` aborts (a cancelled task); returns the cleanup. */
function killOnAbort(child: ChildProcess, signal?: AbortSignal): () => void {
  if (!signal) return () => undefined
  const kill = () => killTree(child)
  if (signal.aborted) {
    kill()
    return () => undefined
  }
  signal.addEventListener('abort', kill, { once: true })
  return () => signal.removeEventListener('abort', kill)
}

/** A command that runs longer than this is stopped. */
const TIMEOUT_MS = 60_000
/** Output kept for the result; the live view shows it as it arrives anyway. */
const MAX_OUTPUT_CHARS = 10 * 1024 * 1024
const STOPPED = 'Command stopped: the task was cancelled.'

export function getShell(): string {
  if (process.platform === 'win32') return 'powershell.exe'
  const s = process.env.SHELL || ''
  if (s && !/fish/.test(s)) return s
  return '/bin/bash'
}

export function shellPath(p: string): string {
  if (process.platform === 'win32') return normalize(p).replace(/\//g, '\\')
  return p.replace(/\\/g, '/')
}

/**
 * Run `command` in the user's shell. `onOutput`, if given, receives stdout and
 * stderr as they arrive — that is what the live view under a running command
 * shows. The result has the same shape as before: stdout, plus stderr under a
 * "STDERR:" marker, or an error with the exit code. An aborted `signal` kills
 * the command and its children.
 */
export function runShell(
  command: string,
  cwd: string,
  onOutput?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (!command.trim()) {
    return Promise.resolve({ success: false, output: '', error: 'run_shell: command is empty' })
  }
  const opts = { cwd: shellPath(cwd), shell: getShell(), windowsHide: true, detached: detachChildren && process.platform !== 'win32' }
  return runChild(() => spawn(command, opts), command, 'the shell', onOutput, signal)
}

/**
 * Run `program` with `args` and no shell, so no argument is ever read as shell
 * syntax: for values from the model (a commit message, a branch name). Same
 * result shape as runShell. `program` must be a real executable (git), not a
 * Windows .cmd launcher.
 */
export function runArgv(
  program: string,
  args: string[],
  cwd: string,
  onOutput?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const opts = { cwd: shellPath(cwd), windowsHide: true, detached: detachChildren && process.platform !== 'win32' }
  return runChild(() => spawn(program, args, opts), [program, ...args].join(' '), program, onOutput, signal)
}

/** Collects a started command's output into a ToolResult; `label` names it in a timeout. */
function runChild(
  start: () => ChildProcess,
  label: string,
  starter: string,
  onOutput?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (signal?.aborted) return Promise.resolve({ success: false, output: '', error: STOPPED })
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let unwatch: () => void = () => {}
    const finish = (r: ToolResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unwatch()
      resolve(r)
    }

    let child: ChildProcess
    try {
      child = start()
      track(child)
    } catch (err) {
      finish({ success: false, output: '', error: `Could not start ${starter}: ${String(err)}` })
      return
    }

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, TIMEOUT_MS)
    unwatch = killOnAbort(child, signal)

    const take = (which: 'out' | 'err') => (data: Buffer) => {
      const text = data.toString('utf8')
      if (which === 'out') {
        if (stdout.length < MAX_OUTPUT_CHARS) stdout += text
      } else if (stderr.length < MAX_OUTPUT_CHARS) {
        stderr += text
      }
      onOutput?.(text)
    }
    child.stdout?.on('data', take('out'))
    child.stderr?.on('data', take('err'))

    child.on('error', (err) => {
      finish({ success: false, output: stdout.trim(), error: `Could not run the command: ${err.message}` })
    })

    child.on('close', (code) => {
      if (signal?.aborted) {
        finish({ success: false, output: stdout.trim(), error: STOPPED })
        return
      }
      if (timedOut) {
        finish({
          success: false,
          output: stdout.trim(),
          error: `Command timed out after ${TIMEOUT_MS / 1000} s: ${label.slice(0, 80)}\n  Use a faster command or split it into smaller steps.`,
        })
        return
      }
      if (code === 0) {
        const output = stdout + (stderr ? `\nSTDERR:\n${stderr}` : '')
        finish({ success: true, output: output.trim() || '(no output)' })
        return
      }
      finish({
        success: false,
        output: stdout.trim(),
        error: stderr.trim() || `Command failed (exit code ${code})`,
      })
    })
  })
}

/**
 * Run one program with arguments (no shell syntax, so the same call works in
 * PowerShell, cmd and bash). `.cmd` launchers like npm need a shell on
 * Windows, which is used there.
 */
export function runProgram(
  cmd: string,
  args: string[],
  cwd: string,
  onOutput?: (chunk: string) => void,
  timeoutMs = 10 * 60_000,
  signal?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    let output = ''
    const take = (d: Buffer) => {
      const text = d.toString('utf8')
      output = (output + text).slice(-20000)
      onOutput?.(text)
    }
    try {
      const child = spawn(cmd, args, {
        cwd: shellPath(cwd),
        shell: process.platform === 'win32',
        windowsHide: true,
        timeout: timeoutMs,
        detached: detachChildren && process.platform !== 'win32',
      })
      track(child)
      const unwatch = killOnAbort(child, signal)
      child.stdout?.on('data', take)
      child.stderr?.on('data', take)
      child.on('error', (err) => { unwatch(); resolve({ ok: false, output: output + err.message }) })
      child.on('close', (code) => { unwatch(); resolve({ ok: code === 0, output }) })
    } catch (err) {
      resolve({ ok: false, output: String(err) })
    }
  })
}
