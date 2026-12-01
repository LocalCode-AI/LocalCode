import chalk from 'chalk'
import { format } from 'util'
import { access } from 'fs/promises'
import { getAppVersion } from '../shared/version'
import type { AcpServer } from '../acp/server'

// Everything else loads on demand: `localcode acp` (the desktop app's agent)
// must not pay for Ink, React and the TUI, and the TUI not for the ACP server.
const args = process.argv.slice(2)
const cwd = process.cwd()
const appVersion = getAppVersion()
// In ACP mode stdout carries the protocol, so the other flags do not apply.
const acpMode = args[0] === 'acp'
// `localcode agents ...` is a plain command line tool: no TUI either.
const agentsMode = args[0] === 'agents'

// ── Flags ──────────────────────────────────────────────────────────────────
if (!acpMode && !agentsMode && (args.includes('--help') || args.includes('-h'))) {
  process.stdout.write(`
${chalk.bold.blue('⚡ LocalCode')} ${chalk.gray(`v${appVersion}`)} ${chalk.gray('— Futuristic AI Developer Terminal')}

${chalk.bold('Usage:')}
  ${chalk.blue('localcode')}                        Start interactive TUI
  ${chalk.blue('localcode')} <task>                 Run AI task directly
  ${chalk.blue('localcode')} --continue, -c         Pick up the last session in this folder
  ${chalk.blue('localcode')} --provider <p>         Override LLM provider
  ${chalk.blue('localcode')} --model <m>            Override model
  ${chalk.blue('localcode')} acp                    Run as an ACP agent over stdio (desktop app, Zed)
  ${chalk.blue('localcode')} agents <cmd>           Talk to LocalCode sessions: list, send, read, wait, install-skill, start
  ${chalk.blue('localcode')} --help                 Show this help

${chalk.bold('Examples:')}
  ${chalk.gray('localcode')}
  ${chalk.gray('localcode fix auth bug')}
  ${chalk.gray('localcode --provider ollama --model llama3 fix typescript errors')}
  ${chalk.gray('localcode --provider openai --model gpt-4o create REST API')}

${chalk.bold('Providers:')}  ollama · openai · claude · openrouter · lmstudio

${chalk.bold('Config:')}  ~/.localcode/config.json
`)
  process.exit(0)
}

if (!acpMode && !agentsMode && (args.includes('--version') || args.includes('-v'))) {
  process.stdout.write(`${appVersion}\n`)
  process.exit(0)
}

// ── ACP mode ───────────────────────────────────────────────────────────────
// stdout belongs to the protocol here: one JSON message per line, nothing else.
// So no TUI, no Discord, and console output goes to stderr.
if (acpMode) {
  // Windows commits an 8 MB stack for each libuv threadpool thread (4 by
  // default); the agent's file and DNS work is light, so 2 threads do. The pool
  // reads the variable when it starts, so start it now and put it back: shell
  // commands the agent runs keep their usual default.
  if (process.platform === 'win32' && process.env.UV_THREADPOOL_SIZE === undefined) {
    process.env.UV_THREADPOOL_SIZE = '2'
    await access(process.execPath).catch(() => undefined)
    delete process.env.UV_THREADPOOL_SIZE
  }
  const toStderr = (...parts: unknown[]) => { process.stderr.write(format(...parts) + '\n') }
  console.log = toStderr
  console.info = toStderr
  console.debug = toStderr
  console.warn = toStderr
  const log = (what: string, err: unknown) => toStderr(`localcode acp: ${what}: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  const [{ startAcpServer }, { loadPlugins }, { globalRegistry, globalCommandRegistry }, { killAllChildren, setDetachChildren }] = await Promise.all([
    import('../acp/server'),
    import('../plugins/loader.js'),
    import('../plugins/registry.js'),
    import('../agent/tools/shell'),
  ])
  let server: AcpServer | null = null
  // Save every chat before going: a turn cut short is still on disk.
  const quit = (code: number) => {
    try { server?.shutdown() } catch (err) { log('shutdown failed', err) }
    killAllChildren()
    process.exit(code)
  }
  process.on('unhandledRejection', (err) => log('unhandled rejection', err))
  process.on('uncaughtException', (err) => { log('uncaught exception', err); quit(1) })
  // Never fatal: a broken plugin must not take the agent down.
  await loadPlugins(globalRegistry, globalCommandRegistry).catch((err) => log('plugin load failed', err))
  setDetachChildren(true)
  server = startAcpServer(process.stdin, process.stdout)
  // The desktop app closes stdin to shut us down; exit even mid-turn, taking
  // running shell commands along so no orphan is left behind.
  server.peer.onClose(() => quit(0))
  process.on('SIGTERM', () => quit(0))
  process.on('SIGINT', () => quit(0))
  process.on('SIGHUP', () => quit(0))
  // Never fall through to the TUI; the process ends through onClose.
  await new Promise<never>(() => undefined)
}

// ── Agents CLI ─────────────────────────────────────────────────────────────
if (agentsMode) {
  const { runAgentsCli } = await import('../hub/cli')
  const code = await runAgentsCli(args.slice(1))
  // Exit only once stdout and stderr are flushed: a long answer in a pipe must not be cut off.
  process.stderr.write('', () => process.stdout.write('', () => process.exit(code)))
  await new Promise<never>(() => undefined)
}

// ── TUI modules ────────────────────────────────────────────────────────────
// One after another, in the order the static imports used to have: modules
// with load-time side effects must not race each other.
const { default: React } = await import('react')
const { render } = await import('ink')
const { createFullscreen, createMouseInput, attachPointer } = await import('../shared/screen')
const { pointerClick, pointerMove, getPanes } = await import('../shared/mouse')
const { setAnimations } = await import('../shared/anim')
const { prefs } = await import('../shared/settings')
const { App } = await import('../app')
const { ConfigManager } = await import('../config/ConfigManager')
const { discordPresence } = await import('../discord/DiscordPresence')
const { loadPlugins } = await import('../plugins/loader.js')
const { globalRegistry, globalCommandRegistry } = await import('../plugins/registry.js')

// ── Parse --provider / --model flags ──────────────────────────────────────
let remaining = [...args]

function extractFlag(flag: string): string | undefined {
  const idx = remaining.indexOf(flag)
  if (idx === -1) return undefined
  const val = remaining[idx + 1]
  remaining.splice(idx, 2)
  return val
}

const resume = remaining.includes('--continue') || remaining.includes('-c')
remaining = remaining.filter((a) => a !== '--continue' && a !== '-c')
const provider = extractFlag('--provider')
const model = extractFlag('--model')

if (provider || model) {
  ConfigManager.getInstance().setLLM({
    ...(provider && { provider: provider as any }),
    ...(model && { model }),
  })
}

const initialCommand = remaining.length > 0 ? remaining.join(' ') : undefined

// ── Fullscreen ─────────────────────────────────────────────────────────────
// In a terminal the UI owns the whole screen, like opencode: alternate screen,
// painted by shared/screen.ts. Piped output falls back to Ink's normal renderer.
const settings = prefs(ConfigManager.getInstance().get())
setAnimations(settings.animations)
const fullscreen = process.stdout.isTTY ? createFullscreen(process.stdout, { mouse: settings.mouse }) : null
const mouse = fullscreen && process.stdin.isTTY ? createMouseInput(process.stdin) : null
if (fullscreen && mouse) {
  // Clicks and hover go to the app; a drag selects text and copies it.
  attachPointer(fullscreen, mouse, {
    onClick: (x, y) => { pointerClick(x, y) },
    onMove: pointerMove,
    onCopy: (text) => mouse.events.emit('copied', text),
    panes: getPanes,
  })
}

// Anything printed straight to the console (plugins, libraries) would land in
// the middle of the painted screen. Hold it and print it once the UI is gone.
const deferredLogs: string[] = []
if (fullscreen) {
  const hold = (...parts: unknown[]) => { deferredLogs.push(format(...parts)) }
  console.log = hold
  console.info = hold
  console.warn = hold
  console.error = hold
  console.debug = hold
}

let restored = false
function restoreTerminal(): void {
  if (restored) return
  restored = true
  fullscreen?.leave()
  if (deferredLogs.length) process.stderr.write(deferredLogs.join('\n') + '\n')
}

function crash(err: unknown): void {
  restoreTerminal()
  discordPresence.destroy()
  // Print after leaving the alternate screen — otherwise the message is
  // thrown away with it and the app seems to vanish without a reason.
  process.stderr.write(`\nlocalcode crashed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`)
  process.exit(1)
}

process.on('exit', restoreTerminal)
process.on('SIGINT', () => { restoreTerminal(); discordPresence.destroy(); process.exit(0) })
process.on('SIGTERM', () => { restoreTerminal(); discordPresence.destroy(); process.exit(0) })
// A closed terminal: leave through 'exit', which also takes the agents started here along.
process.on('SIGHUP', () => { restoreTerminal(); discordPresence.destroy(); process.exit(129) })
process.on('uncaughtException', crash)
process.on('unhandledRejection', crash)

fullscreen?.enter()
loadPlugins(globalRegistry, globalCommandRegistry).catch(() => undefined)
// Discord status is opt-in (/settings → discord status).
if (settings.discord) {
  discordPresence.connect().then(() => discordPresence.update('idle', cwd)).catch(() => undefined)
}

// ── Launch Ink app ─────────────────────────────────────────────────────────
const { waitUntilExit } = render(
  React.createElement(App, { initialCommand, cwd, resume, wheel: mouse?.events, setMouse: fullscreen?.setMouse, onStatusChange: (s: string, dir: string) => discordPresence.update(s as any, dir) }),
  fullscreen
    ? {
        stdout: fullscreen.stream,
        ...(mouse ? { stdin: mouse.stream } : {}),
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    : { exitOnCtrlC: false, patchConsole: true },
)

waitUntilExit().then(() => {
  restoreTerminal()
  discordPresence.destroy()
  process.exit(0)
})
