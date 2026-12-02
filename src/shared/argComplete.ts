// Tab completion for what follows a slash command: /model <name>, /theme <name>,
// /think <level>, /goal ... --steps, /session load <name>, /mcp on <server>,
// /jobs stop <id>, and your own commands whose argument-hint lists choices
// ("[staging|prod]"). The candidates are full command lines, so the / menu
// shows, moves through and takes them like commands. Pure: the app hands in
// where the values come from, read only when the input asks for them.

/** One entry of the / menu. */
export interface ArgItem {
  cmd: string
  description: string
}

export interface ArgValue {
  value: string
  description?: string
}

/** Where the values come from; each is called only for the command typed. */
export interface ArgSources {
  /** The models the server offers (may be empty while they load). */
  models: () => string[]
  themes: () => ArgValue[]
  thinking: () => readonly string[]
  sessions: () => string[]
  mcpServers: () => string[]
  mcpTemplates: () => ArgValue[]
  /** Background commands still running. */
  jobs: () => ArgValue[]
  lspServers: () => string[]
  /** Your own commands with their argument-hint. */
  custom: () => Array<{ name: string; argumentHint: string }>
}

export interface ArgCompletion {
  /** The / menu's title for these candidates. */
  title: string
  /** Candidates for the word at the cursor, as whole command lines; best first. */
  items: ArgItem[]
  /** The word being completed ('' right after a space). */
  word: string
  /** The arguments still to type, shown faintly after the cursor (your own commands); '' for none. */
  hint: string
}

/** At most this many candidates. */
export const ARG_ITEMS_MAX = 50

interface Rule {
  /** The command and its subcommand, with the space after them ("/mcp on "). */
  prefix: string
  title: string
  values: (s: ArgSources) => ArgValue[]
}

const plain = (list: readonly string[], description?: string): ArgValue[] => list.map((value) => ({ value, ...(description ? { description } : {}) }))

const RULES: Rule[] = [
  { prefix: '/model ', title: 'models', values: (s) => plain(s.models(), 'use for this mode') },
  { prefix: '/config model ', title: 'models', values: (s) => plain(s.models(), 'the default model') },
  { prefix: '/theme ', title: 'themes', values: (s) => s.themes() },
  { prefix: '/think ', title: 'thinking', values: (s) => s.thinking().map((value) => ({ value, description: THINK_HINT[value] ?? '' })) },
  { prefix: '/session load ', title: 'sessions', values: (s) => plain(s.sessions()) },
  { prefix: '/session delete ', title: 'sessions', values: (s) => plain(s.sessions()) },
  { prefix: '/mcp on ', title: 'mcp servers', values: (s) => plain(s.mcpServers()) },
  { prefix: '/mcp off ', title: 'mcp servers', values: (s) => plain(s.mcpServers()) },
  { prefix: '/mcp restart ', title: 'mcp servers', values: (s) => plain(s.mcpServers()) },
  { prefix: '/mcp remove ', title: 'mcp servers', values: (s) => plain(s.mcpServers()) },
  { prefix: '/mcp add ', title: 'ready-made servers', values: (s) => s.mcpTemplates() },
  { prefix: '/jobs stop ', title: 'background', values: (s) => [...s.jobs(), { value: 'all', description: 'every one' }] },
  { prefix: '/lsp install ', title: 'language servers', values: (s) => plain(s.lspServers()) },
]

const THINK_HINT: Record<string, string> = {
  auto: 'the server decides',
  on: 'think before answering',
  off: 'answer straight away',
  low: 'a little',
  medium: 'more',
  high: 'the most',
}

const GOAL_FLAGS: ArgValue[] = [
  { value: '--steps ', description: 'at most this many steps (default 20)' },
  { value: '--time ', description: 'stop after this long, e.g. 30m' },
  { value: '--tokens ', description: 'stop after this many tokens, e.g. 200k' },
]

/** Candidates whose value starts with `word` first, then those that contain it; any case. */
export function rank(values: ArgValue[], word: string): ArgValue[] {
  const w = word.toLowerCase()
  const seen = new Set<string>()
  const starts: ArgValue[] = []
  const inside: ArgValue[] = []
  for (const v of values) {
    const key = v.value.toLowerCase()
    if (!v.value || seen.has(key)) continue
    seen.add(key)
    if (key === w) starts.unshift(v)
    else if (key.startsWith(w)) starts.push(v)
    else if (w && key.includes(w)) inside.push(v)
  }
  return [...starts, ...inside].slice(0, ARG_ITEMS_MAX)
}

/** The choices one argument-hint group offers: "[staging|prod]" gives both; "<file>" none. */
export function hintChoices(group: string): string[] {
  const inner = group.replace(/^[[<(]/, '').replace(/[\]>)]$/, '')
  if (!inner.includes('|')) return []
  return inner.split('|').map((x) => x.trim()).filter((x) => x && !/\s/.test(x)).slice(0, 20)
}

/** An argument-hint split into its groups: "<env> [branch|main]" gives ["<env>", "[branch|main]"]. */
export const hintGroups = (hint: string): string[] => hint.match(/[[<(][^\]>)]*[\]>)]|\S+/g) ?? []

/**
 * The completion for `input` when it stands at an argument of a command that
 * has candidates; null otherwise (the / menu then lists commands as before).
 */
export function argCompletion(input: string, src: ArgSources): ArgCompletion | null {
  if (!input.startsWith('/') || input.includes('\n')) return null
  const lower = input.toLowerCase()

  // A known command: one argument, its values.
  const rule = RULES.filter((r) => lower.startsWith(r.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0]
  if (rule) {
    const word = input.slice(rule.prefix.length)
    if (/\s/.test(word)) return null
    const items = rank(rule.values(src), word).map((v) => ({ cmd: rule.prefix + v.value, description: v.description ?? '' }))
    return { title: rule.title, items, word, hint: '' }
  }

  // /goal <text> --st…: its budget flags.
  if (lower.startsWith('/goal ')) {
    const word = /(\S*)$/.exec(input)![1]
    if (!word.startsWith('-')) return null
    const head = input.slice(0, input.length - word.length)
    const items = rank(GOAL_FLAGS, word).map((v) => ({ cmd: head + v.value, description: v.description ?? '' }))
    return { title: 'goal budget', items, word, hint: '' }
  }

  // Your own command: choices from its argument-hint, and the rest of the hint as a ghost.
  const m = /^\/([a-z0-9_-]+) ([\s\S]*)$/i.exec(input)
  if (!m) return null
  const own = src.custom().find((c) => c.name.toLowerCase() === m[1].toLowerCase())
  if (!own || !own.argumentHint) return null
  const rest = m[2]
  const done = rest.split(/\s+/).filter(Boolean)
  const atNew = rest === '' || /\s$/.test(rest)
  const word = atNew ? '' : done[done.length - 1]
  const index = atNew ? done.length : done.length - 1
  const groups = hintGroups(own.argumentHint)
  const head = input.slice(0, input.length - word.length)
  const items = rank(plain(hintChoices(groups[index] ?? '')), word).map((v) => ({ cmd: head + v.value, description: groups[index] ?? '' }))
  const hint = atNew ? groups.slice(index).join(' ') : ''
  return { title: `/${own.name}`, items, word, hint }
}
