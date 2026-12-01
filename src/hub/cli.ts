// `localcode agents ...`: the command line for foreign agents and humans to talk
// to LocalCode sessions through the hub. It only joins a running hub, never hosts
// one; `start`, which runs until Ctrl+C, is the exception.

import { execFileSync } from 'child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import * as path from 'path'
import { createInterface } from 'readline'
import { userHome } from '../shared/home'
import { HubClient } from './client'
import { AGENTS_SKILL, AGENTS_SKILL_NAME } from './skillText'
import { HUB_ERROR, type AgentInfo } from './types'

const DEFAULT_TIMEOUT_S = 120
/** Longest a call may take when it does not wait for an agent's answer. */
const HUB_GUARD_MS = 10_000

const USAGE = `Usage:
  localcode agents list [--json]
  localcode agents send <id|name> <text...> [--wait] [--timeout <s>] [--from <name>]
  localcode agents read <id|name>
  localcode agents wait <id|name> [--timeout <s>]
  localcode agents install-skill [--dir <path>] [--force]
  localcode agents start <claude|codex|gemini|opencode> [--cwd <dir>]
  localcode agents mcp          (the hub as an MCP server on stdio, for agents)
`

interface Io {
  out: (s: string) => void
  err: (s: string) => void
  /** start: asks the human a yes/no question; default: a line from the terminal. */
  ask?: (question: string, signal?: AbortSignal) => Promise<boolean>
  /** start: runs until this resolves; default: Ctrl+C. */
  until?: Promise<void>
}

class CliExit extends Error {
  constructor(public readonly code: number, message: string) { super(message) }
}

interface Parsed { positional: string[]; flags: Map<string, string | true> }

const VALUE_FLAGS = new Set(['--timeout', '--from', '--dir', '--cwd'])
const BOOL_FLAGS = new Set(['--json', '--wait', '--force'])

/** `textAfter`: positionals from that index on are message text, so only known flags are options there; `--` ends options. */
function parse(args: string[], textAfter = Infinity): Parsed {
  const positional: string[] = []
  const flags = new Map<string, string | true>()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (VALUE_FLAGS.has(a)) {
      const v = args[++i]
      if (v === undefined) throw new CliExit(1, `${a} needs a value.`)
      flags.set(a, v)
    } else if (BOOL_FLAGS.has(a)) {
      flags.set(a, true)
    } else if (a.startsWith('--') && a.length > 2 && positional.length < textAfter) {
      throw new CliExit(1, `Unknown option ${a}.`)
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function timeoutSeconds(p: Parsed): number {
  const v = p.flags.get('--timeout')
  if (v === undefined) return DEFAULT_TIMEOUT_S
  const n = Number(v)
  if (typeof v !== 'string' || !Number.isFinite(n) || n <= 0) throw new CliExit(1, '--timeout must be a number of seconds above 0.')
  return n
}

/** Best-effort name of the process that started us; "terminal" when unknown or slow. */
function parentName(): string {
  // Asking Windows for it (wmic, PowerShell) takes far longer than it is worth.
  if (process.platform === 'win32') return 'terminal'
  try {
    const name = process.platform === 'linux'
      ? readFileSync(`/proc/${process.ppid}/comm`, 'utf8')
      : execFileSync('ps', ['-o', 'comm=', '-p', String(process.ppid)], { encoding: 'utf8', timeout: 200, stdio: ['ignore', 'pipe', 'ignore'] })
    return path.basename(name.trim()) || 'terminal'
  } catch {
    return 'terminal'
  }
}

function senderName(p: Parsed): string {
  const f = p.flags.get('--from')
  if (typeof f === 'string') return f
  return process.env.LOCALCODE_AGENT_NAME?.trim() || parentName()
}

function table(list: AgentInfo[]): string {
  if (list.length === 0) return '(no agents)\n'
  const rows = list.map((a) => [a.id, a.name, a.kind, a.state, a.cwd])
  const width = [0, 1, 2, 3].map((c) => Math.max(...rows.map((r) => r[c].length)))
  return rows.map((r) => [...[0, 1, 2, 3].map((c) => r[c].padEnd(width[c])), r[4]].join('  ')).join('\n') + '\n'
}

function resolveTarget(list: AgentInfo[], target: string): AgentInfo {
  const byId = list.find((a) => a.id === target)
  if (byId) return byId
  const lower = target.toLowerCase()
  const named = list.filter((a) => a.name.toLowerCase() === lower)
  if (named.length === 1) return named[0]
  if (named.length === 0) throw new CliExit(2, `No agent named "${target}". Run "localcode agents list".`)
  throw new CliExit(2, `"${target}" matches several agents, use an id:\n${table(named).trimEnd()}`)
}

function skillRoots(): string[] {
  const home = userHome()
  const roots: string[] = []
  for (const [parent, always] of [['.claude', false], ['.agents', true], ['.codex', false]] as const) {
    const base = path.join(home, parent)
    if (always || existsSync(base)) roots.push(path.join(base, 'skills'))
  }
  return roots
}

function installSkill(p: Parsed, io: Io): void {
  const dir = p.flags.get('--dir')
  const roots = typeof dir === 'string' ? [path.resolve(dir)] : skillRoots()
  for (const root of roots) {
    const file = path.join(root, AGENTS_SKILL_NAME, 'SKILL.md')
    try {
      const old = existsSync(file) ? readFileSync(file, 'utf8') : null
      if (old === AGENTS_SKILL) { io.out(`Up to date ${file}\n`); continue }
      if (old !== null && !p.flags.has('--force')) { io.out(`Kept ${file} (it differs, use --force to replace)\n`); continue }
      mkdirSync(path.dirname(file), { recursive: true })
      if (old !== null) copyFileSync(file, file + '.bak')
      writeFileSync(file, AGENTS_SKILL)
      io.out(old === null ? `Wrote ${file}\n` : `Replaced ${file} (old copy in SKILL.md.bak)\n`)
    } catch (e: any) {
      throw new CliExit(1, `Could not write ${file}: ${e?.message ?? e}`)
    }
  }
}

/** Fails with a hub error when a call that waits for nobody takes too long. */
function guard<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout
  const hung = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CliExit(1, 'The LocalCode hub did not answer.')), HUB_GUARD_MS)
  })
  return Promise.race([promise, hung]).finally(() => clearTimeout(timer))
}

async function withHub<T>(fn: (c: HubClient) => Promise<T>): Promise<T> {
  let client: HubClient
  try {
    client = await guard(HubClient.connect({ host: false }))
  } catch (e: any) {
    if (e?.code === 'NO_HUB') throw new CliExit(1, 'No LocalCode session is running.')
    throw e
  }
  try {
    return await fn(client)
  } finally {
    await client.close()
  }
}

/** `waitedSeconds` is set only when the call waited for an answer. */
function mapError(e: unknown, waitedSeconds?: number): CliExit {
  if (e instanceof CliExit) return e
  const code = (e as { code?: unknown })?.code
  const message = (e as Error)?.message ?? String(e)
  if (code === 'NO_HUB') return new CliExit(1, 'No LocalCode session is running.')
  if (code === HUB_ERROR.NOT_FOUND) return new CliExit(2, message)
  if (code === HUB_ERROR.TIMEOUT) {
    return new CliExit(3, waitedSeconds !== undefined ? `No answer within ${waitedSeconds} s.` : 'The agent did not accept the message in time.')
  }
  return new CliExit(1, message)
}

async function run(args: string[], io: Io): Promise<void> {
  const [sub, ...rest] = args
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') { io.out(USAGE); return }
  const p = parse(rest, sub === 'send' ? 1 : Infinity)
  const need = (n: number, what: string) => { if (p.positional.length < n) throw new CliExit(1, `Missing ${what}.\n${USAGE}`) }
  switch (sub) {
    case 'mcp': {
      // stdout carries the protocol now: nothing else may write to it.
      const { runHubMcp } = await import('./mcp')
      return runHubMcp(process.stdin, process.stdout)
    }
    case 'list':
      return withHub(async (c) => {
        const list = await guard(c.list())
        io.out(p.flags.has('--json') ? JSON.stringify(list, null, 2) + '\n' : table(list))
      })
    case 'send': {
      need(2, 'target and text')
      const seconds = timeoutSeconds(p)
      const text = p.positional.slice(1).join(' ')
      const from = senderName(p)
      const wait = p.flags.has('--wait')
      return withHub(async (c) => {
        const target = resolveTarget(await guard(c.list()), p.positional[0])
        if (wait) {
          const r = await c.prompt(target.id, text, { from, waitMs: seconds * 1000 })
          io.out((r.answer ?? '') + '\n')
        } else {
          await guard(c.prompt(target.id, text, { from }))
          io.out(`Sent to ${target.name}.\n`)
        }
      }).catch((e) => { throw mapError(e, wait ? seconds : undefined) })
    }
    case 'read':
      need(1, 'target')
      return withHub(async (c) => {
        const target = resolveTarget(await guard(c.list()), p.positional[0])
        const r = await guard(c.read(target.id))
        io.out(r.answer ? r.answer + '\n' : `No answer yet (${target.name} is ${r.state}).\n`)
      })
    case 'wait': {
      need(1, 'target')
      const seconds = timeoutSeconds(p)
      return withHub(async (c) => {
        const target = resolveTarget(await guard(c.list()), p.positional[0])
        const r = await c.wait(target.id, seconds * 1000)
        io.out(r.answer ? r.answer + '\n' : `No answer yet (${r.state}).\n`)
      }).catch((e) => { throw mapError(e, seconds) })
    }
    case 'install-skill':
      return installSkill(p, io)
    case 'start': {
      need(1, 'agent')
      const dir = p.flags.get('--cwd')
      return startAgent(p.positional[0], typeof dir === 'string' ? path.resolve(dir) : process.cwd(), io)
    }
    default:
      throw new CliExit(1, `Unknown command "${sub}".\n${USAGE}`)
  }
}

/** y/n questions on the terminal, one at a time; no terminal or no answer in time is a no. */
function terminalAsk(io: Io): { ask: (q: string, signal?: AbortSignal) => Promise<boolean>; close: () => void } {
  let rl: import('readline').Interface | null = null
  let closed = false
  let chain: Promise<unknown> = Promise.resolve()
  const one = (q: string, signal?: AbortSignal) => new Promise<boolean>((resolve) => {
    if (closed || signal?.aborted) return resolve(false)
    // Not a terminal-mode interface: Ctrl+C stays a signal for the process.
    if (!rl) {
      rl = createInterface({ input: process.stdin, terminal: false })
      // No terminal input any more (stdin ended): every later question is a no.
      rl.once('close', () => { closed = true })
    }
    const r = rl
    const finish = (yes: boolean) => {
      r.off('line', onLine)
      r.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
      resolve(yes)
    }
    const onLine = (line: string) => finish(/^y(es)?$/i.test(line.trim()))
    const onClose = () => finish(false)
    const onAbort = () => { io.out('\nNo answer in time: denied.\n'); finish(false) }
    r.on('line', onLine)
    r.once('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
    io.out(q)
  })
  return {
    ask: (q, signal) => {
      const next = chain.then(() => one(q, signal))
      chain = next.catch(() => {})
      return next
    },
    close: () => { closed = true; rl?.close() },
  }
}

/** Waits for Ctrl+C. */
function interrupted(): Promise<void> {
  return new Promise((resolve) => process.once('SIGINT', () => resolve()))
}

/** `agents start`: runs the agent in the foreground, printing what it is sent and what it answers. */
async function startAgent(kind: string, cwd: string, io: Io): Promise<void> {
  const { exitOnSignals, isForeignKind, startForeign, unknownKind } = await import('./foreign')
  const { Presence } = await import('./presence')
  if (!isForeignKind(kind)) throw new CliExit(1, unknownKind(kind))
  let dir = false
  try { dir = statSync(cwd).isDirectory() } catch { /* missing */ }
  if (!dir) throw new CliExit(1, `No such folder: ${cwd}`)
  const terminal = io.ask ? null : terminalAsk(io)
  const ask = io.ask ?? terminal!.ask
  // Asked for by name on the command line: the hub setting does not apply.
  const presence = new Presence({ enabled: () => true })
  const stopped = io.until ?? interrupted()
  // kill <pid> or a closed terminal: exit through 'exit', which kills the agent's tree.
  if (!io.until) exitOnSignals()
  let starting = true
  // Ctrl+C while it starts: leave at once; the exit takes the half-started agent along.
  if (!io.until) void stopped.then(() => { if (starting) process.exit(130) })
  let agent: Awaited<ReturnType<typeof startForeign>>
  try {
    agent = await startForeign(kind, cwd, {
      askPermission: async (req) => ((await ask(`${req.reason}. Allow? [y/n] `, req.signal)) ? 'allow' : 'deny'),
    }, { presence })
  } catch (e: any) {
    terminal?.close()
    await presence.close()
    throw new CliExit(1, e?.message ?? String(e))
  } finally {
    starting = false
  }
  const name = agent.name
  io.out(`Started ${name} (${agent.id}) in ${cwd}. Ctrl+C stops it.\n`)
  agent.on('delivery', (d: { from: string; text: string }) => io.out(`\n${d.from}: ${d.text}\n`))
  agent.on('answer', (d: { text: string }) => io.out(`${name}: ${d.text}\n`))
  agent.on('failed', (d: { error: string }) => io.err(`${name}: ${d.error}\n`))
  agent.on('permission', (d: { title: string; allowed: boolean }) => io.out(`${d.allowed ? 'Allowed' : 'Denied'}: ${d.title}\n`))
  const how = await Promise.race([stopped.then(() => 'stopped' as const), agent.exited.then(() => 'exited' as const)])
  // Ctrl+C reaches the agent too, which may end before the signal gets here.
  const byUser = how === 'stopped' || await Promise.race([stopped.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 300))])
  await agent.stop()
  terminal?.close()
  await presence.close()
  if (!byUser) throw new CliExit(1, `${name} stopped.`)
  io.out(`Stopped ${name}.\n`)
}

/** Runs `localcode agents <args>` and returns the exit code. */
export async function runAgentsCli(args: string[], io: Io = {
  out: (s) => { process.stdout.write(s) },
  err: (s) => { process.stderr.write(s) },
}): Promise<number> {
  try {
    await run(args, io)
    return 0
  } catch (e) {
    const x = mapError(e)
    io.err(x.message.replace(/\n?$/, '\n'))
    return x.code
  }
}
