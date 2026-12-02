// When an automation runs: a small, checked format instead of cron. Four kinds:
//
//   { kind: 'daily',    time: 'HH:MM' }         every day at that local time
//   { kind: 'weekdays', time: 'HH:MM' }         Monday to Friday at that local time
//   { kind: 'hours',    every: 1..24 }          every N hours (real hours, counted from `from`)
//   { kind: 'once',     at: <epoch ms> }        one time
//
// Times of day are local wall-clock times of this computer (its time zone, with its summer time):
// a time that does not exist on the day the clocks go forward runs when the clock passes it (02:30
// becomes 03:30), and a time that comes twice when they go back runs once.

export type Schedule =
  | { kind: 'daily'; time: string }
  | { kind: 'weekdays'; time: string }
  | { kind: 'hours'; every: number; from: number }
  | { kind: 'once'; at: number }

export const HOURS_MAX = 24
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const HOUR_MS = 3_600_000
/** Days looked ahead for the next weekday: a week covers every case. */
const DAYS_AHEAD = 8

/** "09:05" as hours and minutes; null when it is not a time of day. */
export function parseTime(s: unknown): { h: number; m: number } | null {
  if (typeof s !== 'string') return null
  const t = TIME.exec(s.trim())
  return t ? { h: Number(t[1]), m: Number(t[2]) } : null
}

/**
 * A schedule as the user (or a client) sent it, checked; an error sentence when it is none.
 * `now` fills in where an every-N-hours schedule counts from when it does not say.
 */
export function parseSchedule(v: unknown, now = Date.now()): Schedule | { error: string } {
  const o = v as Record<string, unknown> | null
  if (!o || typeof o !== 'object') return { error: 'A schedule is required.' }
  switch (o.kind) {
    case 'daily':
    case 'weekdays': {
      const t = parseTime(o.time)
      if (!t) return { error: 'The time must look like 09:00 (24 hours).' }
      return { kind: o.kind, time: `${String(t.h).padStart(2, '0')}:${String(t.m).padStart(2, '0')}` }
    }
    case 'hours': {
      const every = typeof o.every === 'number' ? o.every : typeof o.every === 'string' ? Number(o.every) : NaN
      if (!Number.isInteger(every) || every < 1 || every > HOURS_MAX) return { error: `Every N hours takes a whole number from 1 to ${HOURS_MAX}.` }
      const from = typeof o.from === 'number' && Number.isFinite(o.from) ? o.from : now
      return { kind: 'hours', every, from }
    }
    case 'once': {
      const at = typeof o.at === 'number' ? o.at : typeof o.at === 'string' ? Date.parse(o.at) : NaN
      if (!Number.isFinite(at)) return { error: 'Once needs a date and time.' }
      return { kind: 'once', at }
    }
    default:
      return { error: 'The schedule is daily, weekdays, hours or once.' }
  }
}

const isWeekday = (d: Date) => d.getDay() >= 1 && d.getDay() <= 5

/**
 * The first time after `after` (strictly later) that the schedule runs; null when it never runs
 * again (a one-time schedule that is past).
 */
export function nextRun(s: Schedule, after: number): number | null {
  switch (s.kind) {
    case 'once':
      return s.at > after ? s.at : null
    case 'hours': {
      const step = s.every * HOUR_MS
      if (after < s.from) return s.from
      return s.from + (Math.floor((after - s.from) / step) + 1) * step
    }
    case 'daily':
    case 'weekdays': {
      const { h, m } = parseTime(s.time)!
      const start = new Date(after)
      for (let i = 0; i <= DAYS_AHEAD; i++) {
        // Each calendar day has exactly one such time, also on the days the clocks change.
        const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, h, m, 0, 0)
        if (s.kind === 'weekdays' && !isWeekday(day)) continue
        if (day.getTime() > after) return day.getTime()
      }
      return null
    }
  }
}

const pad = (n: number) => String(n).padStart(2, '0')

/** A local date and time as 2026-12-02 09:00. */
export function stamp(t: number): string {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The schedule in words: "Daily at 09:00", "Weekdays at 09:00", "Every 4 hours", "Once on 2026-12-24 18:00". */
export function scheduleText(s: Schedule): string {
  switch (s.kind) {
    case 'daily': return `Daily at ${s.time}`
    case 'weekdays': return `Weekdays at ${s.time}`
    case 'hours': return s.every === 1 ? 'Every hour' : `Every ${s.every} hours`
    case 'once': return `Once on ${stamp(s.at)}`
  }
}
