import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { acceptsEdit, AcceptEdits } from '../../src/acp/acceptEdits'

const cwd = mkdtempSync(join(tmpdir(), 'lc-accept-'))
const ask = (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ kind: 'permission', id: 'p', tool, args, dangerous: false, ...extra }) as any

describe('accept edits', () => {
  it('lets a file change inside the folder through', () => {
    expect(acceptsEdit(ask('write_file', { path: 'src/a.ts', content: 'x' }), cwd)).toBe(true)
    expect(acceptsEdit(ask('edit_file', { path: join(cwd, 'b.ts') }), cwd)).toBe(true)
  })

  it('asks for anything else', () => {
    expect(acceptsEdit(ask('write_file', { path: '../outside.ts' }), cwd)).toBe(false)
    expect(acceptsEdit(ask('write_file', { path: join(tmpdir(), 'x.ts') }), cwd)).toBe(false)
    expect(acceptsEdit(ask('write_file', { path: 'a.ts' }, { dangerous: true }), cwd)).toBe(false)
    expect(acceptsEdit(ask('write_file', { path: 'a.ts' }, { from: 'claude' }), cwd)).toBe(false)
    expect(acceptsEdit(ask('run_command', { command: 'npm test' }), cwd)).toBe(false)
    expect(acceptsEdit(ask('write_file', {}), cwd)).toBe(false)
    expect(acceptsEdit(ask('write_file', { path: 'a.ts' }), '')).toBe(false)
  })

  it('is per chat', () => {
    const a = new AcceptEdits()
    expect(a.set('c1', true)).toBe(true)
    expect(a.has('c1')).toBe(true)
    expect(a.has('c2')).toBe(false)
    a.set('c1', false)
    expect(a.has('c1')).toBe(false)
  })
})
