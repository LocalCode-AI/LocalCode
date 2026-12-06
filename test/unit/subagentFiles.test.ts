import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-subfiles-'))
const { saveSubagent, deleteSubagent, subagentView } = await import('../../src/acp/subagentFiles')
const { discoverSubagents, BUILTIN_SUBAGENTS } = await import('../../src/agent/subagents')

describe('subagents made in the app', () => {
  it('writes a file the agent reads back as the same subagent', () => {
    const v = saveSubagent({ name: 'Reviewer', description: 'Reviews a change\nfor bugs', tools: ['read_file', 'git_diff'], model: 'qwen3-coder', prompt: 'Read the diff, report bugs.' })
    expect(v).toMatchObject({ name: 'reviewer', description: 'Reviews a change for bugs', tools: ['git_diff', 'read_file'], model: 'qwen3-coder', source: 'user' })
    expect(readFileSync(v.file!, 'utf8')).toContain('tools: read_file, git_diff')
    const found = discoverSubagents(null).agents.find((a) => a.name === 'reviewer')!
    expect(subagentView(found)).toMatchObject({ name: 'reviewer', tools: ['git_diff', 'read_file'], prompt: 'Read the diff, report bugs.' })
  })

  it('looks only, or has every tool, and never replaces one unasked', () => {
    expect(saveSubagent({ name: 'scout', description: 'Finds things', tools: 'look', prompt: 'Find it.' }).tools).toBe('look')
    expect(() => saveSubagent({ name: 'scout', description: 'x', tools: 'all', prompt: 'y' })).toThrow()
    expect(saveSubagent({ name: 'scout', description: 'Builds things', tools: 'all', prompt: 'Build.', overwrite: true }).tools).toBe('all')
  })

  it('refuses what the agent would skip, and the built-in names', () => {
    expect(() => saveSubagent({ name: 'bad name!', description: 'x', tools: 'look', prompt: 'y' })).toThrow(/cannot be saved/)
    expect(() => saveSubagent({ name: BUILTIN_SUBAGENTS[0].name, description: 'x', tools: 'look', prompt: 'y' })).toThrow(/built-in/)
    expect(() => saveSubagent({ name: 'empty', description: 'x', tools: 'look', prompt: '  ' })).toThrow(/Write what/)
    expect(() => saveSubagent({ name: 'odd', description: 'x', tools: 42, prompt: 'y' })).toThrow(/tools is/)
  })

  it('deletes only your own, by a plain name', () => {
    const v = saveSubagent({ name: 'gone', description: 'Goes', tools: 'look', prompt: 'Go.' })
    deleteSubagent({ name: 'gone' })
    expect(existsSync(v.file!)).toBe(false)
    expect(() => deleteSubagent({ name: '../config' })).toThrow(/No such/)
    expect(() => deleteSubagent({ name: 'gone' })).toThrow(/no subagent/)
  })
})
