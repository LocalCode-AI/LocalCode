import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { wrapText, getItemWindow, fuzzyScore, formatTokens, stripControl } from '../../src/shared/utils'
import { highlight } from '../../src/shared/highlight'
import { CARD_GUARD_MS, cardKey, keyRepeat } from '../../src/shared/keymap'
import { checkpoints } from '../../src/agent/checkpoints'

describe('utils', () => {
  it('wrapText breaks at spaces and hard-wraps long words', () => {
    expect(wrapText('aaa bbb ccc', 7)).toEqual(['aaa bbb', 'ccc'])
    expect(wrapText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij'])
  })

  it('getItemWindow skips items far below and above the viewport', () => {
    const heights = Array(100).fill(5) // 500 rows
    const w = getItemWindow(heights, 20, 200)
    expect(w.linesBelow).toBeGreaterThan(0)
    expect(w.linesAbove).toBeGreaterThan(0)
    expect(w.end - w.start).toBeLessThan(100)
  })

  it('fuzzyScore prefers word starts and rejects non-subsequences', () => {
    expect(fuzzyScore('sl', '/session load')).not.toBeNull()
    expect(fuzzyScore('xz', '/session load')).toBeNull()
    expect(fuzzyScore('sl', '/session load')!).toBeGreaterThan(fuzzyScore('sl', '/tools list')!)
  })

  it('formatTokens', () => {
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(12345)).toBe('12.3k')
  })
})

describe('stripControl', () => {
  it('keeps line breaks and tabs, drops escape sequences and other control characters', () => {
    expect(stripControl('a\x1b[2J\x1b]52;c;eA==\x07b\r\nc\td\u009be\u0000')).toBe('a[2J]52;c;eA==b\nc\tde')
  })
})

describe('permission card keys', () => {
  it('go to the prompt just after the card opens, answer after that, and a held key answers nothing', () => {
    expect(cardKey(1000, 1000, false)).toBe('prompt')
    expect(cardKey(1000 + CARD_GUARD_MS - 1, 1000, false)).toBe('prompt')
    expect(cardKey(1000 + CARD_GUARD_MS, 1000, false)).toBe('answer')
    expect(cardKey(1000 + CARD_GUARD_MS, 1000, true)).toBe('ignore')
    // A terminal repeats a held key every 30 to 50 ms; people do not type the same key that fast.
    expect(keyRepeat({ ch: 'y', at: 1000 }, 'y', 1035)).toBe(true)
    expect(keyRepeat({ ch: 'y', at: 1000 }, 'y', 1200)).toBe(false)
    expect(keyRepeat({ ch: 'n', at: 1000 }, 'y', 1035)).toBe(false)
    expect(keyRepeat({ ch: '', at: 1000 }, '', 1001)).toBe(false)
  })

  it('wait as long as LOCALCODE_CARD_GUARD_MS says, when it is set to a number', async () => {
    const guard = async (v?: string) => {
      vi.resetModules()
      if (v === undefined) vi.stubEnv('LOCALCODE_CARD_GUARD_MS', undefined as unknown as string)
      else vi.stubEnv('LOCALCODE_CARD_GUARD_MS', v)
      try { return (await import('../../src/shared/keymap')).CARD_GUARD_MS } finally { vi.unstubAllEnvs() }
    }
    expect(await guard()).toBe(400)
    expect(await guard('3000')).toBe(3000)
    expect(await guard('')).toBe(400)
    expect(await guard('soon')).toBe(400)
  })
})

describe('highlight', () => {
  it('tags keywords, strings, comments and numbers', () => {
    const [line] = highlight(['const x = "a" // note'], 'ts')
    const kinds = Object.fromEntries(line.filter((t) => t.kind !== 'plain' && t.kind !== 'punct').map((t) => [t.text.trim(), t.kind]))
    expect(kinds).toMatchObject({ const: 'keyword', '"a"': 'string', '// note': 'comment' })
  })

  it('carries block comments across lines', () => {
    const lines = highlight(['/* a', 'b */ x'], 'js')
    expect(lines[1][0]).toEqual({ text: 'b */', kind: 'comment' })
  })
})

describe('checkpoints', () => {
  it('undoes a change and removes a file the task created', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-undo-'))
    const old = join(dir, 'old.txt')
    const created = join(dir, 'new.txt')
    writeFileSync(old, 'before')

    checkpoints.beginTask()
    await checkpoints.record(old)
    writeFileSync(old, 'after')
    await checkpoints.record(created)
    writeFileSync(created, 'fresh')

    const undone = await checkpoints.undoTask()
    expect(undone.map((u) => u.action).sort()).toEqual(['removed', 'restored'])
    expect(readFileSync(old, 'utf8')).toBe('before')
    expect(existsSync(created)).toBe(false)
  })
})

import { versionOf, semverGt } from '../../src/shared/updateChecker'

describe('update check versions', () => {
  it('reads release-please tags', () => {
    expect(versionOf('localcode-agent-v0.8.1')).toBe('0.8.1')
    expect(versionOf('v1.2.3')).toBe('1.2.3')
    expect(versionOf('nonsense')).toBeNull()
  })
  it('compares versions, not tag text', () => {
    expect(semverGt('localcode-agent-v0.8.1', '0.8.0')).toBe(true)
    expect(semverGt('localcode-agent-v0.8.0', '0.8.0')).toBe(false)
    expect(semverGt('0.10.0', '0.9.9')).toBe(true)
  })
})
