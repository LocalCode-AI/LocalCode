import { describe, it, expect, vi } from 'vitest'
import { writeFileSync } from 'fs'
import { join } from 'path'

// ConfigManager resolves its paths at import time, so the home must exist first.
vi.hoisted(() => {
  const fs = require('fs'), os = require('os'), path = require('path')
  process.env.LOCALCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-prompt-history-'))
})

import { ConfigManager } from '../../src/config/ConfigManager'
import { searchHistory } from '../../src/shared/historySearch'

const cm = ConfigManager.getInstance()
const file = join(process.env.LOCALCODE_HOME!, '.localcode', 'history.json')

describe('prompt history (↑ and ctrl+r)', () => {
  it('keeps prompts newest first, once each, for the search', () => {
    writeFileSync(file, '[]')
    cm.addHistory('fix the login bug')
    cm.addHistory('run the tests')
    cm.addHistory('fix the login bug')
    expect(cm.getHistory()).toEqual(['fix the login bug', 'run the tests'])
    expect(searchHistory(cm.getHistory(), 'tests').map((m) => m.text)).toEqual(['run the tests'])
  })

  it('keeps at most 500 and skips a huge paste', () => {
    writeFileSync(file, '[]')
    for (let i = 0; i < 510; i++) cm.addHistory(`prompt ${i}`)
    expect(cm.getHistory()).toHaveLength(500)
    cm.addHistory('x'.repeat(20_001))
    expect(cm.getHistory()[0]).toBe('prompt 509')
  })

  it('a broken file is an empty history, not a crash', () => {
    writeFileSync(file, '{"not": "a list"}')
    expect(cm.getHistory()).toEqual([])
    writeFileSync(file, '["ok", 3, null, "fine"]')
    expect(cm.getHistory()).toEqual(['ok', 'fine'])
    writeFileSync(file, 'not json')
    expect(cm.getHistory()).toEqual([])
  })
})
