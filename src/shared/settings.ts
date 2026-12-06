// Everything /settings shows, in one list: what each setting is called, what
// it does, how to read it from the config and how to change it. The panel
// (components/SettingsPanel) only draws this list.

import { AppConfig } from './types'
import type { ConfigManager } from '../config/ConfigManager'
import { DEFAULT_URLS, providerLabel } from '../llm/providerInfo'
import { parseHooks } from '../hooks-runtime/parse'
import { statusLineConfig, withStatusLine } from './statusLine'
import { THINKING_SETTINGS, chatThinking, isThinkingSetting } from '../llm/thinking'
import { applyThemeSetting, currentTheme, themeNames } from './themes'
import { VOICE_LANGUAGES, voiceAddressProblem, voiceOf } from '../voice/transcribe'
import { readMemory } from '../agent/globalMemory'
import { ANSWER_STYLES } from './prompts'

export type SettingKind = 'toggle' | 'choice' | 'number' | 'text' | 'action'

export interface SettingDef {
  id: string
  group: string
  label: string
  /** One line: what it does. */
  hint: string
  kind: SettingKind
  /** The value as shown. */
  show(cfg: AppConfig): string
  /** toggle: is it on. */
  on?(cfg: AppConfig): boolean
  /** choice: the options, in order. */
  choices?: string[]
  /** number: step for ← →, and the range. */
  step?: number
  min?: number
  max?: number
  /** Raw value for editing (text) or stepping (number). */
  raw?(cfg: AppConfig): string | number
  /** Store a new value. */
  set?(cm: ConfigManager, value: string | number | boolean): void
}

/** The defaults for settings that may be missing from an older config file. */
export const prefs = (cfg: AppConfig) => ({
  animations: cfg.ui?.animations !== false,
  mouse: cfg.ui?.mouse !== false,
  discord: cfg.discord?.enabled === true,
  updateCheck: cfg.updates?.check !== false,
  lspAutoInstall: cfg.lsp?.autoInstall !== false,
  hub: cfg.hub?.enabled !== false,
  bell: cfg.ui?.bell !== false,
  autoCompact: cfg.context?.autoCompact !== false,
  vimMode: cfg.ui?.vimMode === true,
})

const onOff = (v: boolean) => (v ? 'on' : 'off')

/** Threads that run at once (src/agent/threads.ts): 1 unless set, 1 to 8. */
const threadsParallel = (c: AppConfig) => {
  const n = Number(c.threads?.parallel)
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 8) : 1
}

const DEFAULT_URL = DEFAULT_URLS

/** The more servers as typed: addresses separated by commas or spaces, http(s) only, each once, at most 8. */
export function parseServers(text: string): string[] | undefined {
  const out: string[] = []
  for (const part of text.split(/[\s,;]+/)) {
    const u = part.trim().replace(/\/+$/, '')
    if (!u) continue
    let url: URL
    try { url = new URL(u) } catch { throw new Error(`${u.slice(0, 60)} is not an address. Write it like http://mac-mini.local:11434`) }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${u.slice(0, 60)} is not an http address.`)
    if (!out.some((x) => x.toLowerCase() === u.toLowerCase())) out.push(u)
  }
  if (out.length > 8) throw new Error('At most 8 more servers.')
  return out.length ? out : undefined
}

export const SETTINGS: SettingDef[] = [
  // ── Model ──────────────────────────────────────────────────────────────────
  {
    id: 'provider',
    group: 'Model and server',
    label: 'server',
    hint: 'Which app runs the model. OpenAI compatible: llama.cpp, vLLM, Jan, LocalAI',
    kind: 'choice',
    choices: ['lmstudio', 'ollama', 'openai-compatible'],
    show: (c) => providerLabel(c.llm.provider),
    raw: (c) => c.llm.provider,
    set: (cm, v) => {
      const provider = String(v) as AppConfig['llm']['provider']
      const cur = cm.get().llm
      // Switching servers also switches to that server's usual address,
      // unless the address was changed by hand.
      const wasDefault = !cur.baseURL || Object.values(DEFAULT_URL).includes(cur.baseURL)
      cm.setLLM({ provider, ...(wasDefault && DEFAULT_URL[provider] ? { baseURL: DEFAULT_URL[provider] } : {}) })
    },
  },
  {
    id: 'url',
    group: 'Model and server',
    label: 'address',
    hint: 'Where the server listens',
    kind: 'text',
    show: (c) => c.llm.baseURL || DEFAULT_URL[c.llm.provider] || '(default)',
    raw: (c) => c.llm.baseURL || DEFAULT_URL[c.llm.provider] || '',
    set: (cm, v) => cm.setLLM({ baseURL: String(v).trim() || undefined }),
  },
  {
    id: 'servers',
    group: 'Model and server',
    label: 'more servers',
    hint: 'More servers of the same kind, separated by commas (for example http://mac-mini.local:11434). Each request goes to one that has the model and the least to do; one that is off is left out',
    kind: 'text',
    show: (c) => (c.llm.servers ?? []).join(', ') || 'none',
    raw: (c) => (c.llm.servers ?? []).join(', '),
    set: (cm, v) => cm.setLLM({ servers: parseServers(String(v)) }),
  },
  {
    id: 'model',
    group: 'Model and server',
    label: 'model',
    hint: 'Enter picks one from the server',
    kind: 'action',
    show: (c) => c.llm.model,
  },
  {
    id: 'temperature',
    group: 'Model and server',
    label: 'temperature',
    hint: 'Lower is more precise, higher more creative',
    kind: 'number',
    step: 0.1,
    min: 0,
    max: 1.5,
    show: (c) => (c.llm.temperature ?? 0.1).toFixed(1),
    raw: (c) => c.llm.temperature ?? 0.1,
    set: (cm, v) => cm.setLLM({ temperature: Math.round(Number(v) * 10) / 10 }),
  },
  {
    id: 'maxTokens',
    group: 'Model and server',
    label: 'answer length',
    hint: 'Most tokens one answer may have',
    kind: 'number',
    step: 1024,
    min: 1024,
    max: 65536,
    show: (c) => `${c.llm.maxTokens ?? 8192} tokens`,
    raw: (c) => c.llm.maxTokens ?? 8192,
    set: (cm, v) => cm.setLLM({ maxTokens: Number(v) }),
  },
  {
    id: 'toolMode',
    group: 'Model and server',
    label: 'tool calls',
    hint: 'auto uses the server tool API when the model supports it',
    kind: 'choice',
    choices: ['auto', 'native', 'text'],
    show: (c) => c.llm.toolMode ?? 'auto',
    raw: (c) => c.llm.toolMode ?? 'auto',
    set: (cm, v) => cm.setLLM({ toolMode: String(v) as 'auto' | 'native' | 'text' }),
  },
  {
    id: 'style',
    group: 'Model and server',
    label: 'answer style',
    hint: 'How the agent answers: default, concise (short, to the point), explanatory (says why as it works) or learning (leaves small pieces for you to write)',
    kind: 'choice',
    choices: [...ANSWER_STYLES],
    show: (c) => (c as { style?: string }).style ?? 'default',
    raw: (c) => (c as { style?: string }).style ?? 'default',
    set: (cm, v) => cm.set({ style: String(v) === 'default' ? undefined : String(v) } as never),
  },
  {
    id: 'thinking',
    group: 'Model and server',
    label: 'thinking',
    hint: 'Default for new chats, for models that can think. auto leaves it to the server. ctrl+t or /think per chat',
    kind: 'choice',
    choices: THINKING_SETTINGS,
    show: (c) => chatThinking(undefined, c.llm.thinking),
    raw: (c) => chatThinking(undefined, c.llm.thinking),
    set: (cm, v) => cm.setLLM({ thinking: isThinkingSetting(v) ? v : 'auto' }),
  },

  // ── Agent ──────────────────────────────────────────────────────────────────
  {
    id: 'lspAutoInstall',
    group: 'Agent',
    label: 'install language servers',
    hint: 'Fetch a missing language server the first time it is needed',
    kind: 'toggle',
    on: (c) => prefs(c).lspAutoInstall,
    show: (c) => onOff(prefs(c).lspAutoInstall),
    set: (cm, v) => cm.set({ lsp: { ...cm.get().lsp, autoInstall: Boolean(v) } }),
  },
  {
    id: 'hub',
    group: 'Agent',
    label: 'Talk to other agents',
    hint: 'Other LocalCode sessions and agents on this computer can message your chats',
    kind: 'toggle',
    on: (c) => prefs(c).hub,
    show: (c) => onOff(prefs(c).hub),
    set: (cm, v) => cm.set({ hub: { ...cm.get().hub, enabled: Boolean(v) } }),
  },
  {
    id: 'autoCompact',
    group: 'Agent',
    label: 'compact automatically',
    hint: 'Summarize the conversation before the next prompt once the context is 85% full',
    kind: 'toggle',
    on: (c) => prefs(c).autoCompact,
    show: (c) => onOff(prefs(c).autoCompact),
    set: (cm, v) => cm.set({ context: { ...cm.get().context, autoCompact: Boolean(v) } }),
  },
  {
    id: 'threads.parallel',
    group: 'Agent',
    label: 'threads at once',
    hint: 'LocalCode threads that run together; more needs a server that serves them in parallel (Ollama: OLLAMA_NUM_PARALLEL)',
    kind: 'number',
    step: 1,
    min: 1,
    max: 8,
    show: (c) => String(threadsParallel(c)),
    raw: (c) => threadsParallel(c),
    set: (cm, v) => cm.set({ threads: { ...cm.get().threads, parallel: Math.round(Number(v)) } }),
  },
  // Dangerous commands (rm -rf, force push) always ask; there used to be a
  // setting to allow them that nothing read. A permission rule that writes the
  // command out is the way to let one run.
  {
    id: 'permissions',
    group: 'Agent',
    label: 'permission rules',
    hint: 'Allow, ask or deny by tool and command, like shell(npm test). Enter lists them',
    kind: 'action',
    show: (c) => {
      const p = c.permissions ?? {}
      const n = (p.allow?.length ?? 0) + (p.ask?.length ?? 0) + (p.deny?.length ?? 0)
      return n === 0 ? 'none' : `${n} rule${n === 1 ? '' : 's'}`
    },
  },
  {
    id: 'trusted',
    group: 'Agent',
    label: 'trusted folders',
    hint: 'File changes there need no approval. Enter lists them',
    kind: 'action',
    show: (c) => {
      const n = (c.trustedPaths ?? []).length
      return n === 0 ? 'none' : `${n} folder${n === 1 ? '' : 's'}`
    },
  },
  {
    id: 'rules',
    group: 'Agent',
    label: 'project rules',
    hint: 'LOCALCODE.md, sent with every task. Enter creates or shows it',
    kind: 'action',
    show: () => '/init',
  },
  {
    id: 'memory',
    group: 'Agent',
    label: 'memory',
    hint: 'Your notes for every project, in ~/.localcode/LOCALCODE.md. Add one with /remember --global. Enter shows them',
    kind: 'action',
    show: () => {
      const n = readMemory().notes.length
      return n === 0 ? 'none' : `${n} note${n === 1 ? '' : 's'}`
    },
  },

  // ── Interface ──────────────────────────────────────────────────────────────
  {
    id: 'animations',
    group: 'Interface',
    label: 'animations',
    hint: 'Fades, glows and smooth scrolling',
    kind: 'toggle',
    on: (c) => prefs(c).animations,
    show: (c) => onOff(prefs(c).animations),
    set: (cm, v) => cm.set({ ui: { ...cm.get().ui, animations: Boolean(v) } }),
  },
  {
    id: 'mouse',
    group: 'Interface',
    label: 'mouse',
    hint: 'Hover, clicks and drag to copy. Off: the terminal selects text',
    kind: 'toggle',
    on: (c) => prefs(c).mouse,
    show: (c) => onOff(prefs(c).mouse),
    set: (cm, v) => cm.set({ ui: { ...cm.get().ui, mouse: Boolean(v) } }),
  },
  {
    id: 'bell',
    group: 'Interface',
    label: 'bell',
    hint: 'Ring the terminal bell when a task is done or a question waits for you',
    kind: 'toggle',
    on: (c) => prefs(c).bell,
    show: (c) => onOff(prefs(c).bell),
    set: (cm, v) => cm.set({ ui: { ...cm.get().ui, bell: Boolean(v) } }),
  },
  {
    id: 'vimMode',
    group: 'Interface',
    label: 'vim mode',
    hint: 'Vim keys in the prompt: esc for normal mode, i to type again. /vim switches it too',
    kind: 'toggle',
    on: (c) => prefs(c).vimMode,
    show: (c) => onOff(prefs(c).vimMode),
    set: (cm, v) => cm.set({ ui: { ...cm.get().ui, vimMode: Boolean(v) } }),
  },
  {
    id: 'theme',
    group: 'Interface',
    label: 'theme',
    hint: 'Colours for a dark or light terminal, high contrast, or yours from ~/.localcode/themes. /theme lists them',
    kind: 'choice',
    // Your theme files count too, so the list is read when it is asked for.
    get choices() { return themeNames() },
    show: () => currentTheme(),
    raw: () => currentTheme(),
    set: (cm, v) => {
      const { name } = applyThemeSetting(String(v))
      cm.set({ theme: name })
    },
  },
  {
    id: 'statusLine',
    group: 'Interface',
    label: 'status line',
    hint: 'Model, branch, context and speed under the prompt, or the line your command prints',
    kind: 'toggle',
    on: (c) => statusLineConfig(c).enabled,
    show: (c) => onOff(statusLineConfig(c).enabled),
    set: (cm, v) => cm.set({ statusLine: withStatusLine(cm.get(), { enabled: Boolean(v) }) }),
  },
  {
    id: 'statusLineCommand',
    group: 'Interface',
    label: 'status line command',
    hint: 'Your command: it reads the session as JSON and its first line is shown. Empty: built in',
    kind: 'text',
    show: (c) => statusLineConfig(c).command ?? 'built in',
    raw: (c) => statusLineConfig(c).command ?? '',
    set: (cm, v) => cm.set({ statusLine: withStatusLine(cm.get(), { command: String(v) }) }),
  },
  {
    id: 'updateCheck',
    group: 'Interface',
    label: 'update check',
    hint: 'Look for a new version at start',
    kind: 'toggle',
    on: (c) => prefs(c).updateCheck,
    show: (c) => onOff(prefs(c).updateCheck),
    set: (cm, v) => cm.set({ updates: { ...cm.get().updates, check: Boolean(v) } }),
  },

  // ── Integrations ───────────────────────────────────────────────────────────
  {
    id: 'discord',
    group: 'Integrations',
    label: 'discord status',
    hint: 'Show "Running agent" and the folder in your Discord profile',
    kind: 'toggle',
    on: (c) => prefs(c).discord,
    show: (c) => onOff(prefs(c).discord),
    set: (cm, v) => cm.set({ discord: { ...cm.get().discord, enabled: Boolean(v) } }),
  },
  {
    id: 'hooks',
    group: 'Integrations',
    label: 'hooks',
    hint: 'Your commands that run on agent events, set in the config file. Enter lists them',
    kind: 'action',
    show: (c) => {
      const n = parseHooks((c as { hooks?: unknown }).hooks, 'user').hooks.length
      return n === 0 ? 'none' : `${n} hook${n === 1 ? '' : 's'}`
    },
  },
  {
    id: 'mcp',
    group: 'Integrations',
    label: 'MCP servers',
    hint: 'Programs that give the agent more tools, set in the config file or .mcp.json. Enter lists them',
    kind: 'action',
    show: (c) => {
      const servers = c.mcpServers && typeof c.mcpServers === 'object' ? Object.keys(c.mcpServers).length : 0
      return servers === 0 ? 'none of yours' : `${servers} of yours`
    },
  },
  {
    id: 'voice.url',
    group: 'Integrations',
    label: 'transcription server',
    hint: 'Your Whisper server for dictation, OpenAI compatible (whisper.cpp, speaches, LocalAI). Empty: off',
    kind: 'text',
    show: (c) => voiceOf(c).address ?? 'off',
    raw: (c) => voiceOf(c).address ?? '',
    set: (cm, v) => {
      const url = String(v).trim()
      const problem = voiceAddressProblem(url)
      if (problem) throw new Error(problem)
      cm.set({ voice: { ...cm.get().voice, url: url || undefined } })
    },
  },
  {
    id: 'voice.model',
    group: 'Integrations',
    label: 'transcription model',
    hint: 'The model name your server knows. Empty: whisper-1',
    kind: 'text',
    show: (c) => voiceOf(c).model,
    raw: (c) => (typeof c.voice?.model === 'string' ? c.voice.model : ''),
    set: (cm, v) => cm.set({ voice: { ...cm.get().voice, model: String(v).trim().slice(0, 200) || undefined } }),
  },
  {
    id: 'voice.language',
    group: 'Integrations',
    label: 'dictation language',
    hint: 'Auto lets the server tell which language it hears',
    kind: 'choice',
    choices: [...VOICE_LANGUAGES],
    show: (c) => voiceOf(c).language,
    raw: (c) => voiceOf(c).language,
    set: (cm, v) => cm.set({ voice: { ...cm.get().voice, language: String(v) } }),
  },
]

/** The value after `value` in a choice, wrapping around (dir -1: before). */
export function nextChoice(def: SettingDef, value: string, dir = 1): string {
  const list = def.choices ?? []
  const i = list.indexOf(value)
  return list[(i + dir + list.length) % list.length] ?? list[0]
}

/** A number setting moved one step, kept inside its range. */
export function stepNumber(def: SettingDef, value: number, dir: number): number {
  const next = value + dir * (def.step ?? 1)
  return Math.min(def.max ?? Infinity, Math.max(def.min ?? -Infinity, next))
}
