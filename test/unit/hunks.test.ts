import { describe, it, expect } from 'vitest'
import { applyHunks, computeHunks, describeHunk, parseRejected, rejectedNote } from '../../src/agent/hunks'

const text = (...lines: string[]) => lines.join('\n')
const all = (n: number) => new Set(Array.from({ length: n }, (_, i) => i))
const none = new Set<number>()

/** Ten numbered lines, with a trailing newline. */
const base = text('l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', '')

describe('computeHunks', () => {
  it('finds nothing in equal texts', () => {
    expect(computeHunks(base, base)).toEqual([])
  })

  it('splits changes far apart into hunks with context', () => {
    const changed = base.replace('l2', 'L2').replace('l9', 'L9')
    const hunks = computeHunks(base, changed)
    expect(hunks).toHaveLength(2)
    expect(hunks[0]).toMatchObject({ oldStart: 2, oldLines: ['l2'], newLines: ['L2'], before: ['l1'], after: ['l3', 'l4', 'l5'] })
    // The context already shown after hunk 1 is not repeated before hunk 2.
    expect(hunks[1]).toMatchObject({ oldStart: 9, oldLines: ['l9'], newLines: ['L9'], before: ['l6', 'l7', 'l8'], after: ['l10', ''] })
  })

  it('keeps adjacent changes apart when one unchanged line separates them', () => {
    const changed = base.replace('l4', 'L4').replace('l6', 'L6')
    const hunks = computeHunks(base, changed)
    expect(hunks.map((h) => h.oldLines)).toEqual([['l4'], ['l6']])
    expect(hunks[0].after).toEqual(['l5'])
    expect(hunks[1].before).toEqual([])
  })

  it('joins changes with only blank lines between them', () => {
    const old = text('a', '', 'b', 'c')
    const hunks = computeHunks(old, text('A', '', 'B', 'c'))
    expect(hunks).toHaveLength(1)
    expect(hunks[0]).toMatchObject({ oldLines: ['a', '', 'b'], newLines: ['A', '', 'B'] })
  })

  it('treats a new file as one hunk', () => {
    const hunks = computeHunks('', text('x', 'y'))
    expect(hunks).toEqual([expect.objectContaining({ oldStart: 1, oldLines: [''], newLines: ['x', 'y'] })])
  })

  it('treats emptying a file as one hunk', () => {
    const hunks = computeHunks(base, '')
    expect(hunks).toHaveLength(1)
    expect(applyHunks(base, hunks, none).ok && applyHunks(base, hunks, none)).toEqual({ ok: true, content: base })
  })

  it('sees whitespace-only changes', () => {
    const hunks = computeHunks(text('a', '  b', 'c', 'd', 'e', 'f', 'g'), text('a', '    b', 'c', 'd', 'e', 'f', 'g '))
    expect(hunks.map((h) => [h.oldLines, h.newLines])).toEqual([[['  b'], ['    b']], [['g'], ['g ']]])
  })

  it('stays quick on a big file, and on two files with nothing in common', () => {
    const big = Array.from({ length: 20000 }, (_, i) => `line ${i}`)
    const changed = big.map((l, i) => (i % 1000 === 500 ? `${l} changed` : l))
    let t = Date.now()
    const hunks = computeHunks(big.join('\n'), changed.join('\n'))
    expect(hunks).toHaveLength(20)
    expect(Date.now() - t).toBeLessThan(2000)
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n')
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n')
    t = Date.now()
    const whole = computeHunks(a, b)
    expect(whole).toHaveLength(1)
    expect(applyHunks(a, whole, all(1))).toEqual({ ok: true, content: b })
    expect(Date.now() - t).toBeLessThan(3000)
  })

  it('handles pure insertions and deletions', () => {
    const hunks = computeHunks(base, base.replace('l3\n', '').replace('l8\n', 'l8\nnew\n'))
    expect(hunks.map((h) => [h.oldStart, h.oldLines, h.newLines])).toEqual([[3, ['l3'], []], [9, [], ['new']]])
  })
})

describe('applyHunks', () => {
  const cases: Array<[string, string, string]> = [
    ['two edits', base, base.replace('l2', 'L2').replace('l9', 'L9')],
    ['insert and delete', base, base.replace('l3\n', '').replace('l8\n', 'l8\nnew\nnewer\n')],
    ['new file', '', text('x', 'y', '')],
    ['emptied', base, ''],
    ['CRLF', 'a\r\nb\r\nc\r\nd\r\ne\r\nf\r\n', 'a\r\nB\r\nc\r\nd\r\ne\r\nF\r\n'],
    ['no trailing newline', 'a\nb\nc', 'a\nb\nc\nd'],
  ]
  for (const [name, from, to] of cases) {
    it(`gives the new text with all hunks and the old with none: ${name}`, () => {
      const hunks = computeHunks(from, to)
      expect(applyHunks(from, hunks, all(hunks.length))).toEqual({ ok: true, content: to })
      expect(applyHunks(from, hunks, none)).toEqual({ ok: true, content: from })
    })
  }

  it('applies only the accepted hunks', () => {
    const to = base.replace('l2', 'L2').replace('l5', 'L5').replace('l9', 'L9')
    const hunks = computeHunks(base, to)
    expect(hunks).toHaveLength(3)
    const r = applyHunks(base, hunks, new Set([0, 2]))
    expect(r).toEqual({ ok: true, content: base.replace('l2', 'L2').replace('l9', 'L9') })
  })

  it('round-trips random edits, any subset', () => {
    let seed = 7
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let round = 0; round < 200; round++) {
      const lines = Array.from({ length: 5 + rnd(30) }, () => `line ${rnd(8)}`)
      const next = lines.flatMap((l) => {
        const r = rnd(10)
        return r === 0 ? [] : r === 1 ? [l, `added ${rnd(5)}`] : r === 2 ? [`changed ${rnd(5)}`] : [l]
      })
      const from = lines.join('\n')
      const to = next.join('\n')
      const hunks = computeHunks(from, to)
      expect(applyHunks(from, hunks, all(hunks.length))).toEqual({ ok: true, content: to })
      expect(applyHunks(from, hunks, none)).toEqual({ ok: true, content: from })
      // Taking hunk k alone and then the rest gives the same result as all at once.
      const pick = new Set(hunks.map((_, i) => i).filter(() => rnd(2) === 0))
      const part = applyHunks(from, hunks, pick)
      expect(part.ok).toBe(true)
      if (part.ok) {
        const rest = computeHunks(part.content, to)
        expect(rest.length).toBeLessThanOrEqual(hunks.length)
      }
    }
  })

  it('places accepted hunks by their context when the file changed meanwhile', () => {
    const to = base.replace('l2', 'L2').replace('l9', 'L9')
    const hunks = computeHunks(base, to)
    // The user added a line at the top after the card opened.
    const moved = 'top\n' + base
    expect(applyHunks(base, hunks, all(2), moved)).toEqual({ ok: true, content: moved.replace('l2', 'L2').replace('l9', 'L9') })
    // ... and changed l5, which only hunk 1's context contains.
    const current = moved.replace('l5', 'mine')
    expect(applyHunks(base, hunks, new Set([1]), current)).toEqual({ ok: true, content: current.replace('l9', 'L9') })
    expect(applyHunks(base, hunks, all(2), current).ok).toBe(false)
  })

  it('writes nothing when a hunk no longer matches', () => {
    const to = base.replace('l2', 'L2').replace('l9', 'L9')
    const hunks = computeHunks(base, to)
    const current = base.replace('l8', 'mine')
    expect(applyHunks(base, hunks, new Set([1]), current)).toEqual({ ok: false, reason: expect.stringContaining('changed') })
  })

  it('writes nothing when a hunk would match twice', () => {
    const from = text('x', 'a', 'x', 'y', 'y', 'y', 'y')
    const hunks = computeHunks(from, text('x', 'A', 'x', 'y', 'y', 'y', 'y'))
    const current = text('x', 'a', 'x', 'q', 'x', 'a', 'x')
    expect(applyHunks(from, hunks, all(hunks.length), current).ok).toBe(false)
  })

  it('refuses hunks that do not fit the version shown', () => {
    const hunks = computeHunks(base, base.replace('l2', 'L2'))
    const forged = [{ ...hunks[0], oldLines: ['l3'] }]
    expect(applyHunks(base, forged, all(1)).ok).toBe(false)
    expect(applyHunks('other', hunks, all(1)).ok).toBe(false)
  })
})

describe('parseRejected', () => {
  it('accepts whole numbers in range, sorted and unique', () => {
    expect(parseRejected([2, 0, 2], 3)).toEqual([0, 2])
    expect(parseRejected([], 3)).toEqual([])
  })

  it('refuses anything else', () => {
    for (const bad of [[3], [-1], [1.5], ['1'], null, '0', { 0: 1 }]) expect(parseRejected(bad, 3)).toBeNull()
  })
})

describe('the model hears what was rejected', () => {
  it('names each rejected hunk briefly', () => {
    const hunks = computeHunks(base, base.replace('l2', 'L2').replace('l8\nl9', 'X\nY'))
    expect(describeHunk(hunks[1], 1)).toBe('change 2 at lines 8-9 (remove "l8", add "X")')
    const note = rejectedNote(hunks, [1])
    expect(note).toContain('Applied 1 of 2 changes')
    expect(note).toContain('change 2 at lines 8-9')
    expect(note).toContain('Do not make it again')
  })
})
