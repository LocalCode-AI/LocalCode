import { describe, it, expect } from 'vitest'
import { searchHistory, matchRow } from '../../src/shared/historySearch'

const history = ['fix the login bug', '/settings', 'add tests for Login', 'explain\nthe build', 'fix the login bug']

describe('searchHistory', () => {
  it('lists everything, newest first, once each, with no query', () => {
    expect(searchHistory(history, '').map((m) => m.text)).toEqual(['fix the login bug', '/settings', 'add tests for Login', 'explain\nthe build'])
  })

  it('keeps prompts with every word, any case', () => {
    expect(searchHistory(history, 'LOGIN').map((m) => m.text)).toEqual(['fix the login bug', 'add tests for Login'])
    expect(searchHistory(history, 'login tests').map((m) => m.text)).toEqual(['add tests for Login'])
    expect(searchHistory(history, 'nothing like this')).toEqual([])
  })

  it('finds text on a later line of a prompt', () => {
    expect(searchHistory(history, 'build').map((m) => m.text)).toEqual(['explain\nthe build'])
  })

  it('marks where the first word matched', () => {
    expect(searchHistory(history, 'login')[0]).toMatchObject({ at: 8, len: 5 })
  })

  it('skips broken entries and stops at the limit', () => {
    expect(searchHistory(['ok', 42 as unknown as string, '  ', 'ok2'], '').map((m) => m.text)).toEqual(['ok', 'ok2'])
    expect(searchHistory(['a1', 'a2', 'a3'], 'a', 2)).toHaveLength(2)
  })
})

describe('matchRow', () => {
  it('shows a prompt on one line with the match apart', () => {
    expect(matchRow({ text: 'explain\nthe build', at: 12, len: 5 }, 40)).toEqual({ before: 'explain↵the ', hit: 'build', after: '' })
  })

  it('keeps a match far to the right in view', () => {
    const text = 'x'.repeat(100) + 'needle' + 'y'.repeat(50)
    const r = matchRow({ text, at: 100, len: 6 }, 30)
    expect(r.hit).toBe('needle')
    expect(r.before.startsWith('…')).toBe(true)
    expect((r.before + r.hit + r.after).length).toBeLessThanOrEqual(30)
  })

  it('cuts a long prompt without a query', () => {
    const r = matchRow({ text: 'a'.repeat(50), at: -1, len: 0 }, 10)
    expect(r.before).toBe('aaaaaaaaa…')
  })

  it('drops control characters from a stored prompt', () => {
    expect(matchRow({ text: 'a\x1b[2Jb', at: -1, len: 0 }, 20).before).toBe('a [2Jb')
  })
})
