import * as fs from 'fs'
import * as path from 'path'
import { userHome } from '../shared/home'
import { ConfigManager } from '../config/ConfigManager'
import { BUILTIN_COMMANDS as TUI_COMMANDS } from '../shared/constants'
import { globalCommandRegistry } from '../plugins/registry.js'

export type SkillScope = 'user' | 'project'

export interface SkillInfo {
  name: string
  description: string
  dir: string        // absolute skill folder
  file: string       // absolute path of SKILL.md
  scope: SkillScope
  warnings: string[]
  truncated?: boolean // the body is over the cap and was cut; editing it would lose text
}

export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

const MAX_SKILLS = 200
const MAX_DEPTH = 4          // skill folder at most 4 levels below its root
const MAX_FILES = 50
const FILE_DEPTH = 3
const MAX_BODY = 64 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules'])
const OVER_CAP = `More than ${MAX_SKILLS} skills; this one was not loaded.`

/** Lowest precedence first. Project roots only when the project is trusted. */
export function skillRoots(cwd: string | null, trusted: boolean): { dir: string; scope: SkillScope }[] {
  const h = userHome()
  const roots: { dir: string; scope: SkillScope }[] = [
    { dir: path.join(h, '.agents', 'skills'), scope: 'user' },
    { dir: path.join(h, '.localcode', 'skills'), scope: 'user' },
  ]
  if (cwd && trusted) {
    const base = path.resolve(cwd)
    const real = (p: string) => { try { return fs.realpathSync(p) } catch { return p } }
    const userReal = new Set(roots.map(r => real(r.dir)))
    // When cwd is the home dir the project roots are the user roots; keep the 'user' scope.
    for (const sub of ['.agents', '.localcode']) {
      const dir = path.join(base, sub, 'skills')
      if (!userReal.has(real(dir))) roots.push({ dir, scope: 'project' })
    }
  }
  return roots
}

function unquote(v: string): string {
  const t = v.trim()
  // Double quotes honour \" and \\ so a saved description round-trips.
  if (t.length >= 2 && t[0] === '"' && t.endsWith('"')) return t.slice(1, -1).replace(/\\(["\\])/g, '$1')
  if (t.length >= 2 && t[0] === "'" && t.endsWith("'")) return t.slice(1, -1)
  return t
}

/** Minimal frontmatter: `key: value` (plain, quoted, or folded over indented lines), `>` and `|` blocks. Other keys are ignored. */
export function parseFrontmatter(lines: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(lines[i])
    if (!m) continue
    const key = m[1].toLowerCase()
    const rest = m[2].trim()
    const block = /^[>|][+-]?$/.test(rest)
    const cont: string[] = []
    while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || (block && lines[i + 1].trim() === ''))) cont.push(lines[++i].trim())
    const parts = (block ? cont : [rest, ...cont]).filter(l => l !== '')
    out[key] = block ? parts.join(rest[0] === '>' ? ' ' : '\n') : unquote(parts.join(' '))
  }
  return out
}

export function parseSkillFile(text: string, dirName: string):
  { name: string; description: string; body: string; warnings: string[]; truncated: boolean } | { error: string } {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  if (lines[0].trimEnd() !== '---') return { error: 'no frontmatter (the file must start with ---)' }
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---')
  if (end < 0) return { error: 'frontmatter has no closing ---' }
  const fm = parseFrontmatter(lines.slice(1, end))
  const warnings: string[] = []

  let name = fm.name ?? ''
  if (!name) {
    name = dirName
    warnings.push(`no name, using the folder "${dirName}"`)
  } else if (name !== dirName) {
    warnings.push(`name "${name}" does not match the folder "${dirName}"`)
  }
  if (name.length > 64 || !SKILL_NAME.test(name)) {
    return { error: `invalid name "${name}" (1 to 64 chars, lowercase letters, digits and single hyphens)` }
  }

  let description = (fm.description ?? '').replace(/\s+/g, ' ').trim()
  if (!description) return { error: 'missing description' }
  if (description.length > 1024) {
    description = description.slice(0, 1024)
    warnings.push('description longer than 1024 chars, cut off')
  }

  // Leading blank lines and trailing space go; the first line keeps its indentation.
  let body = lines.slice(end + 1).join('\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
  const truncated = Buffer.byteLength(body) > MAX_BODY
  if (truncated) body = Buffer.from(body).subarray(0, MAX_BODY).toString('utf-8') + '\n\n[cut off]'
  return { name, description, body, warnings, truncated }
}

function readText(file: string): string | null {
  try { return fs.readFileSync(file, 'utf-8') } catch { return null }
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

export function discoverSkills(cwd: string | null, opts?: { trusted?: boolean }):
  { skills: SkillInfo[]; skipped: { file: string; reason: string }[] } {
  if (cwd) cwd = path.resolve(cwd)
  const trusted = opts?.trusted ?? (cwd ? ConfigManager.getInstance().isTrusted(cwd) : false)
  const skipped: { file: string; reason: string }[] = []
  const byName = new Map<string, SkillInfo>()
  const seenReal = new Set<string>()

  // Highest precedence first, so the cap never starves a project skill.
  const roots = skillRoots(cwd, trusted).reverse()

  const walk = (dir: string, scope: SkillScope, depth: number): void => {
    let real: string
    try { real = fs.realpathSync(dir) } catch { return }
    if (seenReal.has(real)) return
    seenReal.add(real)

    const file = path.join(dir, 'SKILL.md')
    if (depth > 0 && fs.existsSync(file)) {
      const text = readText(file)
      if (text === null) { skipped.push({ file, reason: 'unreadable' }); return }
      const parsed = parseSkillFile(text, path.basename(dir))
      if ('error' in parsed) { skipped.push({ file, reason: parsed.error }); return }
      if (byName.has(parsed.name)) return // shadowed by a higher-precedence one
      if (byName.size >= MAX_SKILLS) { skipped.push({ file, reason: OVER_CAP }); return }
      byName.set(parsed.name, { name: parsed.name, description: parsed.description, dir, file, scope, warnings: parsed.warnings, ...(parsed.truncated ? { truncated: true } : {}) })
      return // a skill folder is never descended into
    }
    if (depth >= MAX_DEPTH) return

    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    // Past the cap the walk goes on, so every skill left out is reported.
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory() || (e.isSymbolicLink() && isDir(full))) walk(full, scope, depth + 1)
    }
  }

  for (const r of roots) walk(r.dir, r.scope, 0)
  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  return { skills, skipped }
}

export function readSkill(skill: SkillInfo): { body: string; files: string[] } {
  const text = readText(skill.file) ?? ''
  const parsed = parseSkillFile(text, path.basename(skill.dir))
  const body = 'error' in parsed ? '' : parsed.body

  const files: string[] = []
  const seen = new Set<string>()
  const walk = (dir: string, rel: string, depth: number): void => {
    let real: string
    try { real = fs.realpathSync(dir) } catch { return }
    if (seen.has(real)) return
    seen.add(real)
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue
      const full = path.join(dir, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory() || (e.isSymbolicLink() && isDir(full))) {
        if (depth < FILE_DEPTH) walk(full, r, depth + 1)
      } else if (r !== 'SKILL.md') {
        files.push(r)
      }
    }
  }
  walk(skill.dir, '', 1)
  files.sort()
  return { body, files: files.slice(0, MAX_FILES) }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const CATALOG_BUDGET = 8000
const SHORT_DESCRIPTION = 200

/** Catalog size in chars: 8000, or less when a tenth of the context window (about 4 chars a token) is smaller. */
export function catalogBudget(contextTokens: number | null | undefined): number {
  if (!contextTokens || contextTokens <= 0) return CATALOG_BUDGET
  return Math.min(CATALOG_BUDGET, Math.floor(contextTokens * 0.1 * 4))
}

/**
 * The skill list for the system prompt, within `budget` chars. Over the budget
 * the descriptions are cut first, then the rest go by name only. A skill is
 * never left out: a name that is not listed cannot be loaded.
 */
export function skillCatalog(skills: SkillInfo[], budget = CATALOG_BUDGET): string {
  if (skills.length === 0) return ''
  const entry = (s: SkillInfo, desc: string) =>
    `<skill>\n<name>${esc(s.name)}</name>\n<description>${esc(desc)}</description>\n<location>${esc(s.file)}</location>\n</skill>`
  const wrap = (items: string[], tail = '') => `<available_skills>\n${items.join('\n')}${items.length ? '\n' : ''}</available_skills>${tail}`

  const full = wrap(skills.map(s => entry(s, s.description)))
  if (full.length <= budget) return full
  const cut = (d: string) => d.length > SHORT_DESCRIPTION ? `${d.slice(0, SHORT_DESCRIPTION - 3).trimEnd()}...` : d
  const short = skills.map(s => entry(s, cut(s.description)))
  const shortAll = wrap(short)
  if (shortAll.length <= budget) return shortAll

  // The first k keep a short entry, the others go by name. Each step moves one
  // skill from the name list (name and ", ") to an entry (entry and newline).
  const tail = (names: string[]) => `\n<more_skills>${names.join(', ')}</more_skills>\nCall use_skill with a name to read a skill.`
  const names = skills.map(s => esc(s.name))
  let size = wrap([], tail(names)).length
  let k = 0
  while (k < skills.length - 1) {
    const next = size + short[k].length + 1 - names[k].length - 2
    if (next > budget) break
    size = next
    k++
  }
  return wrap(short.slice(0, k), tail(names.slice(k)))
}

export function enabledSkills(cwd: string | null): SkillInfo[] {
  const cm = ConfigManager.getInstance()
  return discoverSkills(cwd, { trusted: cwd ? cm.isTrusted(cwd) : false }).skills.filter(s => cm.isSkillEnabled(s.name))
}

/**
 * Names a skill can never take over: the ACP commands, the app-side ones and
 * every TUI command, so `/undo` always means undo.
 */
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  'undo', 'compact', 'review', 'init',
  'new', 'settings', 'model', 'mode', 'export', 'clear', 'skills', 'help',
  ...TUI_COMMANDS.map(c => /^\/([^\s]+)/.exec(c.cmd)?.[1]).filter((n): n is string => !!n),
])

/** Names that plugin commands take; read when asked, since plugins load and reload at run time. */
export function pluginCommandNames(): Set<string> {
  return new Set(globalCommandRegistry.listCommands()
    .map(c => /^\/?([^\s/]+)/.exec(c.cmd.trim())?.[1])
    .filter((n): n is string => !!n))
}

/** Built-ins and plugin commands: both win over a skill of the same name. */
export function reservedCommands(): ReadonlySet<string> {
  return new Set([...BUILTIN_COMMANDS, ...pluginCommandNames()])
}

const UNTRUSTED_HINT = 'This folder has its own skills. Trust it with /trust . to use them.'

/** The folder is not trusted but has a project skills folder, whose skills therefore stay off. */
function hasUntrustedSkills(cwd: string): boolean {
  if (ConfigManager.getInstance().isTrusted(cwd)) return false
  // skillRoots leaves out project roots that are the user roots (cwd is the home dir).
  return skillRoots(cwd, true).some(r => r.scope === 'project' && isDir(r.dir))
}

/** The hint for `/name` when only the untrusted folder has that skill; null otherwise. */
export function untrustedSkillHint(name: string, cwd: string): string | null {
  if (!hasUntrustedSkills(cwd)) return null
  const hidden = discoverSkills(cwd, { trusted: true }).skills
    .some(s => s.name === name && s.scope === 'project' && ConfigManager.getInstance().isSkillEnabled(name))
  return hidden ? UNTRUSTED_HINT : null
}

/** `cwd` null: the user's skills only (a chat). */
export function activateSkill(name: string, cwd: string | null):
  { ok: true; text: string } | { ok: false; error: string } {
  const skills = enabledSkills(cwd)
  const skill = skills.find(s => s.name === name)
  if (!skill) {
    const available = skills.map(s => s.name).join(', ')
    return { ok: false, error: `No skill named "${name}". Available: ${available || 'none'}` }
  }
  const { body, files } = readSkill(skill)
  return {
    ok: true,
    text: `<skill_content name="${skill.name}">\n${body}\n</skill_content>\n\nSkill folder: ${skill.dir}\nFiles in it: ${files.length ? files.join(', ') : 'none'}`,
  }
}

/** `/review-pr check auth` becomes the skill's text plus the task; null when it is not a skill command. */
export function expandSkillCommand(text: string, cwd: string | null, builtins: ReadonlySet<string>):
  { skill: string; content: string } | null {
  const m = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m || builtins.has(m[1])) return null
  const activated = activateSkill(m[1], cwd)
  if (!activated.ok) return null
  const rest = (m[2] ?? '').trim()
  return { skill: m[1], content: `${activated.text}\n\nUse the skill above for this task${rest ? `: ${rest}` : '.'}` }
}

// ── Managing skills ───────────────────────────────────────────────────────────

const TRUST_FIRST = 'Trust this folder first to keep skills in it.'

/** The one root a scope can write to. */
function writableRoot(scope: SkillScope, cwd: string | undefined): string {
  if (scope === 'user') return path.join(userHome(), '.localcode', 'skills')
  if (!cwd || !path.isAbsolute(cwd) || !ConfigManager.getInstance().isTrusted(cwd)) throw new Error(TRUST_FIRST)
  return path.join(path.resolve(cwd), '.localcode', 'skills')
}

/** True when the skill's folder sits directly inside a `.localcode/skills` root. */
export function isEditableSkill(skill: SkillInfo, cwd: string | null, trusted: boolean): boolean {
  // A folder that differs from the name, or a cut body, cannot be edited safely by name.
  if (path.basename(skill.dir) !== skill.name || skill.truncated) return false
  const parent = path.resolve(path.dirname(skill.dir))
  return skillRoots(cwd, trusted).some(r => path.basename(path.dirname(r.dir)) === '.localcode' && path.resolve(r.dir) === parent)
}

/** Always double-quoted: plain YAML retypes `true` or `123` and rejects a leading `[`, `&`, `-` or backtick. */
function yamlValue(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function checkName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || name.length > 64 || !SKILL_NAME.test(name)) {
    throw new Error('The name needs 1 to 64 characters: lowercase letters, digits and single hyphens.')
  }
}

export function saveSkill(input: { name: string; description: string; body: string; scope: SkillScope; cwd?: string; overwrite?: boolean }): { path: string } {
  const { name, scope } = input
  checkName(name)
  const description = String(input.description ?? '').replace(/\s+/g, ' ').trim()
  if (!description) throw new Error('Add a description so the agent knows when to use the skill.')
  if (description.length > 1024) throw new Error('The description can have at most 1024 characters.')
  if (scope !== 'user' && scope !== 'project') throw new Error('The scope is user or project.')
  const root = writableRoot(scope, input.cwd)

  const dir = path.join(root, name)
  // Taken: this folder exists, or a skill of that name in a higher-precedence root would hide the new one.
  // Shadowing a lower root (project over user) is deliberate and needs no overwrite.
  const cwd = input.cwd ?? null
  const roots = skillRoots(cwd, cwd ? ConfigManager.getInstance().isTrusted(cwd) : false)
  const rank = (p: string) => roots.findIndex(r => path.resolve(p) === path.resolve(r.dir) || path.resolve(p).startsWith(path.resolve(r.dir) + path.sep))
  const before = discoverSkills(cwd)
  const winner = before.skills.find(s => s.name === name)
  // A winner in another folder of the same or a higher root would beat the new copy, even with overwrite.
  if (winner && path.resolve(winner.dir) !== path.resolve(dir) && rank(winner.dir) >= rank(root)) {
    throw new Error(`Another skill named ${name} in ${winner.dir} takes precedence.`)
  }
  if (fs.existsSync(dir) && !input.overwrite) throw new Error(`A skill named ${name} already exists.`)
  const oldFile = path.join(dir, 'SKILL.md')
  if (input.overwrite && fs.existsSync(oldFile)) {
    const old = parseSkillFile(fs.readFileSync(oldFile, 'utf-8'), name)
    if (!('error' in old) && old.truncated) throw new Error('This skill is too large to edit here. Edit SKILL.md directly.')
  }

  const body = String(input.body ?? '').replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
  const text = `---\nname: ${name}\ndescription: ${yamlValue(description)}\n---\n\n${body}\n`
  const file = path.join(dir, 'SKILL.md')
  const created = !fs.existsSync(dir)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, text, 'utf-8')
  } catch (e) {
    throw new Error(`Could not write the skill: ${(e as Error).message}`)
  }
  // At the cap, a new skill can land past it and never show up; take it back.
  if (created && before.skills.length >= MAX_SKILLS) {
    const over = discoverSkills(cwd).skipped.some(k => path.resolve(k.file) === path.resolve(file) && k.reason === OVER_CAP)
    if (over) {
      fs.rmSync(dir, { recursive: true, force: true })
      throw new Error(OVER_CAP)
    }
  }
  return { path: file }
}

export function deleteSkill(input: { name: string; scope: SkillScope; cwd?: string }): void {
  const { name, scope } = input
  checkName(name)
  if (scope !== 'user' && scope !== 'project') throw new Error('The scope is user or project.')
  const dir = path.join(writableRoot(scope, input.cwd), name)
  if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
    // Only a skill of this scope outside .localcode (an .agents folder) gets the explanation.
    const elsewhere = discoverSkills(input.cwd ?? null).skills.some(s => s.name === name && s.scope === scope)
    throw new Error(elsewhere
      ? 'Only skills in a .localcode/skills folder can be deleted here.'
      : `No skill named ${name} in that scope.`)
  }
  fs.rmSync(dir, { recursive: true, force: true })
  // A stale "off" would switch a later skill of the same name off; keep it only while another one still exists.
  const cm = ConfigManager.getInstance()
  if (!cm.isSkillEnabled(name) && !discoverSkills(input.cwd ?? null).skills.some(s => s.name === name)) cm.setSkillEnabled(name, true)
}

/** The `/skills` list and the `/skills on|off <name>` switch, as text lines for the TUI. */
export function skillsCommand(args: string, cwd: string): { ok: boolean; lines: string[] } {
  const cm = ConfigManager.getInstance()
  const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean)
  const target = rest.join(' ')
  const found = () => discoverSkills(cwd, { trusted: cm.isTrusted(cwd) })
  if (sub === 'on' || sub === 'off') {
    if (!target) return { ok: false, lines: [`Usage: /skills ${sub} <name>`] }
    if (!found().skills.some(s => s.name === target)) return { ok: false, lines: [`No skill named ${target}. Type /skills for the list.`] }
    cm.setSkillEnabled(target, sub === 'on')
  } else if (sub) {
    return { ok: false, lines: ['Usage: /skills, /skills on <name> or /skills off <name>'] }
  }

  const { skills, skipped } = found()
  const plugins = pluginCommandNames()
  const w = Math.max(12, ...skills.map(s => s.name.length)) + 1
  const lines = ['**Skills**']
  if (skills.length === 0) lines.push('  No skills yet.')
  const indent = ' '.repeat(2 + w + 5 + 10)
  for (const s of skills) {
    const hidden = plugins.has(s.name) && !BUILTIN_COMMANDS.has(s.name) ? ' (hidden by a plugin command)' : ''
    lines.push(`  ${s.name.padEnd(w)}${(cm.isSkillEnabled(s.name) ? 'on' : 'off').padEnd(5)}${s.scope.padEnd(10)}${s.description}${hidden}`)
    for (const warning of s.warnings) lines.push(`${indent}${warning}`)
  }
  for (const k of skipped) lines.push(`  Skipped ${k.file}: ${k.reason}`)
  if (hasUntrustedSkills(cwd)) lines.push('', `  ${UNTRUSTED_HINT}`)
  lines.push('', '  /skills on <name>   /skills off <name>   Folders: ~/.localcode/skills, .localcode/skills')
  return { ok: true, lines }
}
