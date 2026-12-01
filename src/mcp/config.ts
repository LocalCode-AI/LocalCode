// Where MCP servers come from: the user's config.json (`mcpServers`) and, for a
// project, `.mcp.json` and `.localcode/settings.json` in its folder. The format
// is Claude Code's, so existing files work as they are:
//   { "mcpServers": { "name": { "command": "npx", "args": [...], "env": {...} } } }
//   { "mcpServers": { "name": { "type": "http", "url": "https://...", "headers": {...} } } }

import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import { ConfigManager } from '../config/ConfigManager'

export interface StdioServerConfig {
  type?: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  /** Where the program runs; default: the project folder. */
  cwd?: string
}

export interface HttpServerConfig {
  /** http (Streamable HTTP, the default for a url) or sse (the older HTTP with Server-Sent Events). */
  type?: 'http' | 'streamable-http' | 'sse'
  url: string
  headers?: Record<string, string>
}

export type McpServerConfig = StdioServerConfig | HttpServerConfig

export type McpScope = 'user' | 'project'

export interface McpServerEntry {
  name: string
  scope: McpScope
  /** The file it was found in. */
  source: string
  /** The project folder of a project server. */
  root?: string
  /** One id per server and place: user:<name> or project:<folder>:<name>. */
  key: string
  /** The config as written (variables not filled in); absent when it is broken. */
  config?: McpServerConfig
  /** Why the entry cannot be used. */
  error?: string
}

/** Server names as they are allowed in tool names (mcp__<server>__<tool>). */
export const SERVER_NAME = /^[A-Za-z0-9_.-]{1,48}$/

export const PROJECT_FILES = ['.mcp.json', join('.localcode', 'settings.json')]

export const isHttp = (c: McpServerConfig): c is HttpServerConfig => typeof (c as HttpServerConfig).url === 'string'

const isStringMap = (v: unknown): v is Record<string, string> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string')

/** The config as LocalCode takes it, or why not. */
export function parseServer(raw: unknown): { config: McpServerConfig } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'not an object' }
  const r = raw as Record<string, unknown>
  const type = r.type
  if (typeof r.url === 'string' || type === 'http' || type === 'sse' || type === 'streamable-http') {
    if (typeof r.url !== 'string' || !r.url.trim()) return { error: 'url is missing' }
    if (type !== undefined && type !== 'http' && type !== 'sse' && type !== 'streamable-http') return { error: `unknown type "${String(type)}"` }
    if (r.headers !== undefined && !isStringMap(r.headers)) return { error: 'headers must map names to text' }
    return { config: { ...(type ? { type } : {}), url: r.url.trim(), ...(r.headers ? { headers: { ...(r.headers as Record<string, string>) } } : {}) } as HttpServerConfig }
  }
  if (type !== undefined && type !== 'stdio') return { error: `unknown type "${String(type)}"` }
  if (typeof r.command !== 'string' || !r.command.trim()) return { error: 'command is missing' }
  if (r.args !== undefined && !(Array.isArray(r.args) && r.args.every((a) => typeof a === 'string'))) return { error: 'args must be a list of text' }
  if (r.env !== undefined && !isStringMap(r.env)) return { error: 'env must map names to text' }
  if (r.cwd !== undefined && typeof r.cwd !== 'string') return { error: 'cwd must be text' }
  return {
    config: {
      command: r.command.trim(),
      ...(r.args ? { args: [...(r.args as string[])] } : {}),
      ...(r.env ? { env: { ...(r.env as Record<string, string>) } } : {}),
      ...(typeof r.cwd === 'string' ? { cwd: r.cwd } : {}),
    },
  }
}

function entriesOf(servers: unknown, base: Omit<McpServerEntry, 'name' | 'key' | 'config' | 'error'>, keyOf: (name: string) => string): McpServerEntry[] {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return []
  return Object.entries(servers as Record<string, unknown>).map(([name, raw]) => {
    const entry = { ...base, name, key: keyOf(name) }
    if (!SERVER_NAME.test(name)) return { ...entry, error: 'the name may only have letters, digits, "-", "_" and "." (at most 48)' }
    const parsed = parseServer(raw)
    return 'error' in parsed ? { ...entry, error: parsed.error } : { ...entry, config: parsed.config }
  })
}

/** A project file's servers; a file that is missing or not JSON has none (broken JSON says so). */
function readProjectFile(file: string): { servers: unknown; error?: string } {
  if (!existsSync(file)) return { servers: undefined }
  try {
    const json = JSON.parse(readFileSync(file, 'utf-8'))
    return { servers: json && typeof json === 'object' ? (json as Record<string, unknown>).mcpServers : undefined }
  } catch (e) {
    return { servers: undefined, error: `${file}: not valid JSON` }
  }
}

export const userKey = (name: string) => `user:${name}`
export const projectKey = (root: string, name: string) => `project:${resolve(root)}:${name}`

/**
 * Every server for a folder: the user's first, then the project's. A project
 * server with the name of one of the user's is left out (yours wins, so a
 * repository cannot stand in for it). Within a project, .localcode/settings.json
 * wins over .mcp.json. `cwd` null: the user's only.
 */
export function loadServers(cwd: string | null): { servers: McpServerEntry[]; problems: string[] } {
  const cfg = ConfigManager.getInstance()
  const problems: string[] = []
  const user = entriesOf(cfg.get().mcpServers, { scope: 'user', source: cfg.getConfigPath() }, userKey)
  const servers = [...user]
  if (cwd) {
    const root = resolve(cwd)
    const project = new Map<string, McpServerEntry>()
    for (const rel of PROJECT_FILES) {
      const file = join(root, rel)
      const { servers: raw, error } = readProjectFile(file)
      if (error) problems.push(error)
      for (const e of entriesOf(raw, { scope: 'project', source: file, root }, (n) => projectKey(root, n))) project.set(e.name, e)
    }
    for (const e of project.values()) {
      if (user.some((u) => u.name === e.name)) problems.push(`${e.source}: "${e.name}" is also one of your own servers; yours is used`)
      else servers.push(e)
    }
  }
  return { servers, problems }
}

/** Identifies one project server as written: a changed command needs a new approval. */
export function fingerprint(e: McpServerEntry): string {
  return createHash('sha256').update(JSON.stringify([e.key, e.config ?? null])).digest('hex').slice(0, 32)
}

// ── Variables ──────────────────────────────────────────────────────────────

const VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g

/** The variables a config uses, for the approval card: names only, never values. */
export function variablesOf(c: McpServerConfig): string[] {
  const texts = isHttp(c)
    ? [c.url, ...Object.values(c.headers ?? {})]
    : [c.command, ...(c.args ?? []), ...Object.values(c.env ?? {}), c.cwd ?? '']
  const names = new Set<string>()
  for (const t of texts) for (const m of t.matchAll(VAR)) names.add(m[1])
  return [...names]
}

/** `${VAR}` and `${VAR:-default}` filled in from `env`; a variable without a value or default is an error. */
export function expand(text: string, env: NodeJS.ProcessEnv, missing: Set<string>): string {
  return text.replace(VAR, (_, name: string, fallback?: string) => {
    const v = env[name]
    if (v !== undefined && v !== '') return v
    if (fallback !== undefined) return fallback
    missing.add(name)
    return ''
  })
}

/** The config ready to start, variables filled in; or which variables are missing. */
export function resolveConfig(c: McpServerConfig, env: NodeJS.ProcessEnv = process.env): { config: McpServerConfig } | { error: string } {
  const missing = new Set<string>()
  const x = (s: string) => expand(s, env, missing)
  const map = (m?: Record<string, string>) => (m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, x(v)])) : undefined)
  const config: McpServerConfig = isHttp(c)
    ? { ...c, url: x(c.url), ...(c.headers ? { headers: map(c.headers) } : {}) }
    : { ...c, command: x(c.command), ...(c.args ? { args: c.args.map(x) } : {}), ...(c.env ? { env: map(c.env) } : {}), ...(c.cwd ? { cwd: x(c.cwd) } : {}) }
  if (missing.size) return { error: `Environment variable ${[...missing].join(', ')} is not set` }
  return { config }
}

// ── Showing a server ─────────────────────────────────────────────────────────

/** Arguments on one line, quoted where they have spaces. */
const quoteArg = (a: string) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : JSON.stringify(a))

/**
 * What a server runs or where it connects, as written: the command line, or the
 * URL without its query (which may carry a key). Values of env and headers are
 * never part of it.
 */
export function describeServer(c: McpServerConfig): string {
  if (isHttp(c)) {
    try {
      const u = new URL(c.url)
      return `${u.protocol}//${u.host}${u.pathname}`
    } catch {
      return c.url.replace(/[?#].*$/, '')
    }
  }
  return [c.command, ...(c.args ?? [])].map(quoteArg).join(' ')
}

/** The names of the env variables or headers a server sets (never their values). */
export function secretNames(c: McpServerConfig): string[] {
  return Object.keys(isHttp(c) ? c.headers ?? {} : c.env ?? {})
}

/** Every value of env and headers, for hiding them in error text a server prints. */
export function secretValues(c: McpServerConfig): string[] {
  return Object.values(isHttp(c) ? c.headers ?? {} : c.env ?? {}).filter((v) => v.length >= 4)
}

/** `text` with the given values replaced by ***. */
export function redact(text: string, values: string[]): string {
  let out = text
  for (const v of values) out = out.split(v).join('***')
  return out
}
