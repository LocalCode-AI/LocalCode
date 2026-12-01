import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { globalInstructionsPath } from '../../src/agent/projectInstructions'
import { checkForUpdate } from '../../src/shared/updateChecker'

const saved = process.env.LOCALCODE_HOME
afterEach(() => { if (saved === undefined) delete process.env.LOCALCODE_HOME; else process.env.LOCALCODE_HOME = saved })

describe('LOCALCODE_HOME', () => {
  it('moves the global LOCALCODE.md', () => {
    const home = mkdtempSync(join(tmpdir(), 'lc-home-'))
    process.env.LOCALCODE_HOME = home
    expect(globalInstructionsPath()).toBe(join(home, '.localcode', 'LOCALCODE.md'))
  })

  it('moves the update cache, resolved at call time', async () => {
    const home = mkdtempSync(join(tmpdir(), 'lc-home-'))
    process.env.LOCALCODE_HOME = home
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch
    try { await checkForUpdate('0.0.1', { force: true }) } finally { globalThis.fetch = realFetch }
    expect(existsSync(join(home, '.localcode', 'update-cache.json'))).toBe(true)
  })
})
