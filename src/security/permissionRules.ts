// Permission rules: allow, ask or deny a tool call before the usual approval
// (trusted folders, the permission card) decides. Written like
//   permissions: { allow: ["shell(npm test)", "edit(src/**)"], ask: ["git"], deny: ["shell(rm -rf:*)", "web"] }
// in the user's config.json, or in .localcode/settings.json of a project.
//
// Order: deny, then ask, then allow, then what LocalCode did before. A deny
// matches broadly (any command in a chain, any path of a move); an allow
// narrowly (the whole command, every path), and never one with a shell
// operator in it. Project rules count only in a trusted folder. A turn another
// agent started gets no allow at all, only deny and ask.

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ConfigManager } from '../config/ConfigManager'

export type RuleKind = 'allow' | 'ask' | 'deny'
/** The order rules are looked at in. */
export const RULE_KINDS: RuleKind[] = ['deny', 'ask', 'allow']

export interface PermissionRules { allow?: string[]; ask?: string[]; deny?: string[] }

export type RuleSource = 'user' | 'project'
export interface RuleSet { source: RuleSource; rules: PermissionRules }

/** What a word in --allow and in a rule stands for. */
export const TOOL_GROUPS: Record<string, string[]> = {
  edit: ['write_file', 'append_file', 'edit_file', 'delete_file', 'move_file', 'copy_file', 'create_dir'],
  shell: ['run_shell', 'run_tests'],
  git: ['git_commit', 'git_branch', 'git_stash'],
  web: ['http_request'],
}

/**
 * Rules know two more: reading, and the read-only web tools. Both only matter
 * for deny and ask, since they never ask otherwise.
 */
const RULE_GROUPS: Record<string, string[]> = {
  ...TOOL_GROUPS,
  web: [...TOOL_GROUPS.web, 'web_search', 'web_fetch'],
  read: ['read_file', 'list_files', 'find_files', 'search_files'],
}

/** Tools whose rule pattern is a path, relative to the project folder. */
const PATH_TOOLS = new Set([...RULE_GROUPS.edit, ...RULE_GROUPS.read])

/** After an allowed command, these would start another command or redirect its output. */
export const SHELL_OPERATOR = /[;&|<>`$\r\n(){}]/

/**
 * `command` is `pattern` itself or, with `args`, `pattern` followed by plain
 * arguments: never anything chained to it. Shared by --allow and the rules.
 */
export function commandMatches(pattern: string, command: string, args: boolean): boolean {
  const cmd = command.trim()
  if (cmd === pattern) return true
  if (!args || !cmd.startsWith(pattern + ' ')) return false
  return !SHELL_OPERATOR.test(cmd.slice(pattern.length))
}

const MAX_RULE_LENGTH = 500
/** Most rules of one kind a config may hold. */
export const MAX_RULES = 200

export interface ParsedRule {
  text: string
  /** A group (edit, shell, git, web, read), a tool, or mcp__<server> for all of its tools. */
  name: string
  /** shell(...): a command; edit(...)/read(...): a path glob. */
  pattern?: { type: 'command'; command: string; args: boolean } | { type: 'path'; glob: string }
}

const RULE_SHAPE = /^([A-Za-z_][\w-]*)(?:\(([\s\S]*)\))?$/

/** A rule as written, or what is wrong with it. */
export function parseRule(input: string): ParsedRule | { error: string } {
  const text = String(input ?? '').trim()
  if (!text) return { error: 'A rule is empty.' }
  if (text.length > MAX_RULE_LENGTH) return { error: `A rule has at most ${MAX_RULE_LENGTH} characters.` }
  const m = RULE_SHAPE.exec(text)
  if (!m) return { error: `Not a rule: "${text}". Write a tool or group, optionally with a pattern: shell(npm test), edit(src/**).` }
  const name = m[1]
  if (m[2] === undefined) return { text, name }
  const inner = m[2].trim()
  if (!inner) return { error: `"${text}" has an empty pattern. Leave out the brackets to match every call.` }
  if (name === 'shell' || name === 'run_shell') {
    // "npm run lint:*" and "npm run lint *": the command with any further arguments.
    const args = /(?::\*|\s\*)$/.test(inner)
    const command = (args ? inner.replace(/(?::\*|\s\*)$/, '') : inner).trim()
    if (!command) return { error: `"${text}" names no command.` }
    return { text, name, pattern: { type: 'command', command, args } }
  }
  if (name === 'edit' || name === 'read' || PATH_TOOLS.has(name)) {
    return { text, name, pattern: { type: 'path', glob: inner } }
  }
  return { error: `"${name}" takes no pattern. Patterns work with shell(...), edit(...) and read(...).` }
}

/** The calls a rule name covers. */
function nameCovers(name: string, tool: string): boolean {
  if (name === tool) return true
  if (RULE_GROUPS[name]?.includes(tool)) return true
  // mcp__server covers every tool of that server.
  return name.startsWith('mcp__') && !name.slice(5).includes('__') && tool.startsWith(name + '__')
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Where a command can start inside a longer one: after an operator, a quote or a space. */
const CMD_START = '(?:^|[\\s;&|()`\'"$])'
/** Where it ends: at the end, an operator or a quote. */
const CMD_END = '(?=\\s*(?:$|[;&|()`\'"\\r\\n<>]))'

/**
 * Deny and ask look at every command in the line, also one inside a chain,
 * a substitution or quotes (bash -c "..."), without regard to case or spacing.
 */
function commandMentions(command: string, cmd: string, args: boolean): boolean {
  const words = command.trim().split(/\s+/).map(escapeRe).join('\\s+')
  const re = new RegExp(CMD_START + words + (args ? '(?=$|[\\s;&|()`\'"<>])' : CMD_END), 'i')
  return re.test(cmd)
}

/** A path glob as a regular expression: ** any depth, * within one folder, ? one character. */
function globRegex(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?' } else re += '.*'
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += escapeRe(c)
  }
  // Windows and macOS file names do not care about case.
  return new RegExp(`^${re}$`, process.platform === 'linux' ? '' : 'i')
}

const slashes = (p: string) => p.replace(/\\/g, '/')

/** Whether `target` (absolute) is what `glob` names, from `workDir`. */
function pathMatches(glob: string, target: string, workDir: string): boolean {
  let g = slashes(glob.trim())
  if (g === '~' || g.startsWith('~/')) g = slashes(os.homedir()) + g.slice(1)
  if (g.startsWith('/') || /^[A-Za-z]:\//.test(g)) return globRegex(g).test(slashes(target))
  if (g.startsWith('./')) g = g.slice(2)
  const rel = slashes(path.relative(workDir, target))
  // A path outside the project only ever matches an absolute pattern.
  if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false
  return globRegex(g).test(rel)
}

/** The paths a call touches, absolute. */
function callPaths(tool: string, args: Record<string, unknown>, workDir: string): string[] {
  const raw = tool === 'move_file' || tool === 'copy_file'
    ? [args.from, args.to]
    : [args.path]
  return raw.map((p) => path.resolve(workDir, typeof p === 'string' && p.trim() ? p : '.'))
}

export interface RuleRequest {
  tool: string
  args: Record<string, unknown>
  workDir: string
}

/**
 * Whether one rule covers a call. `broad` (deny, ask): any command of a chain
 * or any of the paths; otherwise (allow) the whole command and every path.
 */
export function ruleMatches(rule: ParsedRule, req: RuleRequest, broad: boolean): boolean {
  const p = rule.pattern
  if (!p) return nameCovers(rule.name, req.tool)
  if (p.type === 'command') {
    if (req.tool !== 'run_shell') return false
    const cmd = String(req.args.command ?? '').trim()
    if (!cmd) return false
    if (broad) return commandMentions(p.command, cmd, p.args)
    return !SHELL_OPERATOR.test(cmd) && commandMatches(p.command, cmd, p.args)
  }
  if (!nameCovers(rule.name, req.tool) || !PATH_TOOLS.has(req.tool)) return false
  const paths = callPaths(req.tool, req.args, req.workDir)
  return broad
    ? paths.some((t) => pathMatches(p.glob, t, req.workDir))
    : paths.every((t) => pathMatches(p.glob, t, req.workDir))
}

export interface DecideOptions {
  /** Another agent started the turn: allow rules do not count. */
  delivered?: boolean
  /** CommandGuard flagged the command: only a user's allow naming it exactly lets it through. */
  dangerous?: boolean
  /** The call asks every time (agent_start): no allow rule covers it. */
  once?: boolean
}

export interface RuleDecision {
  kind: RuleKind | 'none'
  /** The rule that decided, as written. */
  rule?: string
  source?: RuleSource
}

/** What the rules say about a call: the first deny, else the first ask, else the first allow. */
export function decide(req: RuleRequest, sets: RuleSet[], opts: DecideOptions = {}): RuleDecision {
  for (const kind of RULE_KINDS) {
    if (kind === 'allow' && (opts.delivered || opts.once)) continue
    for (const set of sets) {
      for (const text of set.rules[kind] ?? []) {
        const rule = parseRule(text)
        if ('error' in rule) continue
        if (!ruleMatches(rule, req, kind !== 'allow')) continue
        if (kind === 'allow' && opts.dangerous) {
          // Only the user, and only by writing the command out.
          const exact = set.source === 'user' && rule.pattern?.type === 'command' && !rule.pattern.args
          if (!exact) continue
        }
        return { kind, rule: rule.text, source: set.source }
      }
    }
  }
  return { kind: 'none' }
}

// ── Where the rules live ─────────────────────────────────────────────────────

/** A project's own settings file. */
export function projectSettingsFile(workDir: string): string {
  return path.join(workDir, '.localcode', 'settings.json')
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

function cleanRules(v: unknown): PermissionRules {
  const o = v && typeof v === 'object' ? v as Record<string, unknown> : {}
  return { allow: asList(o.allow), ask: asList(o.ask), deny: asList(o.deny) }
}

/** The project's rules as written, whether or not they count; null without a file or a permissions entry. */
export function readProjectRules(workDir: string): PermissionRules | null {
  try {
    const raw = JSON.parse(fs.readFileSync(projectSettingsFile(workDir), 'utf-8'))
    return raw && typeof raw === 'object' && raw.permissions ? cleanRules(raw.permissions) : null
  } catch {
    return null
  }
}

/** The user's rules (config.json). */
export function userRules(): PermissionRules {
  return cleanRules(ConfigManager.getInstance().get().permissions)
}

/** The rules that count in `workDir`: the user's always, the project's in a trusted folder. */
export function activeRuleSets(workDir: string): RuleSet[] {
  const sets: RuleSet[] = [{ source: 'user', rules: userRules() }]
  if (workDir && ConfigManager.getInstance().isTrusted(workDir)) {
    const project = readProjectRules(workDir)
    if (project) sets.push({ source: 'project', rules: project })
  }
  return sets
}

/** decide() with the rules that count in the call's folder. */
export function permissionDecision(req: RuleRequest, opts: DecideOptions = {}): RuleDecision {
  return decide(req, activeRuleSets(req.workDir), opts)
}

/** Checks and tidies a whole set of the user's rules: trimmed, no duplicates. */
export function validateRules(v: unknown): PermissionRules | { error: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'Rules are an object with allow, ask and deny lists.' }
  const o = v as Record<string, unknown>
  const out: PermissionRules = {}
  for (const kind of ['allow', 'ask', 'deny'] as RuleKind[]) {
    const list = o[kind] ?? []
    if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) return { error: `${kind} is a list of rules.` }
    if (list.length > MAX_RULES) return { error: `At most ${MAX_RULES} ${kind} rules.` }
    const seen = new Set<string>()
    const clean: string[] = []
    for (const text of list as string[]) {
      const rule = parseRule(text)
      if ('error' in rule) return { error: rule.error }
      if (!seen.has(rule.text)) { seen.add(rule.text); clean.push(rule.text) }
    }
    out[kind] = clean
  }
  return out
}

/** Stores the user's rules. */
export function setUserRules(rules: PermissionRules): void {
  ConfigManager.getInstance().set({ permissions: { allow: rules.allow ?? [], ask: rules.ask ?? [], deny: rules.deny ?? [] } })
}

/** Adds one of the user's rules (moving it from another kind); the error when it is not a rule. */
export function addUserRule(kind: RuleKind, text: string): { ok: true; rule: string } | { error: string } {
  const rule = parseRule(text)
  if ('error' in rule) return rule
  const now = userRules()
  const next: PermissionRules = {}
  for (const k of ['allow', 'ask', 'deny'] as RuleKind[]) {
    const rest = (now[k] ?? []).filter((r) => r.trim() !== rule.text)
    next[k] = k === kind ? [...rest, rule.text] : rest
  }
  if ((next[kind] ?? []).length > MAX_RULES) return { error: `At most ${MAX_RULES} ${kind} rules.` }
  setUserRules(next)
  return { ok: true, rule: rule.text }
}

/** Removes a rule of the user's from every kind (or one); false when there was none. */
export function removeUserRule(text: string, kind?: RuleKind): boolean {
  const t = String(text ?? '').trim()
  const now = userRules()
  let found = false
  const next: PermissionRules = {}
  for (const k of ['allow', 'ask', 'deny'] as RuleKind[]) {
    const list = now[k] ?? []
    const keep = kind && kind !== k ? list : list.filter((r) => r.trim() !== t)
    if (keep.length !== list.length) found = true
    next[k] = keep
  }
  if (found) setUserRules(next)
  return found
}

// ── "Always allow" on a permission card ──────────────────────────────────────

/** Tools a card never offers a rule for: folder trust or their own approval covers them. */
const NO_RULE = new Set([...TOOL_GROUPS.edit, 'agent_send', 'agent_start'])
const SUGGEST_MAX = 200

/**
 * The allow rule a card may offer for this call: the command itself for a
 * shell command, the tool's name for most others; none where it would not
 * work (a chain, a dangerous command) or where folder trust is the answer.
 */
export function suggestRule(tool: string, args: Record<string, unknown>, dangerous = false): string | undefined {
  if (dangerous || NO_RULE.has(tool)) return undefined
  if (tool === 'run_shell') {
    const cmd = String(args.command ?? '').trim()
    // A command ending in * would read as "with any arguments".
    if (!cmd || cmd.length > SUGGEST_MAX || SHELL_OPERATOR.test(cmd) || /\*$/.test(cmd) || /\s{2,}/.test(cmd)) return undefined
    const rule = `shell(${cmd})`
    return 'error' in parseRule(rule) ? undefined : rule
  }
  return RULE_SHAPE.test(tool) ? tool : undefined
}

/** What a card's "Always allow ..." names: the command of a shell rule, else the rule. */
export function ruleLabel(rule: string): string {
  const m = /^(?:shell|run_shell)\(([\s\S]*)\)$/.exec(rule)
  return m ? m[1] : rule
}
