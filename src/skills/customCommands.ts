// Your own slash commands: Markdown files in ~/.localcode/commands (yours, in
// every folder) and .localcode/commands (a project's, only once the folder is
// trusted). The file name is the command: review-pr.md is /review-pr. The text
// is the prompt the model gets, with $ARGUMENTS and $1 to $9 filled in from
// what follows the command. An optional frontmatter gives a description and an
// argument-hint for the menus.
//
// Built-in commands and plugin commands keep their names: a file with such a
// name is not used, and /help says so. A command wins over a skill of the same
// name (the model can still load the skill with use_skill).

import * as fs from 'fs'
import * as path from 'path'
import { ConfigManager } from '../config/ConfigManager'
import { localcodeHome } from '../shared/home'
import { stripControl } from '../shared/utils'
import { enabledSkills, expandSkillCommand, parseFrontmatter, pluginCommandNames } from './skills'

export type CommandScope = 'user' | 'project'

export interface CustomCommand {
  name: string
  description: string
  /** What the command takes, for the menus ("<env> [branch]"); empty when the file names none. */
  argumentHint: string
  /** The prompt, placeholders not yet filled in. */
  body: string
  /** Absolute path of the file. */
  file: string
  scope: CommandScope
  /** The body uses $ARGUMENTS or $1 to $9, or the frontmatter names an argument-hint. */
  takesArguments: boolean
}

export interface SkippedCommand { file: string; reason: string }

export const COMMAND_NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
const MAX_NAME = 64
export const MAX_COMMANDS = 200
/** A command is a prompt; a larger file is not one. */
export const MAX_COMMAND_BYTES = 64 * 1024
const MAX_DESCRIPTION = 200
const MAX_HINT = 80
const PLACEHOLDER = /\$(ARGUMENTS|[1-9](?!\d))/g
const OVER_CAP = `More than ${MAX_COMMANDS} commands; this one was not loaded.`

function realPath(p: string): string {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}

/** The command folders, highest precedence first. A project's only when the folder is trusted. */
export function commandRoots(cwd: string | null, trusted: boolean): Array<{ dir: string; scope: CommandScope }> {
  const user = path.join(localcodeHome(), 'commands')
  const roots: Array<{ dir: string; scope: CommandScope }> = []
  if (cwd && trusted) {
    const dir = path.join(path.resolve(cwd), '.localcode', 'commands')
    // In the home folder the project's folder is your own one.
    if (realPath(dir) !== realPath(user)) roots.push({ dir, scope: 'project' })
  }
  roots.push({ dir: user, scope: 'user' })
  return roots
}

/** One line for the menus: no control characters, no line breaks, at most `max` characters. */
function oneLine(text: string, max: number): string {
  const line = stripControl(text.replace(/[\r\n\t]+/g, ' ')).replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 3).trimEnd()}...` : line
}

/** A command file's description, argument hint and prompt; an error when it cannot be one. */
export function parseCommandFile(text: string):
  { description: string; argumentHint: string; body: string } | { error: string } {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n')
  let fm: Record<string, string> = {}
  let start = 0
  if (lines[0].trimEnd() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---')
    if (end < 0) return { error: 'frontmatter has no closing ---' }
    fm = parseFrontmatter(lines.slice(1, end))
    start = end + 1
  }
  const body = lines.slice(start).join('\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
  if (!body.trim()) return { error: 'no prompt in the file' }
  // Without a description, the first line of the prompt says what it does.
  const first = body.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '') ?? ''
  const description = oneLine(fm.description || first, MAX_DESCRIPTION)
  return { description, argumentHint: oneLine(fm['argument-hint'] ?? '', MAX_HINT), body }
}

/** Your commands and, in a trusted folder, the project's; a project's command wins over yours of the same name. */
export function discoverCommands(cwd: string | null, opts?: { trusted?: boolean }):
  { commands: CustomCommand[]; skipped: SkippedCommand[] } {
  const trusted = opts?.trusted ?? (cwd ? ConfigManager.getInstance().isTrusted(cwd) : false)
  const byName = new Map<string, CustomCommand>()
  const skipped: SkippedCommand[] = []
  for (const root of commandRoots(cwd, trusted)) {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }) } catch { continue }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (!/\.md$/i.test(e.name)) continue
      const file = path.join(root.dir, e.name)
      let stat: fs.Stats
      // A link is followed, but it must end at a file.
      try { stat = fs.statSync(file) } catch { skipped.push({ file, reason: 'unreadable' }); continue }
      if (!stat.isFile()) continue
      const name = e.name.slice(0, -3).toLowerCase()
      if (name.length > MAX_NAME || !COMMAND_NAME.test(name)) {
        skipped.push({ file, reason: 'the name needs lowercase letters and digits, with single - or _ between them' })
        continue
      }
      if (byName.has(name)) continue // a project's command of that name wins
      if (stat.size > MAX_COMMAND_BYTES) { skipped.push({ file, reason: `larger than ${MAX_COMMAND_BYTES / 1024} KB` }); continue }
      if (byName.size >= MAX_COMMANDS) { skipped.push({ file, reason: OVER_CAP }); continue }
      let text: string
      try { text = fs.readFileSync(file, 'utf-8') } catch { skipped.push({ file, reason: 'unreadable' }); continue }
      const parsed = parseCommandFile(text)
      if ('error' in parsed) { skipped.push({ file, reason: parsed.error }); continue }
      PLACEHOLDER.lastIndex = 0
      const takesArguments = PLACEHOLDER.test(parsed.body) || !!parsed.argumentHint
      byName.set(name, { name, ...parsed, file, scope: root.scope, takesArguments })
    }
  }
  const commands = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  return { commands, skipped }
}

/** "a 'b c' d" is a, b c and d: words, or text in single or double quotes. */
export function splitArguments(args: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(args)) !== null) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

/**
 * The prompt with $ARGUMENTS (everything after the command) and $1 to $9 (one
 * word or quoted text each, empty when missing) filled in. Filled in once, so
 * an argument that itself contains "$1" stays as it is. A prompt without any
 * placeholder gets the arguments added at its end.
 */
export function fillTemplate(body: string, args: string): string {
  const all = args.trim()
  const words = splitArguments(all)
  let used = false
  const filled = body.replace(PLACEHOLDER, (_m, key: string) => {
    used = true
    return key === 'ARGUMENTS' ? all : words[Number(key) - 1] ?? ''
  })
  return !used && all ? `${filled}\n\n${all}` : filled
}

/** How a file appears in /help: under ~ for yours, relative for a project's. */
export function commandFileLabel(c: { file: string; scope: CommandScope }): string {
  return c.scope === 'user'
    ? `~/.localcode/commands/${path.basename(c.file)}`
    : `.localcode/commands/${path.basename(c.file)}`
}

export interface CommandConflict {
  command: CustomCommand
  /** What keeps the name: a built-in or plugin command wins over the file; the file wins over a skill. */
  with: 'built-in' | 'plugin' | 'skill'
}

/**
 * The commands that can be typed in `cwd` (`cwd` null: yours only, in a chat),
 * and the names they share with something else. `reserved` are the built-in and
 * plugin commands (reservedCommands()); `plugins` tells the plugin ones apart.
 */
export function usableCommands(cwd: string | null, reserved: ReadonlySet<string>, plugins: ReadonlySet<string> = pluginCommandNames()):
  { commands: CustomCommand[]; conflicts: CommandConflict[]; skipped: SkippedCommand[] } {
  const found = discoverCommands(cwd)
  const conflicts: CommandConflict[] = []
  const commands: CustomCommand[] = []
  let skills: Set<string> | null = null
  for (const c of found.commands) {
    if (reserved.has(c.name)) {
      conflicts.push({ command: c, with: plugins.has(c.name) ? 'plugin' : 'built-in' })
      continue
    }
    skills ??= new Set(enabledSkills(cwd).map((s) => s.name))
    if (skills.has(c.name)) conflicts.push({ command: c, with: 'skill' })
    commands.push(c)
  }
  return { commands, conflicts, skipped: found.skipped }
}

/** The sentence /help and the app show for a conflict. */
export function conflictText(k: CommandConflict): string {
  const where = commandFileLabel(k.command)
  if (k.with === 'skill') return `/${k.command.name} runs ${where}; the skill of that name is still there for the agent to load.`
  return `${where} is not used: /${k.command.name} is a ${k.with === 'plugin' ? 'plugin' : 'built-in'} command. Rename the file to use it.`
}

/** `/name args` as the prompt the model gets; null when it is not one of your commands. */
export function expandCustomCommand(text: string, cwd: string | null, reserved: ReadonlySet<string>):
  { command: string; content: string } | null {
  const m = /^\/([A-Za-z0-9][\w-]*)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return null
  const name = m[1].toLowerCase()
  if (reserved.has(name) || !COMMAND_NAME.test(name)) return null
  const cmd = discoverCommands(cwd).commands.find((c) => c.name === name)
  if (!cmd) return null
  return { command: name, content: fillTemplate(cmd.body, m[2] ?? '') }
}

/**
 * What a typed `/name ...` sends to the model: one of your commands first, then
 * a skill; null for anything else. `skill` names the command or skill, so
 * callers that know skill commands need no change.
 */
export function expandPromptCommand(text: string, cwd: string | null, reserved: ReadonlySet<string>):
  { skill: string; content: string; kind: 'command' | 'skill' } | null {
  const own = expandCustomCommand(text, cwd, reserved)
  if (own) return { skill: own.command, content: own.content, kind: 'command' }
  const skill = expandSkillCommand(text, cwd, reserved)
  return skill ? { ...skill, kind: 'skill' } : null
}

const UNTRUSTED_HINT = 'This folder has its own commands. Trust it with /trust . to use them.'

/** The hint for `/name` when only the untrusted folder has that command; null otherwise. */
export function untrustedCommandHint(name: string, cwd: string): string | null {
  if (ConfigManager.getInstance().isTrusted(cwd)) return null
  const n = name.toLowerCase()
  const hidden = discoverCommands(cwd, { trusted: true }).commands.some((c) => c.name === n && c.scope === 'project')
  return hidden ? UNTRUSTED_HINT : null
}

/** The folder is not trusted but has a commands folder of its own. */
function hasUntrustedCommands(cwd: string): boolean {
  if (ConfigManager.getInstance().isTrusted(cwd)) return false
  return commandRoots(cwd, true).some((r) => {
    if (r.scope !== 'project') return false
    try { return fs.statSync(r.dir).isDirectory() } catch { return false }
  })
}

/** The "Your commands" part of /help, as text lines for the TUI's info view. */
export function commandsHelpLines(cwd: string, reserved: ReadonlySet<string>, plugins: ReadonlySet<string> = pluginCommandNames()): string[] {
  const { commands, conflicts, skipped } = usableCommands(cwd, reserved, plugins)
  const lines = ['**Your commands**']
  if (commands.length === 0) lines.push('  None yet. Add a Markdown file, e.g. ~/.localcode/commands/review-pr.md for /review-pr.')
  for (const c of commands) {
    const usage = `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}`
    lines.push(`  ${usage.padEnd(30)} ${c.description}${c.scope === 'project' ? '  (project)' : ''}`)
  }
  for (const k of conflicts) lines.push(`  Note: ${conflictText(k)}`)
  for (const k of skipped) lines.push(`  Skipped ${k.file}: ${k.reason}`)
  if (hasUntrustedCommands(cwd)) lines.push(`  ${UNTRUSTED_HINT}`)
  lines.push('  Folders: ~/.localcode/commands, .localcode/commands. $ARGUMENTS, $1 to $9 take what follows.')
  return lines
}
