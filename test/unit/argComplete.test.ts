import { describe, it, expect } from 'vitest'
import { ARG_ITEMS_MAX, argCompletion, hintChoices, hintGroups, rank, type ArgSources } from '../../src/shared/argComplete'
import { pickerTop, PICKER_ROWS } from '../../src/components/CommandPicker'
import { BUILTIN_COMMANDS } from '../../src/shared/constants'

const asked: string[] = []
const src = (over: Partial<ArgSources> = {}): ArgSources => ({
  models: () => { asked.push('models'); return ['qwen3.5-9b', 'lmstudio-community/qwen3-coder', 'llama3.1:8b'] },
  themes: () => [{ value: 'dark', description: 'the original' }, { value: 'light' }, { value: 'contrast' }, { value: 'Lilac', description: 'yours' }],
  thinking: () => ['auto', 'on', 'off'],
  sessions: () => ['bugfix', 'refactor'],
  mcpServers: () => ['github', 'browser'],
  mcpTemplates: () => [{ value: 'browser', description: 'a real browser' }],
  jobs: () => [{ value: 'j1', description: 'npm run dev' }],
  lspServers: () => ['typescript', 'pylsp'],
  custom: () => [{ name: 'deploy', argumentHint: '[staging|prod] <branch>' }, { name: 'note', argumentHint: '<text>' }],
  ...over,
})
const cmds = (input: string, s = src()) => argCompletion(input, s)?.items.map((i) => i.cmd)

describe('completing arguments of slash commands', () => {
  it('/model <tab> lists the server\'s models; a typed part comes first, then models that contain it', () => {
    expect(cmds('/model ')).toEqual(['/model qwen3.5-9b', '/model lmstudio-community/qwen3-coder', '/model llama3.1:8b'])
    expect(cmds('/model qw')).toEqual(['/model qwen3.5-9b', '/model lmstudio-community/qwen3-coder'])
    expect(cmds('/config model ll')).toEqual(['/config model llama3.1:8b'])
    expect(argCompletion('/model ', src())?.title).toBe('models')
  })

  it('/theme li, /think, /session load, /mcp on, /mcp add, /jobs stop, /lsp install', () => {
    expect(cmds('/theme li')).toEqual(['/theme light', '/theme Lilac'])
    expect(argCompletion('/theme ', src())?.items[0]).toEqual({ cmd: '/theme dark', description: 'the original' })
    expect(cmds('/think ')).toEqual(['/think auto', '/think on', '/think off'])
    // Those that start with it first, then those that contain it.
    expect(argCompletion('/think o', src())?.items.map((i) => i.description)).toEqual(['think before answering', 'answer straight away', 'the server decides'])
    expect(cmds('/session load re')).toEqual(['/session load refactor'])
    expect(cmds('/mcp on g')).toEqual(['/mcp on github'])
    expect(cmds('/mcp add ')).toEqual(['/mcp add browser'])
    expect(cmds('/jobs stop ')).toEqual(['/jobs stop j1', '/jobs stop all'])
    expect(cmds('/lsp install py')).toEqual(['/lsp install pylsp'])
  })

  it('a model that takes no thinking setting offers none', () => {
    expect(cmds('/think ', src({ thinking: () => [] }))).toEqual([])
  })

  it('the exact value comes first, in any case', () => {
    expect(cmds('/theme LIGHT')).toEqual(['/theme light'])
    expect(rank([{ value: 'ab' }, { value: 'a' }, { value: 'xa' }, { value: 'a' }], 'a').map((v) => v.value)).toEqual(['a', 'ab', 'xa'])
  })

  it('/goal: the budget flags once a word starts with -', () => {
    expect(cmds('/goal fix the tests --s')).toEqual(['/goal fix the tests --steps '])
    expect(cmds('/goal fix the tests --')).toEqual(['/goal fix the tests --steps ', '/goal fix the tests --time ', '/goal fix the tests --tokens '])
    expect(argCompletion('/goal fix the tests', src())).toBeNull()
  })

  it('your own commands: choices from the argument-hint, and the rest of it as a hint', () => {
    const at = argCompletion('/deploy ', src())!
    expect(at.items.map((i) => i.cmd)).toEqual(['/deploy staging', '/deploy prod'])
    expect(at.hint).toBe('[staging|prod] <branch>')
    expect(cmds('/deploy p')).toEqual(['/deploy prod'])
    const second = argCompletion('/deploy prod ', src())!
    expect(second.items).toEqual([])
    expect(second.hint).toBe('<branch>')
    expect(argCompletion('/note ', src())).toMatchObject({ items: [], hint: '<text>' })
    expect(hintChoices('[a|b| c d |]')).toEqual(['a', 'b'])
    expect(hintChoices('<file>')).toEqual([])
    expect(hintGroups('<env> [branch|main] extra')).toEqual(['<env>', '[branch|main]', 'extra'])
  })

  it('is not there for a command without values, past the first argument, or for normal text', () => {
    expect(argCompletion('/model qwen3 extra', src())).toBeNull()
    expect(argCompletion('/help ', src())).toBeNull()
    expect(argCompletion('/unknown x', src())).toBeNull()
    expect(argCompletion('hello /model ', src())).toBeNull()
    expect(argCompletion('/model \nqw', src())).toBeNull()
    expect(argCompletion('/model', src())).toBeNull()
  })

  it('only asks for the values of the command typed', () => {
    asked.length = 0
    argCompletion('/theme ', src())
    expect(asked).toEqual([])
    argCompletion('/model ', src())
    expect(asked).toEqual(['models'])
  })

  it('offers at most ARG_ITEMS_MAX', () => {
    const many = Array.from({ length: 120 }, (_, i) => `m${i}`)
    expect(cmds('/model ', src({ models: () => many }))).toHaveLength(ARG_ITEMS_MAX)
  })

  it('/mode b already completes from the menu\'s own entries', () => {
    expect(BUILTIN_COMMANDS.filter((c) => c.cmd.startsWith('/mode b')).map((c) => c.cmd)).toEqual(['/mode build'])
    expect(BUILTIN_COMMANDS.some((c) => c.cmd === '/mcp add ')).toBe(true)
    expect(BUILTIN_COMMANDS.some((c) => c.cmd === '/find ')).toBe(true)
  })
})

describe('the / menu window', () => {
  it('keeps the selection in view of a long list', () => {
    expect(pickerTop(5, 4)).toBe(0)
    expect(pickerTop(30, 0)).toBe(0)
    expect(pickerTop(30, PICKER_ROWS - 1)).toBe(0)
    expect(pickerTop(30, PICKER_ROWS)).toBe(1)
    expect(pickerTop(30, 29)).toBe(30 - PICKER_ROWS)
    expect(pickerTop(30, 99)).toBe(30 - PICKER_ROWS)
  })
})
