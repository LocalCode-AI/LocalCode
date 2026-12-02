// `localcode automations ...`: the automations from a terminal. The desktop app runs them on their
// schedule while it is open; `run` runs one now in this process, for your own scheduler (cron, the
// Windows task scheduler). LocalCode itself never adds anything to a system scheduler.

import { resolve } from 'path'
import { nextRun, scheduleText, stamp } from './schedule'
import { addAutomation, AutomationError, findAutomation, readAutomations, removeAutomation, type Automation } from './store'
import { runFromCli, type CliRunDeps, type CliRunIo } from './run'

export const AUTOMATIONS_USAGE = `Usage:
  localcode automations list
  localcode automations add <name> --prompt <text> <when> [options]
  localcode automations run <name>
  localcode automations remove <name>

When (one of):
  --daily <HH:MM>       every day at that time
  --weekdays <HH:MM>    Monday to Friday at that time
  --every <N>h          every N hours (1 to 24)
  --once "<YYYY-MM-DD HH:MM>"

Options for add:
  --cwd <folder>        the project folder (default: this folder)
  --mode build|plan     (default: build)
  --allow <pattern>     what may run without asking, repeatable, as in script mode:
                        edit, shell, git, web, a tool name, or a command such as "npm test"
  --off                 add it turned off

The desktop app runs automations on their schedule while it is open; a time it missed is
caught up once when it starts. "run" runs one now in this terminal: what its --allow does
not cover is denied, since nobody is there to ask. Use it to drive automations from your own
scheduler; LocalCode never changes the system's scheduler itself.
`

/** "2026-12-24 18:00" or "2026-12-24T18:00" as local time; NaN when it is not one. */
export function parseLocalDateTime(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(s.trim())
  if (!m) return NaN
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  const t = new Date(y, mo - 1, d, h, mi)
  // 2026-02-31 would roll over into March: not a date.
  if (t.getMonth() !== mo - 1 || t.getDate() !== d || h > 23 || mi > 59) return NaN
  return t.getTime()
}

type AddArgs = { input: Record<string, unknown> } | { error: string }

/** The arguments of `add`, as an automation's fields; an error sentence when they are wrong. */
export function parseAddArgs(args: string[], cwd: string): AddArgs {
  const words: string[] = []
  const allow: string[] = []
  let schedule: Record<string, unknown> | null = null
  let prompt: string | undefined
  let folder = cwd
  let mode = 'build'
  let enabled = true
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const value = (): string | null => (i + 1 < args.length ? args[++i] : null)
    const when = (s: Record<string, unknown>) => {
      if (schedule) return 'Give one of --daily, --weekdays, --every and --once.'
      schedule = s
      return null
    }
    let problem: string | null = null
    switch (a) {
      case '--prompt': { const v = value(); if (v === null) return { error: '--prompt needs the text.' }; prompt = v; break }
      case '--daily': { const v = value(); if (v === null) return { error: '--daily needs a time such as 09:00.' }; problem = when({ kind: 'daily', time: v }); break }
      case '--weekdays': { const v = value(); if (v === null) return { error: '--weekdays needs a time such as 09:00.' }; problem = when({ kind: 'weekdays', time: v }); break }
      case '--every': {
        const v = value()
        const n = v === null ? NaN : Number(v.replace(/h(ours?)?$/i, ''))
        if (!Number.isInteger(n)) return { error: '--every needs a number of hours, such as 4h.' }
        problem = when({ kind: 'hours', every: n })
        break
      }
      case '--once': {
        const v = value()
        const at = v === null ? NaN : parseLocalDateTime(v)
        if (!Number.isFinite(at)) return { error: '--once needs a date and time such as "2026-12-24 18:00".' }
        problem = when({ kind: 'once', at })
        break
      }
      case '--cwd': { const v = value(); if (v === null) return { error: '--cwd needs a folder.' }; folder = resolve(cwd, v); break }
      case '--mode': { const v = value(); if (v !== 'build' && v !== 'plan') return { error: '--mode takes build or plan.' }; mode = v; break }
      case '--allow': { const v = value(); if (v === null || !v.trim()) return { error: '--allow needs a pattern, such as edit or "npm test".' }; allow.push(v.trim()); break }
      case '--off': enabled = false; break
      default:
        if (a.startsWith('--')) return { error: `Unknown option ${a}.` }
        words.push(a)
    }
    if (problem) return { error: problem }
  }
  const name = words.join(' ').trim()
  if (!name) return { error: 'Give the automation a name.' }
  if (!prompt?.trim()) return { error: 'Say what it does with --prompt.' }
  if (!schedule) return { error: 'Say when it runs: --daily, --weekdays, --every or --once.' }
  return { input: { name, cwd: folder, prompt, schedule, mode, allow, enabled } }
}

/** One line per automation: name, schedule, next run, last result, folder. */
export function listLines(list: readonly Automation[], now: number): string[] {
  if (!list.length) return ['No automations yet. Add one with localcode automations add, or in the desktop app.']
  const rows = list.map((a) => {
    const next = a.enabled ? nextRun(a.schedule, Math.max(a.handled, now)) : null
    const last = a.runs[0]
    return [
      a.name,
      scheduleText(a.schedule),
      !a.enabled ? 'off' : next === null ? 'no next run' : `next ${stamp(next)}`,
      last ? `last ${last.result} ${stamp(last.at)}` : 'not run yet',
      a.cwd,
    ]
  })
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)))
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join('  '))
}

export interface CliDeps extends CliRunDeps { cwd: string }

/** Runs `localcode automations <args>`; returns the exit code (0 fine, 1 failed, 2 bad arguments). */
export async function runAutomationsCli(args: string[], io: CliRunIo, deps: CliDeps): Promise<number> {
  const [cmd, ...rest] = args
  const now = deps.now ?? Date.now
  try {
    switch (cmd) {
      case 'list':
      case 'ls': {
        const { automations, error } = readAutomations()
        if (error) { io.err(`localcode: ${error}\n`); return 1 }
        io.out(listLines(automations, now()).join('\n') + '\n')
        return 0
      }
      case 'add': {
        const parsed = parseAddArgs(rest, deps.cwd)
        if ('error' in parsed) { io.err(`localcode: ${parsed.error}\n\n${AUTOMATIONS_USAGE}`); return 2 }
        const a = addAutomation(parsed.input, now())
        const next = a.enabled ? nextRun(a.schedule, now()) : null
        io.out(`Added ${a.name}: ${scheduleText(a.schedule)}${next !== null ? `, next ${stamp(next)}` : ''}${a.enabled ? '' : ' (off)'}. It runs while the desktop app is open.\n`)
        return 0
      }
      case 'run':
      case 'remove':
      case 'rm': {
        const key = rest.join(' ').trim()
        if (!key) { io.err(`localcode: Name the automation.\n\n${AUTOMATIONS_USAGE}`); return 2 }
        const { automations, error } = readAutomations()
        if (error) { io.err(`localcode: ${error}\n`); return 1 }
        const a = findAutomation(automations, key)
        if (!a) { io.err(`localcode: There is no automation named ${key}.\n`); return 1 }
        if (cmd === 'run') return await runFromCli(a, io, deps)
        removeAutomation(a.id)
        io.out(`Removed ${a.name}. Its chats stay.\n`)
        return 0
      }
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(AUTOMATIONS_USAGE)
        return cmd === undefined ? 2 : 0
      default:
        io.err(`localcode: Unknown command ${cmd}.\n\n${AUTOMATIONS_USAGE}`)
        return 2
    }
  } catch (e) {
    if (e instanceof AutomationError) { io.err(`localcode: ${e.message}\n`); return 1 }
    throw e
  }
}
