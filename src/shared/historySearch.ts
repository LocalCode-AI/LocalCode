// Ctrl+R: search the prompts you sent before, in every chat and folder. The
// prompts are the ones ↑ ↓ browse (~/.localcode/history.json, newest first,
// capped by ConfigManager.addHistory).

export interface HistoryMatch {
  /** The prompt as you sent it. */
  text: string
  /** Where the first search word starts in `text` (-1 with no query), to light it up. */
  at: number
  /** Length of that word. */
  len: number
}

/** Matches at most this many prompts; the list shows a page of them. */
const MAX_MATCHES = 200

/**
 * The prompts that contain every word of `query` (any case), newest first.
 * An empty query lists them all.
 */
export function searchHistory(history: readonly string[], query: string, limit = MAX_MATCHES): HistoryMatch[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const out: HistoryMatch[] = []
  const seen = new Set<string>()
  for (const text of history) {
    if (typeof text !== 'string' || !text.trim() || seen.has(text)) continue
    const lower = text.toLowerCase()
    if (!words.every((w) => lower.includes(w))) continue
    seen.add(text)
    out.push({ text, at: words.length ? lower.indexOf(words[0]) : -1, len: words[0]?.length ?? 0 })
    if (out.length >= limit) break
  }
  return out
}

/**
 * One row of the list: the prompt on one line (line breaks shown as ↵), cut
 * to `width` so the matched word stays in view.
 */
export function matchRow(m: HistoryMatch, width: number): { before: string; hit: string; after: string } {
  const flat = m.text.replace(/\r?\n/g, '↵').replace(/[\x00-\x1f\x7f]/g, ' ')
  const w = Math.max(4, width)
  if (m.at < 0 || m.len === 0) return { before: cut(flat, w), hit: '', after: '' }
  // The text before the match keeps a little context; a long lead is shortened with …
  let start = 0
  const lead = Math.min(12, Math.floor(w / 4))
  if (m.at + m.len > w && m.at > lead) start = m.at - lead
  const shown = (start > 0 ? '…' : '') + flat.slice(start)
  const at = m.at - start + (start > 0 ? 1 : 0)
  const before = shown.slice(0, at)
  const hit = shown.slice(at, at + m.len)
  const after = shown.slice(at + m.len)
  const room = w - before.length - hit.length
  if (room < 0) return { before: cut(before + hit, w), hit: '', after: '' }
  return { before, hit, after: cut(after, room) }
}

function cut(s: string, w: number): string {
  return s.length > w ? s.slice(0, Math.max(0, w - 1)) + '…' : s
}
