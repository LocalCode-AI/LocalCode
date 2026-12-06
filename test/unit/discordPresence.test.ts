import { describe, it, expect, vi, afterEach } from 'vitest'
import { DiscordPresence, presenceActivity } from '../../src/discord/DiscordPresence'
import { DiscordStatus } from '../../src/acp/discord'

function fakeDiscord(up: { value: boolean }) {
  const shown: Array<Record<string, unknown>> = []
  let made = 0
  const make = async () => {
    made++
    const handlers: Record<string, () => void> = {}
    return {
      on: (e: string, cb: () => void) => { handlers[e] = cb },
      login: async () => { if (!up.value) throw new Error('Could not connect') },
      setActivity: async (a: Record<string, unknown>) => { shown.push(a) },
      clearActivity: async () => undefined,
      destroy: async () => undefined,
      drop: () => handlers.disconnected?.(),
    }
  }
  return { make, shown, made: () => made }
}

afterEach(() => { vi.useRealTimers() })

describe('Discord status', () => {
  it('keeps looking for Discord while on, and shows the newest status once it is there', async () => {
    vi.useFakeTimers()
    const up = { value: false }
    const d = fakeDiscord(up)
    const p = new DiscordPresence(d.make as any, 1000)
    await p.setEnabled(true)
    expect(p.isConnected).toBe(false)
    p.update('running', 'C:\\code\\shop\\api')
    up.value = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(p.isConnected).toBe(true)
    expect(d.shown.at(-1)).toMatchObject({ state: 'Running agent', details: 'In shop/api' })
    await p.setEnabled(false)
    const made = d.made()
    await vi.advanceTimersByTimeAsync(5000)
    expect(d.made()).toBe(made)
  })

  it('says what runs without dashes and without the full path', () => {
    const a = presenceActivity('idle', '/home/me/work/app', 1)
    expect(a).toMatchObject({ state: 'Idle', details: 'In work/app' })
    expect(JSON.stringify(a)).not.toMatch(/[\u2013\u2014]/)
    expect(presenceActivity('thinking', undefined, 1).details).toBe('LocalCode')
  })

  it('in the app: running while any chat runs, with the newest chat\u2019s folder, and follows the setting', () => {
    const calls: unknown[] = []
    let on = false
    const s = new DiscordStatus({ setEnabled: async (v: boolean) => { calls.push(['enabled', v]) }, update: (st: string, cwd?: string) => { calls.push([st, cwd]) } } as any, () => on)
    s.sync()
    expect(calls).toEqual([['enabled', false]])
    on = true
    s.sync()
    s.start('a', '/x/one')
    s.start('b', '/x/two')
    s.end('b')
    s.end('a')
    s.end('a')
    expect(calls.slice(1)).toEqual([['enabled', true], ['idle', undefined], ['running', '/x/one'], ['running', '/x/two'], ['running', '/x/one'], ['idle', undefined]])
  })
})
