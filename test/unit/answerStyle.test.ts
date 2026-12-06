import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-style-'))
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { SETTINGS } = await import('../../src/shared/settings')
const { styleSection, ANSWER_STYLES } = await import('../../src/shared/prompts')

describe('answer style', () => {
  it('adds a section for each style but the default, and nothing for anything else', () => {
    expect(styleSection('default')).toBe('')
    expect(styleSection(undefined)).toBe('')
    expect(styleSection('toString')).toBe('')
    for (const s of ANSWER_STYLES.filter((x) => x !== 'default')) expect(styleSection(s)).toMatch(/^\n\n## How to answer\n/)
    expect(styleSection('learning')).toContain('TODO(you)')
  })

  it('is a setting with four choices, the default stored as nothing', () => {
    const def = SETTINGS.find((d) => d.id === 'style')!
    const cm = ConfigManager.getInstance()
    expect(def.choices).toEqual(['default', 'concise', 'explanatory', 'learning'])
    def.set!(cm, 'concise')
    expect(def.raw!(cm.get())).toBe('concise')
    def.set!(cm, 'default')
    expect((cm.get() as any).style).toBeUndefined()
    expect(def.show(cm.get())).toBe('default')
  })
})
