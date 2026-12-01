import * as os from 'os'
import { AppConfig } from './types'

// LLM prompts live in ./prompts.ts — this file is configuration and lookup data.

export const DEFAULT_CONFIG: AppConfig = {
  llm: {
    provider: 'ollama',
    model: 'deepseek-coder:latest',
    baseURL: 'http://localhost:11434',
    temperature: 0.1,
    maxTokens: 8192,
  },
  theme: 'dark',
  fontSize: 14,
  trustedPaths: [],
  disabledPlugins: [],
  shell: process.platform === 'win32'
    ? 'powershell.exe'
    : process.platform === 'darwin'
      ? (process.env.SHELL || 'zsh')
      : (process.env.SHELL || 'bash'),
  workspaceDir: os.homedir(),
  security: {
    allowDangerousCommands: false,
    requireConfirmation: [
      'rm -rf', 'sudo rm', 'shutdown', 'reboot',
      'git push --force', 'git reset --hard', 'DROP TABLE', 'DROP DATABASE',
    ],
  },
}

export const DANGEROUS_PATTERNS: RegExp[] = [
  // Unix / Linux
  /rm\s+-[rf]{1,3}\s+[/~]/i,
  /rm\s+--recursive.*--force/i,
  /sudo\s+rm/i,
  /:\(\)\s*\{.*\|.*\}/,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bhalt\b/i,
  /\bmkfs\b/i,
  /dd\s+if=.*of=\/dev/i,
  // Git
  /git\s+push\s+.*--force/i,
  /git\s+reset\s+--hard\s+HEAD~\d+/i,
  // SQL
  /DROP\s+(TABLE|DATABASE)/i,
  /TRUNCATE\s+TABLE/i,
  // Windows cmd.exe
  /rd\s+\/s\s+\/q/i,
  /rmdir\s+\/s/i,
  /del\s+.*\/[fFsS].*\/[qQ]/i,
  /format\s+[A-Za-z]:/i,
  // PowerShell
  /Remove-Item\s+.*-Recurse\s+.*-Force/i,
  /Remove-Item\s+.*-Force\s+.*-Recurse/i,
  /Clear-Disk\b/i,
]

export const MAX_AGENT_ITERATIONS = 30

export const BUILTIN_COMMANDS = [
  // Most used first: this order is what the / menu and ctrl+p show.
  { cmd: '/help',                 description: 'Show help' },
  { cmd: '/settings',             description: 'All settings in one place, changed right there' },
  { cmd: '/model',                description: 'Select model (popup)' },
  { cmd: '/connect',              description: 'Connect to server (popup)' },
  { cmd: '/init',                 description: 'Create LOCALCODE.md with project instructions' },
  { cmd: '/remember ',            description: 'Add a note to the project rules (or start the prompt with #)' },
  { cmd: '/continue',             description: 'Pick up the last session in this folder' },
  { cmd: '/new',                  description: 'Start a new conversation' },
  { cmd: '/undo',                 description: 'Revert the last file change' },
  { cmd: '/undo all',             description: 'Revert every file change of the last task' },
  { cmd: '/rewind',               description: 'Go back to one of your messages: chat, files or both' },
  { cmd: '/retry',                description: 'Send your last message again' },
  { cmd: '/copy',                 description: 'Copy the last answer to the clipboard' },
  { cmd: '/compact',              description: 'Summarize & compress conversation' },
  { cmd: '/attach',               description: 'Attach file or image (@-picker)' },
  { cmd: '/diff',                 description: 'Show what changed in the project (git diff)' },
  { cmd: '/review',               description: 'Let the agent review your uncommitted changes' },
  { cmd: '/worktree',             description: 'Work on a separate branch in its own folder, or show its status' },
  { cmd: '/worktree review',      description: 'Show what the branch changed against the one it came from' },
  { cmd: '/worktree merge',       description: 'Merge the branch into the one it came from (asks first)' },
  { cmd: '/worktree keep',        description: 'Keep the branch, remove its folder, work in your folder again' },
  { cmd: '/worktree discard',     description: 'Delete the branch and its folder (asks first)' },
  { cmd: '/export',               description: 'Save the conversation as a Markdown file' },
  { cmd: '/mode build',           description: 'Build mode: reads, writes and runs' },
  { cmd: '/mode plan',            description: 'Plan mode: reads only and makes a plan' },
  { cmd: '/mode debug',           description: 'Debug mode: shows tool arguments and raw errors' },
  { cmd: '/update',               description: 'Install the newest LocalCode' },
  { cmd: '/models',               description: 'List available models' },
  { cmd: '/session',              description: 'List saved sessions' },
  { cmd: '/session save ',        description: 'Save session as <name>' },
  { cmd: '/session load ',        description: 'Load session <name>' },
  { cmd: '/session delete ',      description: 'Delete session <name>' },
  { cmd: '/config',               description: 'Settings (same as /settings)' },
  { cmd: '/config model ',        description: 'Switch model' },
  { cmd: '/config provider ollama',   description: 'Use Ollama (localhost:11434)' },
  { cmd: '/config provider lmstudio', description: 'Use LM Studio (localhost:1234)' },
  { cmd: '/config provider openai-compatible', description: 'Use llama.cpp, vLLM, Jan, LocalAI (localhost:8080)' },
  { cmd: '/config url ',          description: 'Set base URL' },
  { cmd: '/skills',               description: 'List skills, turn them on or off' },
  { cmd: '/rules',                description: 'Show the project instructions the agent gets' },
  { cmd: '/tools',                description: 'List the tools the agent can use' },
  { cmd: '/keys',                 description: 'Keyboard shortcuts' },
  { cmd: '/doctor',               description: 'Check system status' },
  { cmd: '/version',              description: 'Version, install type and the newest release' },
  { cmd: '/lsp',                  description: 'Run diagnostics (tsc/eslint/cargo/go vet/ruff/rubocop/dotnet/…)' },
  { cmd: '/lsp servers',          description: 'Language servers: installed or missing' },
  { cmd: '/lsp install ',         description: 'Install a language server (typescript, pylsp, gopls, rust-analyzer)' },
  { cmd: '/lsp hover ',           description: 'Hover info at file:line:col  (e.g. /lsp hover src/auth.ts:42:15)' },
  { cmd: '/lsp def ',             description: 'Go-to-definition at file:line:col' },
  { cmd: '/hooks',                description: 'List your hooks: commands that run on agent events' },
  { cmd: '/mcp',                  description: 'MCP servers: status and tools' },
  { cmd: '/mcp on ',              description: 'Turn an MCP server on (this allows a project server)' },
  { cmd: '/mcp off ',             description: 'Turn an MCP server off' },
  { cmd: '/mcp restart ',         description: 'Start an MCP server again' },
  { cmd: '/trust',                description: 'Trust a folder: auto-approve all write ops inside it' },
  { cmd: '/trust remove ',        description: 'Remove trust from a folder' },
  { cmd: '/permissions',          description: 'Permission rules: allow, ask or deny by tool and command' },
  { cmd: '/permissions allow ',   description: 'Run it without asking, e.g. shell(npm test)' },
  { cmd: '/permissions ask ',     description: 'Always ask first, e.g. git' },
  { cmd: '/permissions deny ',    description: 'Never run it, e.g. shell(rm -rf:*)' },
  { cmd: '/permissions remove ',  description: 'Remove one of your rules' },
  { cmd: '/plugin',               description: 'Manage plugins (list/install/remove/reload)' },
  { cmd: '/plugin install ',      description: 'Install plugin from path' },
  { cmd: '/plugin remove ',       description: 'Remove plugin by name' },
  { cmd: '/plugin reload',        description: 'Reload all plugins' },
  { cmd: '/plugin enable ',       description: 'Enable a disabled plugin' },
  { cmd: '/plugin disable ',      description: 'Disable a plugin without removing it' },
  { cmd: '/model reset',          description: 'Use the default model again in this mode' },
  { cmd: '/debug',                description: 'Toggle debug mode: full tool args and trust decisions' },
  { cmd: '/clear',                description: 'Clear screen' },
  { cmd: '/exit',                 description: 'Quit' },
]

export const COMMAND_SUGGESTIONS = [
  'fix auth bug',
  'fix typescript errors',
  'analyze architecture',
  'explain this codebase',
  'create REST API for users',
  'add unit tests',
  'optimize database queries',
  'refactor api layer',
  'scan for security issues',
  'create nextjs dashboard',
  'run tests',
  'explain docker-compose.yml',
]
