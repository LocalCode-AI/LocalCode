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
// `localcode automations ...`: list, add, run and remove scheduled tasks; no TUI.
const automationsMode = args[0] === 'automations'

// ── Flags ──────────────────────────────────────────────────────────────────
if (!acpMode && !agentsMode && !automationsMode && (args.includes('--help') || args.includes('-h'))) {
  process.stdout.write(`
${chalk.bold.blue('⚡ LocalCode')} ${chalk.gray(`v${appVersion}`)} ${chalk.gray('· AI coding agent for local models')}

${chalk.bold('Usage:')}
  ${chalk.blue('localcode')}                        Start interactive TUI
  ${chalk.blue('localcode')} <task>                 Start the TUI and run the task
  ${chalk.blue('localcode')} --continue, -c         Pick up the last session in this folder
  ${chalk.blue('localcode')} --worktree             Work on a new branch in a separate folder (git worktree)
  ${chalk.blue('localcode')} --provider <p>         Override LLM provider
  ${chalk.blue('localcode')} --model <m>            Override model
  ${chalk.blue('localcode')} acp                    Run as an ACP agent over stdio (desktop app, Zed)
  ${chalk.blue('localcode')} agents <cmd>           Talk to LocalCode sessions: list, send, read, wait, install-skill, start
  ${chalk.blue('localcode')} automations <cmd>      Scheduled tasks: list, add, run, remove
  ${chalk.blue('localcode')} --help                 Show this help

${chalk.bold('Scripts and CI:')}
  ${chalk.blue('localcode')} --json <task>          Run without the TUI, print one JSON result on stdout
  ${chalk.blue('localcode')} --json-stream <task>   One JSON line per event, the result last
  ${chalk.blue('localcode')} --output-format json|json-stream <task>
  ${chalk.blue('  --allow')} <pattern>              Allow what would ask, repeatable: edit, shell, git, web,
                                   a tool name, or a command such as "npm test". The rest is denied.
  Exit codes: 0 done, 1 failed or denied, 2 bad arguments.

${chalk.bold('In the TUI:')}
  /remember <note>  or  # <note>   Add a note to the project rules (LOCALCODE.md)
  /remember --global <note>        Add a note for every project (~/.localcode/LOCALCODE.md)
  /search <words>                  Find words in every chat on this computer
  /compact                         Summarize the conversation (automatic from 85% context)
  /worktree                        A separate branch: review, merge, keep or discard it

${chalk.bold('Examples:')}
  ${chalk.gray('localcode')}
  ${chalk.gray('localcode fix auth bug')}
  ${chalk.gray('localcode --provider ollama --model llama3 fix typescript errors')}
  ${chalk.gray('localcode --json --allow edit --allow "npm test" fix the failing test')}

${chalk.bold('Providers:')}  lmstudio · ollama · openai-compatible (llama.cpp server, vLLM, Jan, LocalAI)

${chalk.bold('Config:')}  ~/.localcode/config.json
`)
  process.exit(0)
}

if (!acpMode && !agentsMode && !automationsMode && (args.includes('--version') || args.includes('-v'))) {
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

// ── Automations CLI ────────────────────────────────────────────────────────
if (automationsMode) {
  // A run's chat and its model output go to stdout; console output of the agent to stderr.
  const toStderr = (...parts: unknown[]) => { process.stderr.write(format(...parts) + '\n') }
  console.log = toStderr
  console.info = toStderr
  console.debug = toStderr
  console.warn = toStderr
  const [{ runAutomationsCli }, { killAllChildren }] = await Promise.all([
    import('../automations/cli'),
    import('../agent/tools/shell'),
  ])
  const stop = new AbortController()
  process.on('SIGINT', () => stop.abort())
  process.on('SIGTERM', () => stop.abort())
  let code = 1
  try {
    if (args[1] === 'run') {
      // A run uses plugins like any chat; a broken one must not fail it.
      const [{ loadPlugins }, { globalRegistry, globalCommandRegistry }] = await Promise.all([import('../plugins/loader.js'), import('../plugins/registry.js')])
      await loadPlugins(globalRegistry, globalCommandRegistry).catch((err) => toStderr(`localcode: plugin load failed: ${err instanceof Error ? err.message : String(err)}`))
    }
    code = await runAutomationsCli(args.slice(1), { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }, { cwd, signal: stop.signal })
  } catch (err) {
    toStderr(`localcode: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  }
  killAllChildren()
  process.stderr.write('', () => process.stdout.write('', () => process.exit(code)))
  await new Promise<never>(() => undefined)
}

// ── Script mode ────────────────────────────────────────────────────────────
// `localcode --json <task>`: no TUI. stdout carries the JSON and nothing else,
// so console output goes to stderr, as in ACP mode.
const scriptMode = !acpMode && !agentsMode && !automationsMode && args.some((a) => a === '--json' || a === '--json-stream' || a === '--output-format')
if (scriptMode) {
  const toStderr = (...parts: unknown[]) => { process.stderr.write(format(...parts) + '\n') }
  console.log = toStderr
  console.info = toStderr
  console.debug = toStderr
  console.warn = toStderr
  const { parseScriptArgs, runScript, SCRIPT_USAGE } = await import('../script/run')
  const parsed = parseScriptArgs(args)
  let code = 2
  if (!parsed || 'error' in parsed) {
    process.stderr.write(`localcode: ${parsed ? parsed.error : 'No output format given.'}\n\n${SCRIPT_USAGE}`)
  } else {
    const [{ ConfigManager }, { loadPlugins }, { globalRegistry, globalCommandRegistry }, { killAllChildren }] = await Promise.all([
      import('../config/ConfigManager'),
      import('../plugins/loader.js'),
      import('../plugins/registry.js'),
      import('../agent/tools/shell'),
    ])
    // The same as for the TUI: the flags choose the server and model.
    if (parsed.provider || parsed.model) {
      ConfigManager.getInstance().setLLM({
        ...(parsed.provider && { provider: parsed.provider as any }),
        ...(parsed.model && { model: parsed.model }),
      })
    }
    // Never fatal: a broken plugin must not fail the run.
    await loadPlugins(globalRegistry, globalCommandRegistry).catch((err) => toStderr(`localcode: plugin load failed: ${err instanceof Error ? err.message : String(err)}`))
    const stop = new AbortController()
    const interrupt = () => stop.abort()
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', interrupt)
    try {
      code = await runScript(parsed, { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }, { cwd, signal: stop.signal })
    } catch (err) {
      toStderr(`localcode: ${err instanceof Error ? err.stack || err.message : String(err)}`)
      code = 1
    }
    // Commands the run started end with it.
    killAllChildren()
  }
  // Exit only once stdout and stderr are flushed: the JSON in a pipe must not be cut off.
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
const { applyThemeSetting } = await import('../shared/themes')
const { App } = await import('../app')
const { ConfigManager } = await import('../config/ConfigManager')
const { discordPresence } = await import('../discord/DiscordPresence')
const { loadPlugins } = await import('../plugins/loader.js')
const { globalRegistry, globalCommandRegistry } = await import('../plugins/registry.js')
const { exitNote, setCurrentWorktree } = await import('../hooks/worktreeCommand')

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
const worktree = remaining.includes('--worktree')
remaining = remaining.filter((a) => a !== '--worktree')
const provider = extractFlag('--provider')
const model = extractFlag('--model')

if (provider || model) {
  const { DEFAULT_URLS } = await import('../llm/providerInfo')
  if (provider && !(provider in DEFAULT_URLS)) {
    process.stderr.write(`Unknown provider "${provider}". Use one of: ${Object.keys(DEFAULT_URLS).join(', ')}.\n`)
    process.exit(2)
  }
  const llm = ConfigManager.getInstance().get().llm
  // A new provider gets its own usual address, unless the address was set by hand for another server.
  const switching = provider && provider !== llm.provider
  const movedAddress = switching && (!llm.baseURL || llm.baseURL === DEFAULT_URLS[llm.provider])
  ConfigManager.getInstance().setLLM({
    ...(provider && { provider: provider as keyof typeof DEFAULT_URLS & typeof llm.provider }),
    ...(movedAddress && { baseURL: DEFAULT_URLS[provider] }),
    ...(model && { model }),
  })
}

const initialCommand = remaining.length > 0 ? remaining.join(' ') : undefined

// ── --worktree: the session works on a new branch in a folder of its own ───
let startCwd = cwd
if (worktree) {
  const { createWorktree, WorktreeError } = await import('../agent/worktree')
  try {
    const made = await createWorktree(cwd, initialCommand ?? '')
    startCwd = made.cwd
    // Paths the TUI shows relative are relative to the worktree.
    process.chdir(startCwd)
    setCurrentWorktree(made.info)
  } catch (err) {
    process.stderr.write(`localcode: ${err instanceof WorktreeError ? err.message : String(err)} Start without --worktree to work in this folder.\n`)
    process.exit(1)
  }
}

// ── Fullscreen ─────────────────────────────────────────────────────────────
// In a terminal the UI owns the whole screen, like opencode: alternate screen,
// painted by shared/screen.ts. Piped output falls back to Ink's normal renderer.
const settings = prefs(ConfigManager.getInstance().get())
setAnimations(settings.animations)
// The colours (/theme) before the first frame; a theme file that is gone or broken falls back to dark.
applyThemeSetting(ConfigManager.getInstance().get().theme)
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
  // Work on a branch of its own is easy to lose track of: say where it is.
  const note = exitNote()
  if (note) process.stderr.write(note + '\n')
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
  React.createElement(App, { initialCommand, cwd: startCwd, resume, wheel: mouse?.events, setMouse: fullscreen?.setMouse, onStatusChange: (s: string, dir: string) => discordPresence.update(s as any, dir) }),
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
