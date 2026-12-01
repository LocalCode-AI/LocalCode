import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync, writeFileSync, readdirSync } from 'fs'
import { join, dirname, resolve } from 'path'

// ConfigManager resolves its config path at import time, so the home must exist first.
vi.hoisted(() => {
  const fs = require('fs'), os = require('os'), path = require('path')
  process.env.LOCALCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-config-shared-'))
})

import { ConfigManager } from '../../src/config/ConfigManager'

// Two processes on one config.json: two instances that each keep their own copy.
const fresh = (): ConfigManager => new (ConfigManager as any)()

afterEach(() => vi.useRealTimers())

describe('config shared between processes', () => {
  it('a change from one instance survives a change from the other', () => {
    const a = fresh()
    const b = fresh()
    a.setSkillEnabled('x', false)
    b.trustPath('/some/folder/y')
    const file = a.getConfigPath()
    const onDisk = JSON.parse(readFileSync(file, 'utf-8'))
    expect(onDisk.skills.disabled).toEqual(['x'])
    expect(onDisk.trustedPaths).toContain(resolve('/some/folder/y'))

    // And the other way round, through set() and setLLM().
    a.set({ debugMode: true })
    b.setLLM({ model: 'other-model' })
    const after = JSON.parse(readFileSync(file, 'utf-8'))
    expect(after.debugMode).toBe(true)
    expect(after.llm.model).toBe('other-model')
    expect(after.skills.disabled).toEqual(['x'])
    // No temp files are left next to it.
    expect(readdirSync(dirname(file)).filter(f => f.includes('.tmp'))).toEqual([])
  })

  it('get() picks up a change on disk, at most once per 500 ms', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const a = fresh()
    const b = fresh()
    expect(a.isSkillEnabled('late')).toBe(true)
    b.setSkillEnabled('late', false)
    // Within 500 ms of its last look, a keeps what it has.
    vi.setSystemTime(Date.now() + 100)
    expect(a.isSkillEnabled('late')).toBe(true)
    vi.setSystemTime(Date.now() + 600)
    expect(a.isSkillEnabled('late')).toBe(false)
    b.setSkillEnabled('late', true)
  })

  it('a broken file on disk does not wipe what the instance knows', () => {
    const a = fresh()
    a.set({ debugMode: true })
    const file = a.getConfigPath()
    writeFileSync(file, '{ not json')
    a.setSkillEnabled('z', false)
    const onDisk = JSON.parse(readFileSync(file, 'utf-8'))
    expect(onDisk.debugMode).toBe(true)
    expect(onDisk.skills.disabled).toContain('z')
    a.setSkillEnabled('z', true)
  })
})
