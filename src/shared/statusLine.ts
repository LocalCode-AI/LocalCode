// The status line under the prompt (setting "statusLine").
//
//   built in:  qwen3.5-9b   thinking off   main   context 42%   38 tok/s
//   your own:  "statusLine": { "command": "~/bin/status.sh" } in config.json.
//              The command gets a JSON description of the session on stdin
//              (model, folder, branch, context) and its first line of output
//              is shown, as with Claude Code's statusLine.
//   off:       "statusLine": false, or { "enabled": false }
//
// The command comes only from your own config file (~/.localcode/config.json):
// nothing in a project can set one, so opening a folder never runs its code.

import { spawn } from 'child_process'
import type { AppConfig } from './types'

export interface StatusLineConfig {
  enabled: boolean
  /** Your own command; none means the built-in line. */
  command?: string
  /** How long the command may take, in ms. */
  timeoutMs: number
}

export const STATUS_TIMEOUT_DEFAULT = 2000
const TIMEOUT_MIN = 100
const TIMEOUT_MAX = 10_000
/** Output read from the command; the rest is dropped. */
const MAX_OUTPUT = 16 * 1024
/** The shown line is cut to this many characters (before fitting the screen). */
const MAX_LINE = 500

type Raw = AppConfig['statusLine']

/** The status line settings, with defaults for what is not set. */
export function statusLineConfig(cfg: AppConfig): StatusLineConfig {
  const raw: Raw = cfg.statusLine
  if (raw === false) return { enabled: false, timeoutMs: STATUS_TIMEOUT_DEFAULT }
  if (!raw || typeof raw !== 'object') return { enabled: true, timeoutMs: STATUS_TIMEOUT_DEFAULT }
  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : undefined
  const t = Number(raw.timeoutMs)
  const timeoutMs = Number.isFinite(t) && t > 0 ? Math.min(TIMEOUT_MAX, Math.max(TIMEOUT_MIN, Math.round(t))) : STATUS_TIMEOUT_DEFAULT
  return { enabled: raw.enabled !== false, command, timeoutMs }
}

/** The statusLine value to store after a change in /settings, keeping the rest of it. */
export function withStatusLine(cfg: AppConfig, change: { enabled?: boolean; command?: string }): Exclude<Raw, boolean | undefined> {
  const raw: Raw = cfg.statusLine
  const cur = raw && typeof raw === 'object' ? { ...raw } : {}
  if (change.enabled !== undefined) cur.enabled = change.enabled
  if (change.command !== undefined) {
    const c = change.command.trim()
    if (c) {
      cur.command = c
      cur.type = 'command'
    } else {
      delete cur.command
      delete cur.type
    }
  }
  if (raw === false && change.enabled === undefined) cur.enabled = false
  return cur
}

/** What the status line knows about the session. */
export interface StatusInfo {
  model: string
  provider: string
  mode: string
  cwd: string
  /** The folder LocalCode was started in (cwd differs inside a /worktree). */
  projectDir: string
  branch: string
  contextTokens: number
  contextLimit: number | null
  /** Speed of the last answer. */
  tokensPerSec: number | null
  /** This chat's thinking setting (auto, on, off, low ...); null when the model can not be told. */
  thinking?: string | null
  version: string
  /** idle, thinking, running, error. */
  status: string
}

/** The JSON your command reads on stdin. Field names follow Claude Code's where they mean the same. */
export function statusPayload(i: StatusInfo): Record<string, unknown> {
  const percent = i.contextLimit && i.contextTokens ? Math.round((i.contextTokens / i.contextLimit) * 100) : null
  return {
    hook_event_name: 'Status',
    cwd: i.cwd,
    model: { id: i.model, display_name: i.model, provider: i.provider },
    workspace: { current_dir: i.cwd, project_dir: i.projectDir },
    git: { branch: i.branch || null },
    context: { used_tokens: i.contextTokens, limit: i.contextLimit, percent },
    tokens_per_second: i.tokensPerSec,
    thinking: i.thinking ?? null,
    mode: i.mode,
    status: i.status,
    version: i.version,
  }
}

export interface Segment {
  text: string
  /** Which colour: a value, a label, or the context level. */
  tone: 'value' | 'label' | 'warn' | 'error'
}

/** The built-in line: model, thinking, branch, context and the speed of the last answer. */
export function builtinStatus(i: StatusInfo): Segment[] {
  const out: Segment[] = [{ text: i.model, tone: 'value' }]
  if (i.thinking) out.push({ text: '   thinking ', tone: 'label' }, { text: i.thinking, tone: 'value' })
  if (i.branch) out.push({ text: '   ', tone: 'label' }, { text: i.branch, tone: 'value' })
  if (i.contextLimit && i.contextTokens) {
    const share = i.contextTokens / i.contextLimit
    out.push(
      { text: '   context ', tone: 'label' },
      { text: `${Math.round(share * 100)}%`, tone: share >= 0.95 ? 'error' : share >= 0.8 ? 'warn' : 'value' },
    )
  }
  if (i.tokensPerSec && i.tokensPerSec > 0) {
    out.push({ text: '   ', tone: 'label' }, { text: `${Math.round(i.tokensPerSec)}`, tone: 'value' }, { text: ' tok/s', tone: 'label' })
  }
  return out
}

/**
 * The first line a command printed, safe to draw: colours (SGR) are kept,
 * every other control sequence (cursor moves, titles, OSC links) is dropped.
 */
export function cleanStatusOutput(out: string): string {
  const first = out.replace(/^﻿/, '').split(/\r?\n/).find((l) => l.trim()) ?? ''
  const kept = first
    // OSC (title, hyperlink, clipboard) up to BEL or ST.
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, '')
    // CSI sequences other than colours.
    .replace(/\x1b\[[0-9;?<>=]*[ -\/]*([@-~])/g, (m, final: string) => (final === 'm' && /^\x1b\[[0-9;]*m$/.test(m) ? m : ''))
    // Any other escape, and control characters (tabs become a space).
    .replace(/\x1b(?!\[[0-9;]*m)[\s\S]?/g, '')
    .replace(/\t/g, ' ')
    .replace(/[\x00-\x1a\x1c-\x1f\x7f]/g, '')
  const visible = kept.replace(/\x1b\[[0-9;]*m/g, '')
  if (visible.length <= MAX_LINE) return kept + (/\x1b\[/.test(kept) ? '\x1b[0m' : '')
  return visible.slice(0, MAX_LINE)
}

export interface RunOptions {
  cwd: string
  timeoutMs: number
  /** Environment for the command (tests). */
  env?: NodeJS.ProcessEnv
}

/**
 * Run your status command with the session on stdin. Resolves with the line
 * to show, or null when it failed, printed nothing or took too long (it is
 * then stopped, with everything it started).
 */
export function runStatusCommand(command: string, payload: Record<string, unknown>, opts: RunOptions): Promise<string | null> {
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (v: string | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(v)
    }
    let child: ReturnType<typeof spawn>
    try {
      // Your own command line from your own config, run as you would in a terminal.
      child = spawn(command, {
        cwd: opts.cwd,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'ignore'],
        env: opts.env ?? process.env,
      })
    } catch {
      resolve(null)
      return
    }
    const timer = setTimeout(() => {
      killTree(child.pid)
      finish(null)
    }, opts.timeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => {
      if (out.length < MAX_OUTPUT) out += d
      // The first line is all that is shown: no need to wait for the rest.
      if (/\S[^\n]*\n/.test(out)) {
        killTree(child.pid)
        finish(cleanStatusOutput(out) || null)
      }
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code === 0 || out.trim() ? cleanStatusOutput(out) || null : null))
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(JSON.stringify(payload))
  })
}

/** Stop a command and everything it started, without blocking the screen. */
function killTree(pid: number | undefined): void {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined)
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
}
