// The clock of the automations, in the agent process of the desktop app (`localcode acp`). It runs
// what is due while LocalCode runs, and nothing when it does not: no system scheduler is touched.
//
// - A time that passed while LocalCode was not running (or the computer slept) is caught up once
//   when LocalCode is back, however many times passed: the run says it is a late one.
// - Only one process keeps the clock (a lock file next to the automations), so two windows or an
//   agent started by another editor never run the same automation twice.
// - The file is read again on every tick, so `localcode automations add` in a terminal takes
//   effect within a short while without a restart.

import * as fs from 'fs'
import * as path from 'path'
import { randomBytes } from 'crypto'
import { localcodeHome } from '../shared/home'
import { nextRun } from './schedule'
import { closeStaleRuns, markHandled, processAlive, readAutomations, type Automation } from './store'

/** Longest the clock sleeps before it looks at the file again. */
export const POLL_MS = 30_000
/** A run this much later than its time counts as caught up (LocalCode was not running then). */
export const LATE_MS = 2 * 60_000

export interface Due {
  automation: Automation
  /** The time it was due at. */
  slot: number
  /** Set when the time passed while LocalCode was not there: the run is a late one. */
  missed: boolean
}

export interface SchedulerDeps {
  /** Starts the run, and marks its time handled (startRunRecord or markHandled), so it runs once. */
  run(due: Due): void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  /** Default: a file in ~/.localcode. Tests can switch it off. */
  lock?: boolean
}

/** What is due at `now`, oldest first: each automation once, however many of its times passed. */
export function dueAutomations(list: readonly Automation[], now: number): Due[] {
  const out: Due[] = []
  for (const a of list) {
    if (!a.enabled) continue
    const slot = nextRun(a.schedule, a.handled)
    if (slot === null || slot > now) continue
    out.push({ automation: a, slot, missed: now - slot > LATE_MS })
  }
  return out.sort((x, y) => x.slot - y.slot)
}

/** When the next automation is due after `now`; null when none will be. */
export function nextDue(list: readonly Automation[], now: number): number | null {
  let best: number | null = null
  for (const a of list) {
    if (!a.enabled) continue
    const n = nextRun(a.schedule, Math.max(a.handled, now))
    if (n !== null && (best === null || n < best)) best = n
  }
  return best
}

const lockFile = () => path.join(localcodeHome(), 'automations.lock')

/** The lock that makes one process the clock. */
export class ClockLock {
  private readonly token = `${process.pid}:${randomBytes(6).toString('hex')}`
  private held = false

  /** True when this process keeps the clock (it took the lock now or holds it). */
  take(): boolean {
    const file = lockFile()
    try {
      const text = fs.readFileSync(file, 'utf-8').trim()
      if (text === this.token) return (this.held = true)
      // Another clock that still runs keeps it (another process, or another clock in this one).
      const pid = Number(text.split(':')[0])
      if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) {
        this.held = false
        return false
      }
      fs.unlinkSync(file)
    } catch { /* no lock, or it went meanwhile */ }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      // wx: only one process creates it.
      fs.writeFileSync(file, this.token, { flag: 'wx' })
      this.held = true
    } catch {
      this.held = false
    }
    return this.held
  }

  release(): void {
    if (!this.held) return
    this.held = false
    try {
      if (fs.readFileSync(lockFile(), 'utf-8').trim() === this.token) fs.unlinkSync(lockFile())
    } catch { /* gone already */ }
  }
}

export class Scheduler {
  private timer: unknown = null
  private stopped = true
  private readonly lock: ClockLock | null
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (t: unknown) => void
  /** Whether this process keeps the clock right now. */
  owner = false

  constructor(private readonly deps: SchedulerDeps) {
    this.lock = deps.lock === false ? null : new ClockLock()
    this.now = deps.now ?? Date.now
    this.setTimer = deps.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms)
      // The clock never keeps the process alive on its own.
      t.unref?.()
      return t
    })
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  }

  get running(): boolean {
    return !this.stopped
  }

  /** Starts the clock: runs what was missed (once each) and what is due, then waits for the next. */
  start(live: () => ReadonlySet<string> = () => new Set()): void {
    if (!this.stopped) return
    this.stopped = false
    this.live = live
    this.tick()
  }

  /** The automations changed (a client saved one): look again now. */
  poke(): void {
    if (this.stopped) return
    this.tick()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    this.lock?.release()
    this.owner = false
  }

  private live: () => ReadonlySet<string> = () => new Set()

  /** Runs what is due and sets the timer for the next look. */
  tick(): void {
    if (this.stopped) return
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    const wasOwner = this.owner
    this.owner = this.lock ? this.lock.take() : true
    const now = this.now()
    let wait = POLL_MS
    if (this.owner) {
      // Taking over the clock: runs a closed LocalCode left marked as running are over.
      if (!wasOwner) closeStaleRuns(this.live())
      const { automations, error } = readAutomations()
      if (!error) {
        for (const due of dueAutomations(automations, now)) {
          try {
            this.deps.run(due)
          } catch (e) {
            // Never again on every tick: the time counts as handled.
            console.warn('automation run failed to start:', e)
            try { markHandled(due.automation.id, now) } catch { /* the file broke */ }
          }
        }
        const next = nextDue(readAutomations().automations, this.now())
        if (next !== null) wait = Math.max(1000, Math.min(POLL_MS, next - this.now()))
      }
    }
    this.timer = this.setTimer(() => this.tick(), wait)
  }
}
