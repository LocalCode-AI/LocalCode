// A file change split into hunks, so a permission card can take some of them.
//
// The diff is line based (Myers). A hunk is one run of changed lines; two runs
// with only blank lines between them stay one hunk, so a rewrite does not fall
// apart into dozens of one-line pieces. Lines keep a "\r" of CRLF files, so
// joining them again gives the file back byte for byte.
//
// Applying a subset only ever writes the accepted hunks of the diff the user
// saw: against the version shown, or, when the file changed since, at the one
// place each hunk's lines and their context still match. Anything less certain
// writes nothing.

export interface Hunk {
  /** 1-based line in the old text where the removed lines start (an insertion: the line it goes before). */
  oldStart: number
  /** 1-based line in the new text where the added lines start. */
  newStart: number
  /** Lines this hunk removes (blank lines between two merged runs appear here and in newLines). */
  oldLines: string[]
  /** Lines this hunk adds. */
  newLines: string[]
  /** Unchanged lines just before it, for display; never repeats the previous hunk's `after`. */
  before: string[]
  /** Unchanged lines just after it, for display. */
  after: string[]
}

/** Unchanged lines shown (and matched) around a hunk. */
export const HUNK_CONTEXT = 3
/** Most edit steps the diff searches before treating the rest as one change. */
const MAX_EDIT_STEPS = 2000
/** Longest text (in lines) split into hunks at all. */
const MAX_LINES = 50_000

export const splitLines = (text: string): string[] => text.split('\n')
const joinLines = (lines: string[]): string => lines.join('\n')
const blank = (line: string) => line.trim() === ''

/**
 * Pairs of equal lines (index in a, index in b), in order, for the shortest
 * edit script (Myers). null when it takes more than `limit` edit steps.
 */
function matches(a: string[], b: string[], limit: number): Array<[number, number]> | null {
  const n = a.length
  const m = b.length
  const max = n + m
  if (max === 0) return []
  const off = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    if (d > limit) return null
    // The state before step d, for k in [-d-1, d+1].
    trace.push(v.slice(off - d - 1, off + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) { x++; y++ }
      v[off + k] = x
      if (x >= n && y >= m) return backtrack(trace, n, m)
    }
  }
  return null
}

function backtrack(trace: Int32Array[], n: number, m: number): Array<[number, number]> {
  const pairs: Array<[number, number]> = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d]
    const at = (k: number) => v[k + d + 1]
    const k = x - y
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) { x--; y--; pairs.push([x, y]) }
    x = prevX
    y = prevY
  }
  return pairs.reverse()
}

/** A run of changed lines: a[a0..a1) became b[b0..b1). */
interface Run { a0: number; a1: number; b0: number; b1: number }

function changedRuns(a: string[], b: string[]): Run[] {
  // The common start and end need no search.
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  const pairs = matches(midA, midB, MAX_EDIT_STEPS)
    ?? [] // too different: the middle is one change
  const runs: Run[] = []
  let i = 0
  let j = 0
  for (const [pi, pj] of [...pairs, [midA.length, midB.length] as [number, number]]) {
    if (pi > i || pj > j) runs.push({ a0: pre + i, a1: pre + pi, b0: pre + j, b1: pre + pj })
    i = pi + 1
    j = pj + 1
  }
  // Runs with only blank lines between them are one change.
  const merged: Run[] = []
  for (const run of runs) {
    const last = merged[merged.length - 1]
    if (last && a.slice(last.a1, run.a0).every(blank)) {
      last.a1 = run.a1
      last.b1 = run.b1
    } else merged.push({ ...run })
  }
  return merged
}

/** The hunks that turn `oldText` into `newText`; [] when they are equal. */
export function computeHunks(oldText: string, newText: string): Hunk[] {
  if (oldText === newText) return []
  const a = splitLines(oldText)
  const b = splitLines(newText)
  const runs = a.length + b.length > MAX_LINES
    ? [{ a0: 0, a1: a.length, b0: 0, b1: b.length }]
    : changedRuns(a, b)
  let shownUpTo = 0 // old lines before this index are already on screen
  return runs.map((run, idx) => {
    const next = runs[idx + 1]
    const afterEnd = Math.min(run.a1 + HUNK_CONTEXT, next ? next.a0 : a.length)
    const beforeStart = Math.max(run.a0 - HUNK_CONTEXT, shownUpTo)
    shownUpTo = afterEnd
    return {
      oldStart: run.a0 + 1,
      newStart: run.b0 + 1,
      oldLines: a.slice(run.a0, run.a1),
      newLines: b.slice(run.b0, run.b1),
      before: a.slice(beforeStart, run.a0),
      after: a.slice(run.a1, afterEnd),
    }
  })
}

export type ApplyOutcome = { ok: true; content: string } | { ok: false; reason: string }

const sameLines = (xs: string[], at: number, ys: string[]) => ys.every((y, i) => xs[at + i] === y)

/**
 * `shown` with only the hunks in `accept` (indexes into `hunks`) applied.
 * `current`: the file as it is now, when it may have changed since `shown`
 * was read; each accepted hunk must then still match exactly once, with its
 * context, or nothing is applied.
 */
export function applyHunks(shown: string, hunks: Hunk[], accept: ReadonlySet<number>, current: string = shown): ApplyOutcome {
  const old = splitLines(shown)
  // The hunks must fit the version shown, in order, without overlap.
  let end = 0
  for (const h of hunks) {
    const at = h.oldStart - 1
    if (at < end || at + h.oldLines.length > old.length || !sameLines(old, at, h.oldLines)) {
      return { ok: false, reason: 'the change does not fit the file it was shown for' }
    }
    end = at + h.oldLines.length
  }

  if (current === shown) {
    const out: string[] = []
    let pos = 0
    hunks.forEach((h, i) => {
      const at = h.oldStart - 1
      out.push(...old.slice(pos, at), ...(accept.has(i) ? h.newLines : h.oldLines))
      pos = at + h.oldLines.length
    })
    out.push(...old.slice(pos))
    return { ok: true, content: joinLines(out) }
  }

  // The file changed since it was shown: place each accepted hunk by its lines
  // and full context in the version shown.
  const cur = splitLines(current)
  const places: Array<{ at: number; h: Hunk }> = []
  for (let i = 0; i < hunks.length; i++) {
    if (!accept.has(i)) continue
    const h = hunks[i]
    const at = h.oldStart - 1
    const lead = old.slice(Math.max(0, at - HUNK_CONTEXT), at)
    const trail = old.slice(at + h.oldLines.length, at + h.oldLines.length + HUNK_CONTEXT)
    const needle = [...lead, ...h.oldLines, ...trail]
    if (needle.length === 0) return { ok: false, reason: 'the file changed since you saw the change' }
    const hits: number[] = []
    for (let p = 0; p + needle.length <= cur.length && hits.length < 2; p++) {
      if (sameLines(cur, p, needle)) hits.push(p)
    }
    if (hits.length !== 1) return { ok: false, reason: 'the file changed since you saw the change' }
    const place = hits[0] + lead.length
    const prev = places[places.length - 1]
    if (prev && place < prev.at + prev.h.oldLines.length) return { ok: false, reason: 'the file changed since you saw the change' }
    places.push({ at: place, h })
  }
  const out = [...cur]
  for (const { at, h } of places.reverse()) out.splice(at, h.oldLines.length, ...h.newLines)
  return { ok: true, content: joinLines(out) }
}

/** Rejected hunk indexes as sent by a client: whole numbers in range, sorted, no repeats. null when malformed. */
export function parseRejected(raw: unknown, count: number): number[] | null {
  if (!Array.isArray(raw)) return null
  const out = new Set<number>()
  for (const x of raw) {
    if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x >= count) return null
    out.add(x)
  }
  return [...out].sort((p, q) => p - q)
}

const clip = (s: string, max = 60) => {
  const t = s.replace(/\r$/, '').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** One line per rejected hunk, for the model: where, and the first line it would have changed. */
export function describeHunk(h: Hunk, index: number): string {
  const removed = h.oldLines.find((l) => !blank(l))
  const added = h.newLines.find((l) => !blank(l))
  const where = h.oldLines.length > 1 ? `lines ${h.oldStart}-${h.oldStart + h.oldLines.length - 1}` : `line ${h.oldStart}`
  const what = [
    removed !== undefined ? `remove "${clip(removed)}"` : '',
    added !== undefined ? `add "${clip(added)}"` : '',
  ].filter(Boolean).join(', ') || 'blank lines'
  return `change ${index + 1} at ${where} (${what})`
}

/** What the model hears after a partly accepted change. */
export function rejectedNote(hunks: Hunk[], rejected: number[]): string {
  const list = rejected.map((i) => describeHunk(hunks[i], i)).join('; ')
  return `Applied ${hunks.length - rejected.length} of ${hunks.length} changes. The user rejected ${list}; ${rejected.length === 1 ? 'it was' : 'they were'} not written. Do not make ${rejected.length === 1 ? 'it' : 'them'} again unless the user asks.`
}
