// The terminal bell: when you look away while a task runs, the terminal tells you that it is
// done or that a permission question waits. Most terminals then flash, beep, or mark the tab.

export const BELL = '\x07'

/** A finished task only rings when it ran at least this long: a quick answer is watched anyway. */
export const BELL_MIN_TURN_MS = 5_000
/** Events closer together than this ring once. */
export const BELL_GAP_MS = 2_000

interface Options {
  ring: () => void
  /** Read at each event, so turning the setting off takes effect at once. */
  enabled: () => boolean
  now?: () => number
}

/** Follows the run and the permission card and rings on their news. */
export class TurnBell {
  private running = false
  private waiting = false
  private startedAt = 0
  private stopped = false
  private lastRing = -Infinity
  private readonly now: () => number

  constructor(private readonly opts: Options) {
    this.now = opts.now ?? Date.now
  }

  /** Call with the current state whenever it may have changed. */
  update(running: boolean, waiting: boolean): void {
    const t = this.now()
    if (running && !this.running) {
      this.startedAt = t
      this.stopped = false
    }
    const finished = this.running && !running && !this.stopped && t - this.startedAt >= BELL_MIN_TURN_MS
    const asked = waiting && !this.waiting
    this.running = running
    this.waiting = waiting
    if (finished || asked) this.ring(t)
  }

  /** You stopped the run yourself: its end is no news. */
  cancel(): void {
    this.stopped = true
  }

  private ring(t: number): void {
    if (t - this.lastRing < BELL_GAP_MS || !this.opts.enabled()) return
    this.lastRing = t
    try {
      this.opts.ring()
    } catch {
      // A closed terminal stream: nothing to tell.
    }
  }
}
