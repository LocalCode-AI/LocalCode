import * as fs from 'fs'
import * as path from 'path'
import { createHash } from 'crypto'
import { AppConfig, LLMConfig, AgentMessage } from '../shared/types'
import { DEFAULT_CONFIG } from '../shared/constants'
import { localcodeHome } from '../shared/home'

const CONFIG_DIR    = localcodeHome()
const CONFIG_FILE   = path.join(CONFIG_DIR, 'config.json')
const HISTORY_FILE  = path.join(CONFIG_DIR, 'history.json')
/** A prompt longer than this (a pasted log) is not kept in the history. */
const HISTORY_MAX_CHARS = 20_000
const SESSIONS_DIR  = path.join(CONFIG_DIR, 'sessions')
/** Automatic per-project saves; hidden from /session list. */
const AUTOSAVE_PREFIX = 'autosave-'

/** How often get() looks at the file for changes from another process. */
const RELOAD_EVERY_MS = 500

/** Identifies one version of the file; a rename gives a new inode too. */
function fileStamp(): string {
  try {
    const st = fs.statSync(CONFIG_FILE)
    return `${st.mtimeMs}:${st.size}:${st.ino}`
  } catch { return '' }
}

/**
 * The TUI, the desktop agent and hub sessions share config.json, each with a
 * copy in memory. Every change re-reads the file first when another process
 * wrote it, so it only changes its own field and keeps theirs.
 */
export class ConfigManager {
  private static instance: ConfigManager
  private config: AppConfig
  /** The file as last read or written; '' when there was none. */
  private stamp = ''
  private lastCheck = 0

  private constructor() {
    this.config = this.load() ?? { ...DEFAULT_CONFIG }
  }

  static getInstance(): ConfigManager {
    if (!ConfigManager.instance) {
      ConfigManager.instance = new ConfigManager()
    }
    return ConfigManager.instance
  }

  /** The file's config, or null when it is missing or broken (then nothing is replaced). */
  private load(): AppConfig | null {
    try {
      if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true })
      }
      const stamp = fileStamp()
      if (fs.existsSync(CONFIG_FILE)) {
        const raw = fs.readFileSync(CONFIG_FILE, 'utf-8')
        const parsed = { ...DEFAULT_CONFIG, ...JSON.parse(raw) }
        this.stamp = stamp
        return parsed
      }
    } catch {}
    return null
  }

  /** Re-reads the file when another process changed it since the last read or write. */
  private sync(): void {
    if (fileStamp() === this.stamp) return
    const fresh = this.load()
    if (fresh) this.config = fresh
  }

  /** The config as of at most RELOAD_EVERY_MS ago. */
  private current(): AppConfig {
    const now = Date.now()
    if (now - this.lastCheck >= RELOAD_EVERY_MS) {
      this.lastCheck = now
      this.sync()
    }
    return this.config
  }

  get(): AppConfig {
    return this.current()
  }

  set(updates: Partial<AppConfig>): void {
    this.sync()
    this.config = { ...this.config, ...updates }
    this.save()
  }

  setLLM(updates: Partial<LLMConfig>): void {
    this.sync()
    this.config.llm = { ...this.config.llm, ...updates }
    this.save()
  }

  /** Written to a temp file and renamed over, so a reader never sees half a file. */
  private save(): void {
    try {
      if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true })
      }
      const text = JSON.stringify(this.config, null, 2)
      const tmp = `${CONFIG_FILE}.${process.pid}.tmp`
      try {
        fs.writeFileSync(tmp, text, 'utf-8')
        fs.renameSync(tmp, CONFIG_FILE)
      } catch {
        // Windows refuses the rename while another process has the file open.
        try { fs.unlinkSync(tmp) } catch {}
        fs.writeFileSync(CONFIG_FILE, text, 'utf-8')
      }
      this.stamp = fileStamp()
    } catch {}
  }

  getHistory(): string[] {
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const list = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf-8'))
        // ↑ and ctrl+r read it: anything but a list of prompts is ignored.
        return Array.isArray(list) ? list.filter((h): h is string => typeof h === 'string') : []
      }
    } catch {}
    return []
  }

  /** Your prompts, newest first, in every folder (↑ and ctrl+r). At most 500, a huge paste is not kept. */
  addHistory(command: string): void {
    if (command.length > HISTORY_MAX_CHARS) return
    try {
      const history = this.getHistory()
      const updated = [command, ...history.filter(h => h !== command)].slice(0, 500)
      fs.writeFileSync(HISTORY_FILE, JSON.stringify(updated), 'utf-8')
    } catch {}
  }

  getConfigPath(): string {
    return CONFIG_FILE
  }

  // ── Session management ───────────────────────────────────────────────────────

  private ensureSessions(): void {
    if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true })
  }

  /**
   * The file for a session name. Names are reduced to letters, digits, "-",
   * "_" and "." — the name used to go into the path as typed, so
   * "/session save ../../x" wrote outside the sessions folder.
   */
  private sessionFile(name: string): string | null {
    const safe = name.trim().replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(0, 80)
    return safe ? path.join(SESSIONS_DIR, `${safe}.json`) : null
  }

  /** The automatic save of the session in `cwd` (used by --continue). */
  autosaveName(cwd: string): string {
    const hash = createHash('sha1').update(path.resolve(cwd).toLowerCase()).digest('hex').slice(0, 8)
    return `${AUTOSAVE_PREFIX}${path.basename(cwd) || 'root'}-${hash}`
  }

  /** Saved sessions, without the automatic per-project saves. */
  listSessions(): string[] {
    try {
      this.ensureSessions()
      return fs.readdirSync(SESSIONS_DIR)
        .filter(f => f.endsWith('.json') && !f.startsWith(AUTOSAVE_PREFIX))
        .map(f => f.slice(0, -5))
        .sort()
    } catch { return [] }
  }

  saveSession(name: string, messages: AgentMessage[]): void {
    try {
      this.ensureSessions()
      const file = this.sessionFile(name)
      if (!file) return
      fs.writeFileSync(file, JSON.stringify(messages, null, 2), 'utf-8')
    } catch {}
  }

  loadSession(name: string): AgentMessage[] | null {
    try {
      const file = this.sessionFile(name)
      if (!file || !fs.existsSync(file)) return null
      return JSON.parse(fs.readFileSync(file, 'utf-8')) as AgentMessage[]
    } catch { return null }
  }

  // ── Trusted paths ────────────────────────────────────────────────────────────

  /** Returns true when targetPath is inside (or equal to) a trusted path. */
  isTrusted(targetPath: string): boolean {
    const norm = path.resolve(targetPath).replace(/\\/g, '/')
    return (this.current().trustedPaths ?? []).some(t => {
      const tp = path.resolve(t).replace(/\\/g, '/')
      return norm === tp || norm.startsWith(tp + '/')
    })
  }

  trustPath(p: string): void {
    this.sync()
    const norm = path.resolve(p)
    const list = this.config.trustedPaths ?? []
    if (!list.includes(norm)) {
      this.config.trustedPaths = [...list, norm]
      this.save()
    }
  }

  untrustPath(p: string): void {
    this.sync()
    const norm = path.resolve(p)
    this.config.trustedPaths = (this.config.trustedPaths ?? []).filter(t => path.resolve(t) !== norm)
    this.save()
  }

  listTrusted(): string[] {
    return this.current().trustedPaths ?? []
  }

  // ── Plugin enable/disable ────────────────────────────────────────────────────

  isPluginDisabled(name: string): boolean {
    return (this.current().disabledPlugins ?? []).includes(name)
  }

  listDisabledPlugins(): string[] {
    return this.current().disabledPlugins ?? []
  }

  disablePlugin(name: string): void {
    this.sync()
    const list = this.config.disabledPlugins ?? []
    if (!list.includes(name)) {
      this.config.disabledPlugins = [...list, name]
      this.save()
    }
  }

  enablePlugin(name: string): void {
    this.sync()
    this.config.disabledPlugins = (this.config.disabledPlugins ?? []).filter(n => n !== name)
    this.save()
  }

  // ── Skill enable/disable ─────────────────────────────────────────────────────

  disabledSkills(): string[] {
    return this.current().skills?.disabled ?? []
  }

  isSkillEnabled(name: string): boolean {
    return !this.disabledSkills().includes(name)
  }

  setSkillEnabled(name: string, on: boolean): void {
    this.sync()
    const rest = this.disabledSkills().filter(n => n !== name)
    this.config.skills = { ...this.config.skills, disabled: on ? rest : [...rest, name] }
    this.save()
  }

  deleteSession(name: string): void {
    try {
      const file = this.sessionFile(name)
      if (file && fs.existsSync(file)) fs.unlinkSync(file)
    } catch {}
  }
}
