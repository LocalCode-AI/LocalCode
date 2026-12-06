// The Discord status for the desktop app. In the terminal the TUI tells Discord what it does; in
// the app the agent does: "Running agent" while a turn runs in any chat (with that chat's folder),
// "Idle" otherwise. It follows the setting: on and off at once, from Settings or the config file.

import { ConfigManager } from '../config/ConfigManager'
import { discordPresence, type DiscordPresence } from '../discord/DiscordPresence'

export class DiscordStatus {
  /** The chats with a running turn, each with its folder, newest last. */
  private running = new Map<string, string | undefined>()

  constructor(private presence: Pick<DiscordPresence, 'setEnabled' | 'update'> = discordPresence, private enabled = () => ConfigManager.getInstance().get().discord?.enabled === true) {}

  /** Reads the setting again and turns the status on or off to match. */
  sync(): void {
    const on = this.enabled()
    void this.presence.setEnabled(on).catch(() => undefined)
    if (on) this.show()
  }

  start(id: string, cwd?: string): void {
    this.running.delete(id)
    this.running.set(id, cwd || undefined)
    this.show()
  }

  end(id: string): void {
    if (!this.running.delete(id)) return
    this.show()
  }

  private show(): void {
    const last = [...this.running.values()].at(-1)
    this.presence.update(this.running.size ? 'running' : 'idle', last)
  }
}
