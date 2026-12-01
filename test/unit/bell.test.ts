import { describe, it, expect } from 'vitest'
import { TurnBell, BELL } from '../../src/shared/bell'
import { SETTINGS, prefs } from '../../src/shared/settings'
import type { AppConfig } from '../../src/shared/types'

function setup(opts: { enabled?: boolean } = {}) {
  let now = 0
  let rings = 0
  let enabled = opts.enabled ?? true
  const bell = new TurnBell({ ring: () => rings++, enabled: () => enabled, now: () => now })
  return {
    bell,
    rings: () => rings,
    at: (ms: number) => { now = ms },
    setEnabled: (v: boolean) => { enabled = v },
  }
}

describe('terminal bell', () => {
  it('is the BEL control character', () => {
    expect(BELL).toBe('\x07')
  })

  it('rings when a task that took a while finishes', () => {
    const t = setup()
    t.bell.update(true, false)
    t.at(8_000)
    t.bell.update(false, false)
    expect(t.rings()).toBe(1)
  })

  it('stays quiet for a quick answer you are watching anyway', () => {
    const t = setup()
    t.bell.update(true, false)
    t.at(1_000)
    t.bell.update(false, false)
    expect(t.rings()).toBe(0)
  })

  it('rings when a permission question starts waiting, however soon', () => {
    const t = setup()
    t.bell.update(true, false)
    t.at(500)
    t.bell.update(true, true)
    expect(t.rings()).toBe(1)
    // The same question on every render is not a new one.
    t.at(600)
    t.bell.update(true, true)
    expect(t.rings()).toBe(1)
  })

  it('rings once for events close together', () => {
    const t = setup()
    t.bell.update(true, false)
    t.at(10_000)
    t.bell.update(true, true)
    t.at(10_300)
    t.bell.update(true, false)
    t.at(10_600)
    t.bell.update(false, false)
    expect(t.rings()).toBe(1)
    // A new question later rings again.
    t.bell.update(true, false)
    t.at(20_000)
    t.bell.update(true, true)
    expect(t.rings()).toBe(2)
  })

  it('a run you stopped yourself ends quietly', () => {
    const t = setup()
    t.bell.update(true, false)
    t.at(30_000)
    t.bell.cancel()
    t.bell.update(false, false)
    expect(t.rings()).toBe(0)
    // The next run is not affected.
    t.bell.update(true, false)
    t.at(60_000)
    t.bell.update(false, false)
    expect(t.rings()).toBe(1)
  })

  it('never rings when turned off', () => {
    const t = setup({ enabled: false })
    t.bell.update(true, false)
    t.at(1_000)
    t.bell.update(true, true)
    t.at(60_000)
    t.bell.update(false, false)
    expect(t.rings()).toBe(0)
  })

  it('a broken terminal stream does not break the app', () => {
    const bell = new TurnBell({ ring: () => { throw new Error('EPIPE') }, enabled: () => true, now: () => 0 })
    expect(() => bell.update(false, true)).not.toThrow()
  })
})

describe('the bell setting', () => {
  const def = SETTINGS.find((s) => s.id === 'bell')!
  const conf = (ui?: AppConfig['ui']) => ({ llm: { provider: 'lmstudio', model: 'm' }, ui }) as AppConfig

  it('is a toggle under Interface, on by default', () => {
    expect(def.kind).toBe('toggle')
    expect(def.group).toBe('Interface')
    expect(prefs(conf()).bell).toBe(true)
    expect(def.on!(conf())).toBe(true)
    expect(def.on!(conf({ bell: false }))).toBe(false)
    expect(def.hint).not.toMatch(/[\u2013\u2014]/)
  })

  it('stores its value next to the other interface settings', () => {
    let stored: Partial<AppConfig> = {}
    const cm = { get: () => conf({ animations: false }), set: (u: Partial<AppConfig>) => (stored = u) } as never
    def.set!(cm, false)
    expect(stored).toEqual({ ui: { animations: false, bell: false } })
  })
})
