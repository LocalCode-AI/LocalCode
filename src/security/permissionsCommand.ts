// /permissions in the terminal: list the rules, add one, remove one. The
// words come from here so the command and its tests share them.

import { ConfigManager } from '../config/ConfigManager'
import {
  RULE_KINDS, addUserRule, parseRule, readProjectRules, removeUserRule, userRules,
  type PermissionRules, type RuleKind,
} from './permissionRules'

export type PermissionsReply =
  | { kind: 'info'; title: string; lines: string[] }
  | { kind: 'done'; text: string }
  | { kind: 'error'; text: string }

const USAGE = [
  '  /permissions allow shell(npm test)      Run it without asking',
  '  /permissions allow shell(npm run lint:*)  The command with any arguments',
  '  /permissions ask git                    Always ask, even in a trusted folder',
  '  /permissions deny shell(rm -rf:*)       Never run it',
  '  /permissions remove <rule>              Remove one of yours',
]

const HELP = [
  'Tools: edit, shell, git, web, read, or a tool name like run_tests.',
  'Patterns: shell(command), edit(src/**), read(.env).',
  'Order: deny, then ask, then allow. A rule for a command never covers one chained to it with && ; | or $( ).',
  'Dangerous commands ask unless a rule of yours writes the command out.',
]

function ruleLines(rules: PermissionRules): string[] {
  const lines: string[] = []
  for (const kind of RULE_KINDS) {
    for (const text of rules[kind] ?? []) {
      const bad = parseRule(text)
      lines.push(`  ${kind.padEnd(5)}  ${text}${'error' in bad ? '   (not understood, skipped)' : ''}`)
    }
  }
  return lines
}

/** The rules that count in `cwd`, and the project's that do not. */
export function permissionsReport(cwd: string): string[] {
  const mine = ruleLines(userRules())
  const project = readProjectRules(cwd)
  const trusted = ConfigManager.getInstance().isTrusted(cwd)
  const lines = ['**Your rules** (they count in every folder)', '', ...(mine.length ? mine : ['  None yet.'])]
  if (project) {
    const theirs = ruleLines(project)
    lines.push(
      '',
      '**This project** (.localcode/settings.json)',
      trusted ? '  They count: the folder is trusted.' : '  They do not count: the folder is not trusted (/trust . trusts it).',
      '',
      ...(theirs.length ? theirs : ['  None.']),
    )
  }
  return [...lines, '', ...HELP.map((l) => `  ${l}`), '', ...USAGE]
}

const isKind = (w: string): w is RuleKind => w === 'allow' || w === 'ask' || w === 'deny'

/** Runs `/permissions <args>` in `cwd`. */
export function permissionsCommand(args: string, cwd: string): PermissionsReply {
  const rest = args.trim()
  const [sub = '', ...more] = rest.split(/\s+/)
  const arg = rest.slice(sub.length).trim()
  if (!sub || sub === 'list') return { kind: 'info', title: 'permissions', lines: permissionsReport(cwd) }
  if (isKind(sub)) {
    if (!arg) return { kind: 'error', text: `Usage: /permissions ${sub} <rule>, e.g. /permissions ${sub} shell(npm test)` }
    const added = addUserRule(sub, arg)
    if ('error' in added) return { kind: 'error', text: added.error }
    return { kind: 'done', text: `${sub[0].toUpperCase()}${sub.slice(1)} rule added: ${added.rule}` }
  }
  if (sub === 'remove') {
    if (!arg || !more.length) return { kind: 'error', text: 'Usage: /permissions remove <rule>' }
    // "remove allow shell(x)" names the kind, too.
    const [first, ...tail] = arg.split(/\s+/)
    const removed = isKind(first) && tail.length && removeUserRule(arg.slice(first.length).trim(), first)
      ? true
      : removeUserRule(arg)
    return removed
      ? { kind: 'done', text: `Rule removed: ${arg}` }
      : { kind: 'error', text: `No rule of yours reads "${arg}". Rules of a project are changed in its .localcode/settings.json.` }
  }
  return { kind: 'error', text: `Unknown: /permissions ${sub}. Try allow, ask, deny, remove or list.` }
}
