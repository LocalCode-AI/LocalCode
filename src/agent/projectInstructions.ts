// Project instructions: the rules files in the project (LOCALCODE.md, then
// AGENTS.md and CLAUDE.md, which other agents read) plus an optional global
// one in ~/.localcode. Sent with every task so conventions, build commands and
// preferences don't have to be repeated in each prompt.
//
// All project files that exist are sent, in that order, and share one budget
// of MAX_CHARS. A file that only repeats an earlier one is sent once: the
// same file under two names (a link), the same text, or a CLAUDE.md that only
// points at AGENTS.md with Claude Code's "@AGENTS.md" import line.

import { readFileSync, realpathSync, statSync } from 'fs'
import { join } from 'path'
import { localcodeHome } from '../shared/home'

/** Read in this order. LOCALCODE.md is LocalCode's own and comes first. */
export const PROJECT_FILES = ['LOCALCODE.md', 'AGENTS.md', 'CLAUDE.md']
/** The files /remember may add a note to: LocalCode's own, or the AGENTS.md in use without it. Never CLAUDE.md. */
export const REMEMBER_FILES = ['LOCALCODE.md', 'AGENTS.md']
/** Long files are cut: they share the context window with the task. The project files share this budget. */
export const MAX_CHARS = 12_000

const CUT_NOTE = '\n\n[… cut off, the file is longer]'

export interface Instructions {
  /** Text for the system prompt; empty when there are none. */
  text: string
  /** Files it came from, for the UI. */
  sources: string[]
  /** Project files that exist but were not sent again, and why. */
  skipped?: Array<{ file: string; reason: string }>
}

function readSmall(path: string, max = MAX_CHARS): string | null {
  try {
    if (!statSync(path).isFile()) return null
    const text = readFileSync(path, 'utf8').trim()
    if (!text) return null
    return text.length > max ? text.slice(0, max) + CUT_NOTE : text
  } catch {
    return null
  }
}

function realPath(path: string): string {
  try { return realpathSync(path) } catch { return path }
}

/** The text with line endings and runs of blank space evened out, to spot a copy. */
const normalized = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim()

/** Claude Code's import line: "@AGENTS.md" alone on a line. */
const IMPORT_LINE = /^@(\S+)$/

/**
 * The text without import lines that name a file already sent, and the files
 * those lines named. Other import lines stay as they are: the file they name
 * is never read from here.
 */
function withoutImportsOf(text: string, sent: string[]): { text: string; pointsAt: string[] } {
  const pointsAt: string[] = []
  const kept = text.split(/\r?\n/).filter((line) => {
    const m = IMPORT_LINE.exec(line.trim())
    const name = m && sent.find((s) => s.toLowerCase() === m[1].replace(/^\.[\\/]/, '').toLowerCase())
    if (name && !pointsAt.includes(name)) pointsAt.push(name)
    return !name
  })
  return { text: kept.join('\n').trim(), pointsAt }
}

export function globalInstructionsPath(): string {
  return join(localcodeHome(), 'LOCALCODE.md')
}

/** The first rules file in `dir`, if any: /init says it exists instead of making a second one. */
export function projectInstructionsPath(dir: string): string | null {
  for (const name of PROJECT_FILES) {
    const p = join(dir, name)
    if (readSmall(p) !== null) return p
  }
  return null
}

/** The file /remember writes to in `dir`, if one of REMEMBER_FILES exists; null means "create LOCALCODE.md". */
export function rememberTargetPath(dir: string): string | null {
  for (const name of REMEMBER_FILES) {
    const p = join(dir, name)
    if (readSmall(p) !== null) return p
  }
  return null
}

/** The project's rules files in `dir`, duplicates left out, within the shared budget. */
function projectParts(dir: string): { parts: Array<{ name: string; text: string }>; skipped: Array<{ file: string; reason: string }> } {
  const parts: Array<{ name: string; text: string }> = []
  const skipped: Array<{ file: string; reason: string }> = []
  const seenReal = new Map<string, string>()
  const seenText = new Map<string, string>()
  let left = MAX_CHARS
  for (const name of PROJECT_FILES) {
    const path = join(dir, name)
    const raw = readSmall(path, Number.MAX_SAFE_INTEGER)
    if (raw === null) continue
    const real = realPath(path)
    const sameFile = seenReal.get(real.toLowerCase())
    if (sameFile) { skipped.push({ file: name, reason: `the same file as ${sameFile}` }); continue }
    const { text, pointsAt } = withoutImportsOf(raw, parts.map((p) => p.name))
    if (!text) { skipped.push({ file: name, reason: `only points at ${pointsAt.join(', ')}` }); continue }
    const sameText = seenText.get(normalized(text))
    if (sameText) { skipped.push({ file: name, reason: `the same text as ${sameText}` }); continue }
    if (left <= 0) { skipped.push({ file: name, reason: `over the ${MAX_CHARS.toLocaleString('en-US')} characters the project rules may take` }); continue }
    seenReal.set(real.toLowerCase(), name)
    seenText.set(normalized(text), name)
    const kept = text.length > left ? text.slice(0, left) + CUT_NOTE : text
    left -= Math.min(text.length, left)
    parts.push({ name, text: kept })
  }
  return { parts, skipped }
}

/** How the global file is named in the sources. */
export const GLOBAL_SOURCE = '~/.localcode/LOCALCODE.md'

/**
 * Your preferences for every project (~/.localcode/LOCALCODE.md, agent/globalMemory.ts),
 * within the same budget a project's rules have. A project's own rules come after
 * them and win where they say otherwise.
 */
export function globalInstructions(projectFollows = false): Instructions {
  const global = readSmall(globalInstructionsPath())
  if (!global) return { text: '', sources: [] }
  const note = projectFollows ? "\n\nWhere this project's own rules below say otherwise, follow the project's rules." : ''
  return { text: `### Your preferences (all projects)${note}\n\n${global}`, sources: [GLOBAL_SOURCE] }
}

export function loadInstructions(dir: string): Instructions {
  const parts: string[] = []
  const sources: string[] = []
  const project = projectParts(dir)
  const global = globalInstructions(project.parts.length > 0)
  if (global.text) {
    parts.push(global.text)
    sources.push(...global.sources)
  }
  for (const p of project.parts) {
    parts.push(`### This project (${p.name})\n\n${p.text}`)
    sources.push(p.name)
  }
  return { text: parts.join('\n\n'), sources, ...(project.skipped.length ? { skipped: project.skipped } : {}) }
}

/** Starting point for /init. */
export const INSTRUCTIONS_TEMPLATE = `# Project instructions for LocalCode

<!-- Sent to the model with every task. Keep it short and concrete. -->

## About this project
- What it is:
- Main language / framework:

## Commands
- Install: \`npm install\`
- Build: \`npm run build\`
- Test: \`npm test\`

## Conventions
- Code style:
- Where things live:

## Don't
-
`
