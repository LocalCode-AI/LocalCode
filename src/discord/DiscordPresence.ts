// Discord status ("Rich Presence"): what LocalCode is doing, on your Discord profile. Off until you
// turn it on. Discord may start after LocalCode or restart while it runs: while the status is on,
// LocalCode keeps trying to reach it every half minute, and shows the newest status once it can.

// The Discord application LocalCode shows as (https://discord.com/developers/applications).
export const DISCORD_CLIENT_ID = process.env.LOCALCODE_DISCORD_CLIENT_ID || '1503487564664012942'

/** How often LocalCode looks for Discord again while the status is on and Discord is not there. */
export const RETRY_MS = 30_000

export type PresenceStatus = 'idle' | 'thinking' | 'running' | 'error'

interface RPC {
  login(opts: { clientId: string }): Promise<unknown>
  setActivity(opts: Record<string, unknown>): Promise<unknown>
  clearActivity?(): Promise<unknown>
  destroy(): Promise<void>
  on(event: string, cb: () => void): void
}

type MakeClient = () => Promise<RPC>

const defaultClient: MakeClient = async () => {
  // Loaded only when the status is on, and a missing module is just no status.
  const { Client } = await import('discord-rpc' as any)
  return new Client({ transport: 'ipc' }) as RPC
}

export class DiscordPresence {
  private rpc: RPC | null = null
  private connecting: Promise<void> | null = null
  private startTime = Date.now()
  private connected = false
  private updateTimer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private enabled = false
  /** What to show; kept while Discord is away, shown once it is back. */
  private wanted: { status: PresenceStatus; cwd?: string } = { status: 'idle' }
  private shown = ''

  constructor(private makeClient: MakeClient = defaultClient, private retryMs = RETRY_MS) {}

  get isConnected(): boolean { return this.connected }

  /** Turns the status on (reaching Discord now and again until it is there) or off (clearing it). */
  async setEnabled(on: boolean): Promise<void> {
    this.enabled = on
    if (!on) return this.destroy()
    await this.connect()
  }

  async connect(): Promise<void> {
    this.enabled = true
    if (this.connected || this.connecting) return this.connecting ?? undefined
    this.connecting = (async () => {
      let rpc: RPC | null = null
      try {
        rpc = await this.makeClient()
        rpc.on('disconnected', () => this.lost(rpc))
        await rpc.login({ clientId: DISCORD_CLIENT_ID })
        if (!this.enabled) { await rpc.destroy().catch(() => undefined); return }
        this.rpc = rpc
        this.connected = true
        this.shown = ''
        this.apply()
      } catch {
        // Discord is not running (or not installed): try again later, quietly.
        if (rpc) await rpc.destroy().catch(() => undefined)
        this.rpc = null
        this.connected = false
        this.retry()
      } finally {
        this.connecting = null
      }
    })()
    return this.connecting
  }

  update(status: PresenceStatus, cwd?: string): void {
    this.wanted = { status, cwd }
    if (!this.connected || !this.rpc) return
    // A burst of changes (a turn's steps) is one update: Discord limits how often it may change.
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = setTimeout(() => { this.updateTimer = null; this.apply() }, 500)
  }

  async destroy(): Promise<void> {
    this.enabled = false
    if (this.updateTimer) { clearTimeout(this.updateTimer); this.updateTimer = null }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    const rpc = this.rpc
    this.rpc = null
    this.connected = false
    this.shown = ''
    if (rpc) {
      await rpc.clearActivity?.().catch(() => undefined)
      await rpc.destroy().catch(() => undefined)
    }
  }

  private apply(): void {
    const rpc = this.rpc
    if (!rpc || !this.connected) return
    const activity = presenceActivity(this.wanted.status, this.wanted.cwd, this.startTime)
    const key = `${activity.state}|${activity.details}`
    if (key === this.shown) return
    this.shown = key
    rpc.setActivity(activity).catch(() => undefined)
  }

  private lost(rpc: RPC | null): void {
    if (rpc !== this.rpc) return
    this.rpc = null
    this.connected = false
    this.retry()
  }

  private retry(): void {
    if (!this.enabled || this.retryTimer) return
    this.retryTimer = setTimeout(() => { this.retryTimer = null; if (this.enabled) void this.connect() }, this.retryMs)
    this.retryTimer.unref?.()
  }
}

/** What Discord shows: the state, the folder (its last two parts) and how long LocalCode runs. */
export function presenceActivity(status: PresenceStatus, cwd: string | undefined, startTimestamp: number): Record<string, unknown> & { state: string; details: string } {
  const dir = cwd ? cwd.split(/[/\\]/).filter(Boolean).slice(-2).join('/') : ''
  const state = { idle: 'Idle', thinking: 'Thinking…', running: 'Running agent', error: 'Error' }[status] ?? 'Idle'
  return {
    details: dir ? `In ${dir}` : 'LocalCode',
    state,
    startTimestamp,
    largeImageKey: 'localcode',
    largeImageText: 'LocalCode, the coding agent on your computer',
    instance: false,
  }
}

export const discordPresence = new DiscordPresence()
