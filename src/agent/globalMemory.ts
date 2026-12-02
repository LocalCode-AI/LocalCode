// Your notes for every project: the bullet points of ~/.localcode/LOCALCODE.md,
// which go with every task (projectInstructions.ts), in every project and in
// quick chats. "/remember --global <note>" (and "# !note" in the TUI) adds one;
// the desktop app lists, adds and removes them in Settings > Agent > Memory.
//
// A note is a top-level bullet point ("- note"). Anything else in the file
// (headings, prose, nested points) is yours and stays as it is: it is sent
// along, but never listed or changed here. A project's own rules win where
// they say otherwise, and the file has the same size budget as a project's.

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'fs'
import { localcodeHome } from '../shared/home'
import { MAX_CHARS, globalInstructionsPath } from './projectInstructions'
import { cleanNote } from './remember'

/** How the file is named to you, wherever your home is. */
export const GLOBAL_FILE_LABEL = '~/.localcode/LOCALCODE.md'
/** Most notes listed; a longer file still goes to the model, up to its budget. */
export const NOTES_MAX = 500

export const GLOBAL_USAGE = 'Nothing to remember. Type /remember --global and the note, e.g. /remember --global answer in German.'

/** A note: a bullet point at the start of a line. */
const NOTE_LINE = /^[-*+][ \t]+(.*\S)[ \t]*$/

export interface MemoryView {
  /** The file as named to you. */
  file: string
  /** Where it is on this computer, for the app's "Open" button. */
  path: string
  exists: boolean
  /** The notes, in the file's order. */
  notes: string[]
  /** Lines of other text (not notes, headings, blank lines or comments): edited in the file itself. */
  otherLines: number
  /** Characters in the file, and how many go with each task. */
  chars: number
  limit: number
}

export type GlobalRememberResult =
  | { ok: true; created: boolean; note: string; cutOff: boolean; already: boolean }
  | { ok: false; error: string }

function realFile(): string | null {
  const path = globalInstructionsPath()
  if (!existsSync(path)) return null
  const real = realpathSync(path)
  if (!statSync(real).isFile()) throw new Error(`${GLOBAL_FILE_LABEL} is not a file.`)
  return real
}

function readText(): string | null {
  const real = realFile()
  return real === null ? null : readFileSync(real, 'utf8')
}

/** The notes in `text`, each with the line it is on. */
function notesOf(text: string): Array<{ note: string; line: number }> {
  const out: Array<{ note: string; line: number }> = []
  text.split(/\r?\n/).forEach((l, line) => {
    const m = NOTE_LINE.exec(l)
    if (m) out.push({ note: m[1], line })
  })
  return out
}

/** Lines that are neither notes nor the frame around them. */
function otherLines(text: string): number {
  let inComment = false
  let n = 0
  for (const l of text.split(/\r?\n/)) {
    const t = l.trim()
    if (inComment) { if (t.includes('-->')) inComment = false; continue }
    if (t.startsWith('<!--')) { if (!t.includes('-->')) inComment = true; continue }
    if (!t || t.startsWith('#') || NOTE_LINE.test(l)) continue
    n++
  }
  return n
}

/** What the file holds now. */
export function readMemory(): MemoryView {
  let text: string | null = null
  try { text = readText() } catch { text = null }
  const path = globalInstructionsPath()
  if (text === null) return { file: GLOBAL_FILE_LABEL, path, exists: false, notes: [], otherLines: 0, chars: 0, limit: MAX_CHARS }
  return {
    file: GLOBAL_FILE_LABEL, path, exists: true,
    notes: notesOf(text).slice(0, NOTES_MAX).map((n) => n.note),
    otherLines: otherLines(text), chars: text.trim().length, limit: MAX_CHARS,
  }
}

/** Adds `text` as a note for every project; a note that is there already is not added twice. */
export function rememberGlobal(text: string): GlobalRememberResult {
  const note = cleanNote(text)
  if (!note) return { ok: false, error: GLOBAL_USAGE }
  try {
    const real = realFile()
    if (real === null) {
      mkdirSync(localcodeHome(), { recursive: true })
      // 'wx': only when nothing (not even a dangling link) has the name.
      writeFileSync(globalInstructionsPath(), `# Your preferences for LocalCode\n\n- ${note}\n`, { encoding: 'utf8', flag: 'wx' })
      return { ok: true, created: true, note, cutOff: false, already: false }
    }
    const before = readFileSync(real, 'utf8')
    if (notesOf(before).some((n) => n.note === note)) return { ok: true, created: false, note, cutOff: before.trim().length > MAX_CHARS, already: true }
    const eol = before.includes('\r\n') ? '\r\n' : '\n'
    const lead = before === '' || before.endsWith('\n') ? '' : eol
    const line = `${lead}- ${note}${eol}`
    appendFileSync(real, line, 'utf8')
    return { ok: true, created: false, note, cutOff: (before + line).trim().length > MAX_CHARS, already: false }
  } catch (err) {
    return { ok: false, error: `Could not write ${GLOBAL_FILE_LABEL}: ${(err as Error).message}` }
  }
}

/**
 * Removes note number `index` (from 0), only while it still reads `note`: a
 * list shown a moment ago never removes a different note that took its place.
 */
export function forgetGlobal(index: number, note: string): { ok: true; view: MemoryView } | { ok: false; error: string } {
  try {
    const real = realFile()
    const text = real === null ? '' : readFileSync(real, 'utf8')
    const at = notesOf(text)[index]
    if (!real || !at || at.note !== note) return { ok: false, error: 'That note has changed or is gone. The list now shows the file as it is.' }
    const lines = text.split(/(?<=\n)/)
    lines.splice(at.line, 1)
    // Write then rename, beside the file (a link keeps pointing at it), so a crash never leaves half of it.
    const tmp = `${real}.${process.pid}.tmp`
    writeFileSync(tmp, lines.join(''), 'utf8')
    renameSync(tmp, real)
    return { ok: true, view: readMemory() }
  } catch (err) {
    return { ok: false, error: `Could not change ${GLOBAL_FILE_LABEL}: ${(err as Error).message}` }
  }
}

/** The confirmation (or the reason it failed) as the chat shows it. */
export function rememberGlobalReply(r: GlobalRememberResult): string {
  if (!r.ok) return r.error
  const lines = [
    r.already ? `Already remembered for every project: ${r.note}`
      : r.created ? `Created ${GLOBAL_FILE_LABEL} and remembered for every project: ${r.note}`
        : `Remembered for every project: ${r.note}`,
  ]
  if (r.cutOff) {
    lines.push(`${GLOBAL_FILE_LABEL} is longer than the ${MAX_CHARS.toLocaleString('en-US')} characters sent with each task, so its end is cut off. Shorten it to keep this note.`)
  }
  return lines.join('\n')
}

/** "/remember --global note" or "/remember -g note": the note for every project, or null for a project note. */
export function globalNote(rest: string): string | null {
  const m = /^\s*(?:--global|-g)(?:\s+|$)([\s\S]*)$/.exec(rest)
  return m ? m[1] : null
}
