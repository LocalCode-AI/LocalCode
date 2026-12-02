// "/remember <text>" (and "# text" in the TUI): a note for every future task,
// kept as a bullet point in the project's rules file. That is the LOCALCODE.md
// in the project folder (or the AGENTS.md LocalCode reads when there is no
// LOCALCODE.md); without either, a LOCALCODE.md is created, also when there is
// a CLAUDE.md: that one belongs to Claude Code. Nothing is ever written
// outside the project folder.

import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'fs'
import { basename, join, sep } from 'path'
import { stripControl } from '../shared/utils'
import { MAX_CHARS, rememberTargetPath } from './projectInstructions'

/** Longest note kept: one line in a file every task sends to the model. */
export const NOTE_MAX = 500

export const REMEMBER_USAGE = 'Nothing to remember. Type /remember and the note, e.g. /remember use pnpm, not npm.'
/** What a chat without a project folder answers. */
export const REMEMBER_NO_FOLDER = 'A chat has no project folder to keep notes in. Open the project in Code and use /remember there, or /remember --global for a note for every project.'

export type RememberResult =
  | { ok: true; file: string; created: boolean; note: string; cutOff: boolean }
  | { ok: false; error: string }

/** The note as one clean line: no control characters, no bullet of its own, at most NOTE_MAX characters. */
export function cleanNote(text: string): string {
  const line = stripControl(text.replace(/[\r\n\t]+/g, ' ')).replace(/\s+/g, ' ').trim().replace(/^[-*+]\s+/, '').trim()
  return line.length > NOTE_MAX ? line.slice(0, NOTE_MAX - 1).trimEnd() + '…' : line
}

/** `path` is `root` itself or inside it. */
function inside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** Appends `text` as a bullet point to the project rules in `cwd`. */
export function remember(cwd: string, text: string): RememberResult {
  const note = cleanNote(text)
  if (!note) return { ok: false, error: REMEMBER_USAGE }
  let root: string
  try {
    root = realpathSync(cwd)
    if (!statSync(root).isDirectory()) throw new Error('not a folder')
  } catch {
    return { ok: false, error: 'The project folder cannot be found.' }
  }
  // Only LOCALCODE.md or AGENTS.md, and only in the folder itself.
  const target = rememberTargetPath(cwd) ?? join(cwd, 'LOCALCODE.md')
  const name = basename(target)
  try {
    if (existsSync(target)) {
      // A link may point anywhere: the file it names must be in the project too.
      const real = realpathSync(target)
      if (!inside(root, real)) return { ok: false, error: `${name} points outside the project folder, so nothing was written.` }
      if (!statSync(real).isFile()) return { ok: false, error: `${name} is not a file.` }
      const before = readFileSync(real, 'utf8')
      const eol = before.includes('\r\n') ? '\r\n' : '\n'
      const lead = before === '' || before.endsWith('\n') ? '' : eol
      const line = `${lead}- ${note}${eol}`
      appendFileSync(real, line, 'utf8')
      return { ok: true, file: name, created: false, note, cutOff: before.length + line.length > MAX_CHARS }
    }
    // 'wx' creates the file only when nothing (not even a dangling link) has the name.
    writeFileSync(target, `# Project instructions for LocalCode\n\n- ${note}\n`, { encoding: 'utf8', flag: 'wx' })
    return { ok: true, file: name, created: true, note, cutOff: false }
  } catch (err) {
    return { ok: false, error: `Could not write ${name}: ${(err as Error).message}` }
  }
}

/** The confirmation (or the reason it failed) as the chat shows it. */
export function rememberReply(r: RememberResult): string {
  if (!r.ok) return r.error
  const lines = [r.created ? `Created ${r.file} and remembered: ${r.note}` : `Remembered in ${r.file}: ${r.note}`]
  if (r.cutOff) {
    lines.push(`${r.file} is longer than the ${MAX_CHARS.toLocaleString('en-US')} characters sent with each task, so its end, this note included, is cut off. Shorten it to keep the note.`)
  }
  return lines.join('\n')
}
