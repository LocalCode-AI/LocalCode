// Automations: tasks LocalCode runs on a schedule while it runs (src/automations/scheduler.ts).
// They live in ~/.localcode/automations.json, written whole (temp file, then rename) by the agent
// and by `localcode automations`. Every run starts a new chat; the newest runs are kept here with
// the chat each one ran in.

import * as fs from 'fs'
import * as path from 'path'
import { randomBytes } from 'crypto'
import { localcodeHome } from '../shared/home'
import { ACP_COMMANDS } from '../acp/commands'
import { parseSchedule, type Schedule } from './schedule'

export type AutomationMode = 'build' | 'plan'
/** How a run ended; `running` while it runs, `skipped` when the run before it still ran. */
export type RunResult = 'running' | 'done' | 'failed' | 'cancelled' | 'skipped'
/** Who started a run: its schedule, Run now in a client, or `localcode automations run`. */
export type RunTrigger = 'schedule' | 'manual' | 'cli'

export interface RunRecord {
  /** Its own id, so its end finds it again. */
  id: string
  at: number
  /** The chat it ran in; null when it never started one. */
  chatId: string | null
  result: RunResult
  by: RunTrigger
  /** It ran late, once, for a time LocalCode was not running at. */
  missed?: number
  /** Why it failed or was skipped, in a sentence. */
  note?: string
  /** The process it runs in, so a run whose process went away is not shown as running forever. */
  pid?: number
}

export interface Automation {
  id: string
  name: string
  /** The project folder the run's chat works in. */
  cwd: string
  /** What the chat is asked: a prompt, or your own /command (or /review). */
  prompt: string
  schedule: Schedule
  mode: AutomationMode
  /** What may run without asking, as --allow words in script mode: edit, shell, git, web, a tool, a command. */
  allow: string[]
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** Every time the schedule named up to here is handled: it ran, was skipped, or was caught up. */
  handled: number
  /** The newest first. */
  runs: RunRecord[]
}

/** What a client or the CLI may set; the rest is the store's. */
export interface AutomationInput {
  name?: unknown
  cwd?: unknown
  prompt?: unknown
  schedule?: unknown
  mode?: unknown
  allow?: unknown
  enabled?: unknown
}

export const RUNS_KEPT = 20
export const NAME_MAX = 60
export const PROMPT_MAX = 20_000
export const ALLOW_MAX = 20
const ALLOW_ITEM_MAX = 200
const AUTOMATIONS_MAX = 200
const ID_RE = /^a_[a-z0-9]{12}$/
const RUN_ID_RE = /^r_[a-z0-9]{12}$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

export const isAutomationId = (id: unknown): id is string => typeof id === 'string' && ID_RE.test(id)

function token(prefix: string): string {
  let s = ''
  for (const b of randomBytes(12)) s += (b % 36).toString(36)
  return prefix + s
}

export const automationsFile = () => path.join(localcodeHome(), 'automations.json')

export class AutomationError extends Error {}

/** The built-in commands a run cannot be: they act on a chat, not on a task. /review is one it can. */
function refusedCommand(prompt: string): string | null {
  const m = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(prompt.trim())
  if (!m) return null
  const name = m[1].toLowerCase()
  if (name === 'review') return null
  return ACP_COMMANDS.some((c) => c.name === name) ? name : null
}

const MODES: readonly AutomationMode[] = ['build', 'plan']
const RESULTS: readonly RunResult[] = ['running', 'done', 'failed', 'cancelled', 'skipped']
const TRIGGERS: readonly RunTrigger[] = ['schedule', 'manual', 'cli']

function validRun(r: any): RunRecord | null {
  if (!r || typeof r !== 'object' || !RUN_ID_RE.test(r.id) || typeof r.at !== 'number' || !RESULTS.includes(r.result)) return null
  return {
    id: r.id, at: r.at, chatId: typeof r.chatId === 'string' ? r.chatId : null, result: r.result,
    by: TRIGGERS.includes(r.by) ? r.by : 'schedule',
    ...(typeof r.missed === 'number' ? { missed: r.missed } : {}),
    ...(typeof r.note === 'string' ? { note: r.note.slice(0, 300) } : {}),
    ...(Number.isInteger(r.pid) ? { pid: r.pid } : {}),
  }
}

/** One automation from the file; null when it is not one (it is left out, never run). */
function validAutomation(a: any): Automation | null {
  if (!a || typeof a !== 'object' || !isAutomationId(a.id)) return null
  if (typeof a.name !== 'string' || !a.name.trim() || typeof a.cwd !== 'string' || !path.isAbsolute(a.cwd)) return null
  if (typeof a.prompt !== 'string' || !a.prompt.trim()) return null
  const schedule = parseSchedule(a.schedule, typeof a.createdAt === 'number' ? a.createdAt : 0)
  if ('error' in schedule) return null
  return {
    id: a.id, name: a.name.slice(0, NAME_MAX), cwd: a.cwd, prompt: a.prompt.slice(0, PROMPT_MAX), schedule,
    mode: MODES.includes(a.mode) ? a.mode : 'build',
    allow: Array.isArray(a.allow) ? a.allow.filter((x: unknown): x is string => typeof x === 'string' && !!x.trim()).slice(0, ALLOW_MAX) : [],
    enabled: a.enabled !== false,
    createdAt: typeof a.createdAt === 'number' ? a.createdAt : 0,
    updatedAt: typeof a.updatedAt === 'number' ? a.updatedAt : 0,
    handled: typeof a.handled === 'number' ? a.handled : typeof a.createdAt === 'number' ? a.createdAt : 0,
    runs: Array.isArray(a.runs) ? a.runs.map(validRun).filter((r: RunRecord | null): r is RunRecord => r !== null).slice(0, RUNS_KEPT) : [],
  }
}

export interface StoreRead {
  automations: Automation[]
  /** The file is there but cannot be read: nothing is written over it. */
  error?: string
}

/** The automations on disk; none when there is no file. */
export function readAutomations(): StoreRead {
  let text: string
  try {
    text = fs.readFileSync(automationsFile(), 'utf-8')
  } catch (e: any) {
    return e?.code === 'ENOENT' ? { automations: [] } : { automations: [], error: `Could not read ${automationsFile()}: ${e?.message ?? e}` }
  }
  try {
    const o = JSON.parse(text)
    if (!o || typeof o !== 'object' || o.version !== 1 || !Array.isArray(o.automations)) throw new Error('not an automations file')
    return { automations: o.automations.map(validAutomation).filter((a: Automation | null): a is Automation => a !== null) }
  } catch (e: any) {
    return { automations: [], error: `${automationsFile()} is not valid (${e?.message ?? e}). Fix or delete it.` }
  }
}

function write(list: Automation[]): void {
  const file = automationsFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // Write then rename, so a crash never leaves half a file.
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, automations: list }, null, 2), 'utf-8')
  fs.renameSync(tmp, file)
}

/** Reads, changes and writes the whole list; refuses when the file cannot be read. */
export function updateAutomations<T>(fn: (list: Automation[]) => T): T {
  const read = readAutomations()
  if (read.error) throw new AutomationError(read.error)
  const out = fn(read.automations)
  write(read.automations)
  return out
}

/** By id, or by name (any case). */
export function findAutomation(list: readonly Automation[], key: string): Automation | undefined {
  const k = key.trim().toLowerCase()
  return list.find((a) => a.id === key) ?? list.find((a) => a.name.toLowerCase() === k)
}

function cleanText(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || !v.trim()) throw new AutomationError(`${what} is required.`)
  const t = v.trim()
  if (t.length > max) throw new AutomationError(`${what} is longer than ${max} characters.`)
  return t
}

/** The fields of `input` checked, over `base` for an edit. Throws an AutomationError that says what is wrong. */
export function checkInput(input: AutomationInput, base: Automation | null, others: readonly Automation[], now = Date.now()): Omit<Automation, 'id' | 'createdAt' | 'updatedAt' | 'handled' | 'runs'> {
  const name = input.name !== undefined || !base ? cleanText(input.name, 'A name', NAME_MAX) : base.name
  if (CONTROL.test(name)) throw new AutomationError('The name cannot hold control characters.')
  if (others.some((a) => a.id !== base?.id && a.name.toLowerCase() === name.toLowerCase())) throw new AutomationError(`There is an automation named ${name} already.`)

  let cwd = base?.cwd ?? ''
  if (input.cwd !== undefined || !base) {
    if (typeof input.cwd !== 'string' || !path.isAbsolute(input.cwd)) throw new AutomationError('The project folder must be an absolute path.')
    cwd = path.resolve(input.cwd)
    let dir = false
    try { dir = fs.statSync(cwd).isDirectory() } catch { /* below */ }
    if (!dir) throw new AutomationError(`The folder ${cwd} does not exist.`)
  }

  const prompt = input.prompt !== undefined || !base ? cleanText(input.prompt, 'A prompt', PROMPT_MAX) : base.prompt
  const refused = refusedCommand(prompt)
  if (refused) throw new AutomationError(`/${refused} acts on a chat and cannot run as an automation. Use a prompt, /review or your own command.`)

  let schedule = base?.schedule
  if (input.schedule !== undefined || !base) {
    const s = parseSchedule(input.schedule, now)
    if ('error' in s) throw new AutomationError(s.error)
    // A one-time run that is over may stay as it is; a new one must still come.
    if (s.kind === 'once' && s.at <= now && JSON.stringify(s) !== JSON.stringify(base?.schedule)) throw new AutomationError('That time has passed.')
    schedule = s
  }

  let mode = base?.mode ?? 'build'
  if (input.mode !== undefined) {
    if (!MODES.includes(input.mode as AutomationMode)) throw new AutomationError('The mode is build or plan.')
    mode = input.mode as AutomationMode
  }

  let allow = base?.allow ?? []
  if (input.allow !== undefined) {
    if (!Array.isArray(input.allow) || !input.allow.every((x) => typeof x === 'string')) throw new AutomationError('What may run without asking is a list of words or commands.')
    allow = [...new Set((input.allow as string[]).map((x) => x.trim()).filter(Boolean))]
    if (allow.length > ALLOW_MAX) throw new AutomationError(`At most ${ALLOW_MAX} entries may run without asking.`)
    if (allow.some((x) => x.length > ALLOW_ITEM_MAX || CONTROL.test(x))) throw new AutomationError('An entry of what may run without asking is too long or holds control characters.')
  }

  let enabled = base?.enabled ?? true
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new AutomationError('On takes true or false.')
    enabled = input.enabled
  }
  return { name, cwd, prompt, schedule: schedule!, mode, allow, enabled }
}

/** Adds an automation; returns it. */
export function addAutomation(input: AutomationInput, now = Date.now()): Automation {
  return updateAutomations((list) => {
    if (list.length >= AUTOMATIONS_MAX) throw new AutomationError(`There are ${AUTOMATIONS_MAX} automations already.`)
    const a: Automation = { id: token('a_'), ...checkInput(input, null, list, now), createdAt: now, updatedAt: now, handled: now, runs: [] }
    list.push(a)
    return a
  })
}

/**
 * Changes an automation. A new schedule, or turning it on, starts counting from now: what it would
 * have run before is not caught up.
 */
export function editAutomation(id: string, input: AutomationInput, now = Date.now()): Automation {
  return updateAutomations((list) => {
    const a = list.find((x) => x.id === id)
    if (!a) throw new AutomationError('That automation is gone.')
    const next = checkInput(input, a, list, now)
    const restart = JSON.stringify(next.schedule) !== JSON.stringify(a.schedule) || (next.enabled && !a.enabled)
    Object.assign(a, next, { updatedAt: now }, restart ? { handled: now } : {})
    return { ...a }
  })
}

export function removeAutomation(id: string): boolean {
  return updateAutomations((list) => {
    const i = list.findIndex((x) => x.id === id)
    if (i < 0) return false
    list.splice(i, 1)
    return true
  })
}

/** Records a run that starts (newest first, the oldest dropped); returns its record. */
export function startRunRecord(id: string, run: Omit<RunRecord, 'id'>, handled?: number): RunRecord | null {
  return updateAutomations((list) => {
    const a = list.find((x) => x.id === id)
    if (!a) return null
    const r: RunRecord = { id: token('r_'), ...run }
    a.runs = [r, ...a.runs].slice(0, RUNS_KEPT)
    if (handled !== undefined) a.handled = Math.max(a.handled, handled)
    return { ...r }
  })
}

/** Changes a run's record (its chat, its end). */
export function updateRunRecord(id: string, runId: string, change: Partial<Omit<RunRecord, 'id'>>): void {
  try {
    updateAutomations((list) => {
      const r = list.find((x) => x.id === id)?.runs.find((x) => x.id === runId)
      if (!r) return
      Object.assign(r, change)
      if (r.result !== 'running') delete r.pid
    })
  } catch { /* the file broke meanwhile: the chat still has the run */ }
}

/** Marks the slots up to `handled` as handled, without a run (an automation turned off meanwhile). */
export function markHandled(id: string, handled: number): void {
  updateAutomations((list) => {
    const a = list.find((x) => x.id === id)
    if (a) a.handled = Math.max(a.handled, handled)
  })
}

/** Whether process `pid` still runs. */
export function processAlive(pid: number): boolean {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    // EPERM: it runs, as another user.
    return e?.code === 'EPERM'
  }
}

/**
 * Runs still marked running whose process is gone (LocalCode was closed during the run) end as
 * cancelled. `live`: runs this process runs right now, by run id.
 */
export function closeStaleRuns(live: ReadonlySet<string> = new Set()): void {
  const read = readAutomations()
  if (read.error) return
  const stale = read.automations.some((a) => a.runs.some((r) => r.result === 'running' && !live.has(r.id) && !(r.pid && r.pid !== process.pid && processAlive(r.pid))))
  if (!stale) return
  updateAutomations((list) => {
    for (const a of list) {
      for (const r of a.runs) {
        if (r.result !== 'running' || live.has(r.id) || (r.pid && r.pid !== process.pid && processAlive(r.pid))) continue
        r.result = 'cancelled'
        r.note = 'LocalCode stopped during the run.'
        delete r.pid
      }
    }
  })
}
