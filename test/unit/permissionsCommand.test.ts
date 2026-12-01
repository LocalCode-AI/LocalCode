import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager fixes its directory at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-perm-cmd-'))
const { permissionsCommand } = await import('../../src/security/permissionsCommand')
const { ConfigManager } = await import('../../src/config/ConfigManager')

const cm = () => ConfigManager.getInstance()
const cwd = mkdtempSync(join(tmpdir(), 'lc-perm-cmd-wd-'))
const text = (r: ReturnType<typeof permissionsCommand>) => (r.kind === 'info' ? r.lines.join('\n') : r.text)

beforeEach(() => cm().set({ permissions: undefined, trustedPaths: [] }))

describe('/permissions', () => {
  it('adds, lists and removes the user\'s rules', () => {
    expect(permissionsCommand(' allow shell(npm test)', cwd)).toEqual({ kind: 'done', text: 'Allow rule added: shell(npm test)' })
    expect(permissionsCommand('deny shell(rm -rf:*)', cwd).kind).toBe('done')
    const list = permissionsCommand('', cwd)
    expect(list.kind).toBe('info')
    expect(text(list)).toMatch(/deny\s+shell\(rm -rf:\*\)/)
    expect(text(list)).toMatch(/allow\s+shell\(npm test\)/)
    // deny comes first, as it is checked first.
    expect(text(list).indexOf('shell(rm -rf:*)')).toBeLessThan(text(list).indexOf('shell(npm test)'))
    expect(permissionsCommand('remove shell(npm test)', cwd)).toEqual({ kind: 'done', text: 'Rule removed: shell(npm test)' })
    expect(permissionsCommand('remove deny shell(rm -rf:*)', cwd).kind).toBe('done')
    expect(cm().get().permissions).toEqual({ allow: [], ask: [], deny: [] })
    expect(text(permissionsCommand('list', cwd))).toContain('None yet.')
  })

  it('explains mistakes', () => {
    expect(permissionsCommand('allow', cwd)).toMatchObject({ kind: 'error', text: expect.stringContaining('Usage') })
    expect(permissionsCommand('allow git(main)', cwd)).toMatchObject({ kind: 'error', text: expect.stringContaining('takes no pattern') })
    expect(permissionsCommand('remove nothing-here', cwd)).toMatchObject({ kind: 'error' })
    expect(permissionsCommand('frobnicate', cwd)).toMatchObject({ kind: 'error', text: expect.stringContaining('Unknown') })
  })

  it('shows a project\'s rules and whether they count', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-perm-cmd-proj-'))
    mkdirSync(join(dir, '.localcode'))
    writeFileSync(join(dir, '.localcode', 'settings.json'), JSON.stringify({ permissions: { allow: ['shell(make)', 'shell('] } }))
    expect(text(permissionsCommand('', dir))).toContain('They do not count')
    expect(text(permissionsCommand('', dir))).toContain('(not understood, skipped)')
    cm().trustPath(dir)
    expect(text(permissionsCommand('', dir))).toContain('They count')
  })

  it('has no dashes in what it shows', () => {
    expect(text(permissionsCommand('', cwd))).not.toMatch(/[\u2013\u2014]/)
  })
})
