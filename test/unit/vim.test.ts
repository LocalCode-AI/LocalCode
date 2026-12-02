import { describe, it, expect } from 'vitest'
import { vimKey, vimStart, VimState, nextWordStart, prevWordStart, wordEnd } from '../../src/shared/vim'
import type { EditorState, KeyInfo } from '../../src/shared/lineEditor'

const normal = (): VimState => ({ ...vimStart(), mode: 'normal' })
const at = (value: string, cursor = 0): EditorState => ({ value, cursor })

/** Press keys one after the other (a string is one key per character). */
function press(editor: EditorState, vim: VimState, keys: Array<string | [string, KeyInfo]>, width = 40) {
  let e = editor
  let v = vim
  const kinds: string[] = []
  for (const k of keys) {
    const [input, key] = typeof k === 'string' ? [k, {}] : k
    const r = vimKey(e, v, input, key, width)
    kinds.push(r.kind)
    v = r.vim
    if (r.kind === 'edit') e = r.state
  }
  return { editor: e, vim: v, kinds }
}

describe('vim words', () => {
  it('w, b and e move by word and by punctuation run', () => {
    const v = 'foo.bar  baz'
    expect(nextWordStart(v, 0)).toBe(3)
    expect(nextWordStart(v, 3)).toBe(4)
    expect(nextWordStart(v, 4)).toBe(9)
    expect(prevWordStart(v, 9)).toBe(4)
    expect(prevWordStart(v, 5)).toBe(4)
    expect(wordEnd(v, 0)).toBe(2)
    expect(wordEnd(v, 2)).toBe(3)
    expect(wordEnd(v, 4)).toBe(6)
  })
})

describe('vimKey', () => {
  it('starts in insert mode, where keys type as in the plain prompt', () => {
    const r = press(at(''), vimStart(), ['a', 'b'])
    expect(r.editor).toEqual({ value: 'ab', cursor: 2 })
    expect(r.vim.mode).toBe('insert')
  })

  it('esc goes to normal and steps back onto the last character', () => {
    const r = press(at('abc', 3), vimStart(), [['', { escape: true }]])
    expect(r.vim.mode).toBe('normal')
    expect(r.editor.cursor).toBe(2)
  })

  it('normal mode never types', () => {
    const r = press(at('abc', 1), normal(), ['z', 'q', 'Z'])
    expect(r.editor.value).toBe('abc')
  })

  it('h and l move inside the line, 0 and $ to its ends', () => {
    const e = at('one\ntwo words', 6)
    expect(press(e, normal(), ['h', 'h', 'h', 'h']).editor.cursor).toBe(4)
    expect(press(e, normal(), ['$']).editor.cursor).toBe(12)
    expect(press(e, normal(), ['$', 'l']).editor.cursor).toBe(12)
    expect(press(e, normal(), ['0']).editor.cursor).toBe(4)
  })

  it('w b e move by word', () => {
    const e = at('one two three', 0)
    expect(press(e, normal(), ['w']).editor.cursor).toBe(4)
    expect(press(e, normal(), ['w', 'w']).editor.cursor).toBe(8)
    expect(press(e, normal(), ['e']).editor.cursor).toBe(2)
    expect(press(at('one two three', 8), normal(), ['b']).editor.cursor).toBe(4)
  })

  it('j and k move between lines, and hand the edge to the app (history)', () => {
    const e = at('ab\ncd', 1)
    const down = press(e, normal(), ['j'])
    expect(down.editor.cursor).toBe(4)
    expect(press(e, normal(), ['k']).kinds).toEqual(['edge'])
    expect(press(at('ab\ncd', 4), normal(), ['j']).kinds).toEqual(['edge'])
  })

  it('x deletes the character under the cursor', () => {
    const r = press(at('abc', 1), normal(), ['x'])
    expect(r.editor).toEqual({ value: 'ac', cursor: 1 })
    // At the end of the line the cursor stays on the last character.
    expect(press(at('ab', 1), normal(), ['x']).editor).toEqual({ value: 'a', cursor: 0 })
  })

  it('dd deletes the line', () => {
    expect(press(at('one\ntwo\nthree', 5), normal(), ['d', 'd']).editor).toEqual({ value: 'one\nthree', cursor: 4 })
    expect(press(at('one\ntwo', 5), normal(), ['d', 'd']).editor).toEqual({ value: 'one', cursor: 0 })
    expect(press(at('only', 2), normal(), ['d', 'd']).editor).toEqual({ value: '', cursor: 0 })
    // d and then another key: nothing happens.
    expect(press(at('abc', 1), normal(), ['d', 'l']).editor.value).toBe('abc')
  })

  it('cw changes to the end of the word and enters insert mode', () => {
    const r = press(at('one two three', 4), normal(), ['c', 'w', 'X', 'Y'])
    expect(r.editor.value).toBe('one XY three')
    expect(r.vim.mode).toBe('insert')
    expect(press(at('a b', 0), normal(), ['c', 'w']).editor.value).toBe(' b')
  })

  it('i a A I o enter insert mode at the right place', () => {
    const e = at('  hello\nnext', 3)
    expect(press(e, normal(), ['i']).editor.cursor).toBe(3)
    expect(press(e, normal(), ['a']).editor.cursor).toBe(4)
    expect(press(e, normal(), ['A']).editor.cursor).toBe(7)
    expect(press(e, normal(), ['I']).editor.cursor).toBe(2)
    const o = press(e, normal(), ['o', 'z'])
    expect(o.editor.value).toBe('  hello\nz\nnext')
    expect(o.vim.mode).toBe('insert')
  })

  it('u undoes changes, an insert as one step', () => {
    let r = press(at('abc', 0), normal(), ['x', 'x'])
    expect(r.editor.value).toBe('c')
    r = press(r.editor, r.vim, ['u'])
    expect(r.editor.value).toBe('bc')
    r = press(r.editor, r.vim, ['u'])
    expect(r.editor.value).toBe('abc')
    // Nothing more to undo: nothing changes.
    r = press(r.editor, r.vim, ['u'])
    expect(r.editor.value).toBe('abc')

    const ins = press(at('ab', 1), normal(), ['A', 'x', 'y', 'z', ['', { escape: true }], 'u'])
    expect(ins.editor.value).toBe('ab')
  })

  it('enter sends in both modes', () => {
    expect(press(at('x'), normal(), [['\r', { return: true }]]).kinds).toEqual(['submit'])
    expect(press(at('x'), vimStart(), [['\r', { return: true }]]).kinds).toEqual(['submit'])
  })

  it('several keys in one piece run one after the other', () => {
    expect(press(at('one\ntwo', 0), normal(), ['dd']).editor.value).toBe('two')
    // i in the middle of the piece: the rest is text.
    expect(press(at('', 0), normal(), ['ihi']).editor.value).toBe('hi')
  })

  it('a paste in normal mode is text, not commands', () => {
    const r = press(at('', 0), normal(), ['line one\nline two dd'])
    expect(r.editor.value).toBe('line one\nline two dd')
    const long = 'xxxxxxxxxxxxxxxxxxxxxxxx'
    expect(press(at('', 0), normal(), [long]).editor.value).toBe(long)
  })

  it('ctrl and alt keys are left to the app', () => {
    expect(press(at('x'), normal(), [['r', { ctrl: true }]]).kinds).toEqual(['ignored'])
    expect(press(at('x'), vimStart(), [['v', { meta: true }]]).kinds).toEqual(['ignored'])
  })

  it('arrows still move in normal mode', () => {
    expect(press(at('abc', 2), normal(), [['', { leftArrow: true }]]).editor.cursor).toBe(1)
  })
})
