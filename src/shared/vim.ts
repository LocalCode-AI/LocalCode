// Vim keys for the prompt (setting "vim mode", /vim toggles it), as pure
// functions next to lineEditor: the app stays the only keyboard listener.
//
//   normal   h j k l  w b e  0 $   x  dd  cw   i a A I o   u   enter sends
//   insert   types like the plain prompt; esc goes back to normal
//
// j and k on the first or last row browse the prompt history, as ↑ ↓ do.

import { editKey, EditorState, KeyInfo } from './lineEditor'

export type VimMode = 'normal' | 'insert'

export interface VimState {
  mode: VimMode
  /** The first key of a two-key command (d of dd, c of cw). */
  pending: '' | 'd' | 'c'
  /** Prompt states before each change, newest last, for u. */
  undo: EditorState[]
}

export type VimResult =
  | { kind: 'edit'; state: EditorState; vim: VimState }
  | { kind: 'submit'; vim: VimState }
  /** j / k (or ↑ ↓) on the first or last row: the app browses history. */
  | { kind: 'edge'; dir: -1 | 1; vim: VimState }
  /** A key the editor does not use (ctrl and alt combinations): the app's. */
  | { kind: 'ignored'; vim: VimState }

/** A fresh vim state: typing starts in insert mode, like the plain prompt. */
export const vimStart = (): VimState => ({ mode: 'insert', pending: '', undo: [] })

/** Undo steps kept; older ones are dropped. */
const UNDO_MAX = 100
/**
 * Plain text that arrives in normal mode is commands ("dd" typed fast comes
 * in one piece). Text with a line break, or longer than this, is a paste and
 * goes into the prompt as text.
 */
const PASTE_MIN = 16

const lineStart = (v: string, c: number) => v.lastIndexOf('\n', c - 1) + 1
const lineEnd = (v: string, c: number) => {
  const i = v.indexOf('\n', c)
  return i === -1 ? v.length : i
}
/** In normal mode the cursor sits on a character, never past the end of its line. */
const lastCol = (v: string, c: number) => Math.max(lineStart(v, c), lineEnd(v, c) - 1)

type CharClass = 0 | 1 | 2 // space, word, punctuation
const cls = (ch: string | undefined): CharClass => (ch === undefined || /\s/.test(ch) ? 0 : /\w/.test(ch) ? 1 : 2)

/** w: the start of the next word (a run of letters, or of punctuation). */
export function nextWordStart(v: string, c: number): number {
  let i = c
  const k = cls(v[i])
  if (k !== 0) while (i < v.length && cls(v[i]) === k) i++
  while (i < v.length && cls(v[i]) === 0) i++
  return i
}

/** b: the start of this word, or of the one before. */
export function prevWordStart(v: string, c: number): number {
  let i = c
  while (i > 0 && cls(v[i - 1]) === 0) i--
  if (i === 0) return 0
  const k = cls(v[i - 1])
  while (i > 0 && cls(v[i - 1]) === k) i--
  return i
}

/** e: the last character of this word, or of the next one. */
export function wordEnd(v: string, c: number): number {
  let i = c + 1
  while (i < v.length && cls(v[i]) === 0) i++
  if (i >= v.length) return Math.max(0, v.length - 1)
  const k = cls(v[i])
  while (i + 1 < v.length && cls(v[i + 1]) === k) i++
  return i
}

/** The last character of the run (word, punctuation or space) the cursor is on. */
function endOfRun(v: string, c: number): number {
  const k = cls(v[c])
  let i = c
  while (i + 1 < v.length && cls(v[i + 1]) === k) i++
  return i
}

const pushUndo = (vim: VimState, before: EditorState): VimState => ({
  ...vim,
  undo: [...vim.undo, before].slice(-UNDO_MAX),
})

/**
 * Apply one keypress in vim mode. `width` is the text area's width, for j and
 * k between wrapped rows.
 */
export function vimKey(editor: EditorState, vim: VimState, input: string, key: KeyInfo, width: number): VimResult {
  const s: EditorState = { value: editor.value, cursor: Math.max(0, Math.min(editor.value.length, editor.cursor)) }

  if (vim.mode === 'insert') {
    if (key.escape) {
      // Back to normal: the cursor steps onto the last character typed, as in vim.
      const c = s.cursor > lineStart(s.value, s.cursor) ? s.cursor - 1 : s.cursor
      return { kind: 'edit', state: { value: s.value, cursor: c }, vim: { ...vim, mode: 'normal', pending: '' } }
    }
    const r = editKey(s, input, key, width)
    if (r.kind === 'edit') return { kind: 'edit', state: r.state, vim }
    if (r.kind === 'submit') return { kind: 'submit', vim: vimStart() }
    if (r.kind === 'edge') return { kind: 'edge', dir: r.dir, vim }
    return { kind: 'ignored', vim }
  }

  // ── Normal mode ──
  if (key.escape) return { kind: 'edit', state: s, vim: { ...vim, pending: '' } }
  if (key.return && !key.meta) return { kind: 'submit', vim: vimStart() }

  // Arrows, home/end and the ctrl edits work as in the plain prompt; typed text does not.
  const plain = !!input && !key.ctrl && !key.meta && !key.tab && /^[^\x00-\x1f\x7f]+$/.test(input)
  if (!plain) {
    if (key.backspace || key.delete) return normal(s, vim, 'h', width)
    const r = editKey(s, input, key, width)
    if (r.kind === 'edit') {
      const changed = r.state.value !== s.value
      const next = changed ? pushUndo(vim, s) : vim
      return { kind: 'edit', state: { value: r.state.value, cursor: Math.min(r.state.cursor, lastCol(r.state.value, r.state.cursor)) }, vim: { ...next, pending: '' } }
    }
    if (r.kind === 'submit') return { kind: 'submit', vim: vimStart() }
    if (r.kind === 'edge') return { kind: 'edge', dir: r.dir, vim: { ...vim, pending: '' } }
    return { kind: 'ignored', vim }
  }

  // A paste: text, not commands.
  if (input.length > PASTE_MIN) {
    const value = s.value.slice(0, s.cursor) + input + s.value.slice(s.cursor)
    return { kind: 'edit', state: { value, cursor: s.cursor + input.length }, vim: { ...pushUndo(vim, s), pending: '' } }
  }

  // Several keys at once ("dd" typed fast): one after the other.
  let cur: VimResult = { kind: 'edit', state: s, vim }
  for (const ch of input) {
    if (cur.kind !== 'edit') break
    if (cur.vim.mode === 'insert') {
      // i, a, o … earlier in the same piece: the rest is text.
      const r = vimKey(cur.state, cur.vim, ch, {}, width)
      cur = r
      continue
    }
    cur = normal(cur.state, cur.vim, ch, width)
  }
  return cur
}

/** One normal-mode command key. */
function normal(s: EditorState, vim: VimState, ch: string, width: number): VimResult {
  const { value: v, cursor: c } = s
  const move = (cursor: number): VimResult => ({ kind: 'edit', state: { value: v, cursor }, vim: { ...vim, pending: '' } })
  const change = (next: EditorState, mode: VimMode = 'normal'): VimResult => {
    const cursor = mode === 'normal' ? Math.min(next.cursor, lastCol(next.value, next.cursor)) : next.cursor
    return { kind: 'edit', state: { value: next.value, cursor }, vim: { ...pushUndo(vim, s), mode, pending: '' } }
  }
  const insertAt = (cursor: number): VimResult => ({
    kind: 'edit',
    state: { value: v, cursor },
    // The whole insert is one undo step.
    vim: { ...pushUndo(vim, s), mode: 'insert', pending: '' },
  })

  // Second key of dd / cw.
  if (vim.pending === 'd') {
    if (ch !== 'd') return move(c)
    if (!v) return move(0)
    const start = lineStart(v, c)
    const end = lineEnd(v, c)
    // The line and one line break (the one after it, or before it on the last line).
    const from = end < v.length ? start : Math.max(0, start - 1)
    const to = end < v.length ? end + 1 : end
    const value = v.slice(0, from) + v.slice(to)
    const at = Math.min(from === start ? start : lineStart(value, Math.max(0, from)), value.length)
    return change({ value, cursor: at })
  }
  if (vim.pending === 'c') {
    if (ch !== 'w') return move(c)
    if (!v) return insertAt(0)
    // cw changes to the end of the word (vim's own exception: not up to the next one).
    const to = cls(v[c]) === 0 ? nextWordStart(v, c) : endOfRun(v, c) + 1
    const end = Math.max(c, Math.min(to, lineEnd(v, c)))
    return change({ value: v.slice(0, c) + v.slice(end), cursor: c }, 'insert')
  }

  switch (ch) {
    case 'h':
      return move(Math.max(lineStart(v, c), c - 1))
    case 'l':
      return move(Math.min(lastCol(v, c), c + 1))
    case 'j':
    case 'k': {
      const r = editKey(s, '', ch === 'j' ? { downArrow: true } : { upArrow: true }, width)
      if (r.kind === 'edit') return move(Math.min(r.state.cursor, lastCol(v, r.state.cursor)))
      if (r.kind === 'edge') return { kind: 'edge', dir: r.dir, vim: { ...vim, pending: '' } }
      return move(c)
    }
    case 'w':
      return move(Math.min(nextWordStart(v, c), Math.max(0, v.length - 1)))
    case 'b':
      return move(prevWordStart(v, c))
    case 'e':
      return move(wordEnd(v, c))
    case '0':
      return move(lineStart(v, c))
    case '$':
      return move(lastCol(v, c))
    case 'x': {
      if (c >= lineEnd(v, c)) return move(c)
      return change({ value: v.slice(0, c) + v.slice(c + 1), cursor: c })
    }
    case 'd':
    case 'c':
      return { kind: 'edit', state: s, vim: { ...vim, pending: ch } }
    case 'i':
      return insertAt(c)
    case 'a':
      return insertAt(Math.min(lineEnd(v, c), c + (v ? 1 : 0)))
    case 'A':
      return insertAt(lineEnd(v, c))
    case 'I': {
      let i = lineStart(v, c)
      while (i < lineEnd(v, c) && /[ \t]/.test(v[i])) i++
      return insertAt(i)
    }
    case 'o': {
      const end = lineEnd(v, c)
      return change({ value: v.slice(0, end) + '\n' + v.slice(end), cursor: end + 1 }, 'insert')
    }
    case 'u': {
      const prev = vim.undo[vim.undo.length - 1]
      if (!prev) return move(c)
      return {
        kind: 'edit',
        state: { value: prev.value, cursor: Math.min(prev.cursor, lastCol(prev.value, prev.cursor)) },
        vim: { ...vim, undo: vim.undo.slice(0, -1), pending: '' },
      }
    }
    default:
      // Any other key does nothing in normal mode (and never types).
      return move(c)
  }
}

