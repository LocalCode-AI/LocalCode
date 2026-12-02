// Your notes for every project (src/agent/globalMemory.ts): /remember --global,
// "# !note", the model's prompt, /rules and /context, and `_localcode/memory/*`.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes } from './fakeRuntime'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-gmem-'))
const { rememberGlobal, rememberGlobalReply, forgetGlobal, readMemory, globalNote, GLOBAL_FILE_LABEL, GLOBAL_USAGE } = await import('../../src/agent/globalMemory')
const { MAX_CHARS, loadInstructions, globalInstructions, globalInstructionsPath } = await import('../../src/agent/projectInstructions')
const { chatSystemPrompt } = await import('../../src/shared/prompts')
const { contextReport } = await import('../../src/core/contextUsage')
const { SETTINGS } = await import('../../src/shared/settings')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer, RPC } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')

const file = () => globalInstructionsPath()
const read = () => readFileSync(file(), 'utf8')
const project = () => mkdtempSync(join(tmpdir(), 'lc-gmem-proj-'))

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-gmem-'))
})

describe('rememberGlobal', () => {
  it('creates ~/.localcode/LOCALCODE.md with the note, then adds notes as bullet points', () => {
    const r = rememberGlobal('answer in German')
    expect(r).toEqual({ ok: true, created: true, note: 'answer in German', cutOff: false, already: false })
    expect(read()).toBe('# Your preferences for LocalCode\n\n- answer in German\n')
    expect(rememberGlobalReply(r)).toBe(`Created ${GLOBAL_FILE_LABEL} and remembered for every project: answer in German`)
    const again = rememberGlobal('  - prefer small commits\n')
    expect(again).toMatchObject({ ok: true, created: false, note: 'prefer small commits' })
    expect(readMemory().notes).toEqual(['answer in German', 'prefer small commits'])
  })

  it('does not add the same note twice', () => {
    rememberGlobal('tabs, not spaces')
    const r = rememberGlobal('tabs, not spaces')
    expect(r).toMatchObject({ ok: true, already: true })
    expect(rememberGlobalReply(r)).toBe('Already remembered for every project: tabs, not spaces')
    expect(readMemory().notes).toEqual(['tabs, not spaces'])
  })

  it('keeps your own text and line endings, and lists only top-level bullet points', () => {
    mkdirSync(join(process.env.LOCALCODE_HOME!, '.localcode'), { recursive: true })
    writeFileSync(file(), '# Me\r\n\r\nI like short answers.\r\n<!-- a comment -->\r\n- one\r\n  - nested\r\n* two')
    rememberGlobal('three')
    expect(read()).toBe('# Me\r\n\r\nI like short answers.\r\n<!-- a comment -->\r\n- one\r\n  - nested\r\n* two\r\n- three\r\n')
    expect(readMemory()).toMatchObject({ exists: true, notes: ['one', 'two', 'three'], otherLines: 2, limit: MAX_CHARS })
  })

  it('refuses an empty note and says when the file is longer than what is sent', () => {
    expect(rememberGlobal('   ')).toEqual({ ok: false, error: GLOBAL_USAGE })
    mkdirSync(join(process.env.LOCALCODE_HOME!, '.localcode'), { recursive: true })
    writeFileSync(file(), 'x'.repeat(MAX_CHARS))
    const r = rememberGlobal('late note')
    expect(r).toMatchObject({ ok: true, cutOff: true })
    expect(rememberGlobalReply(r)).toContain('is cut off')
  })

  it('refuses a folder where the file should be', () => {
    mkdirSync(file(), { recursive: true })
    const r = rememberGlobal('x')
    expect(r.ok).toBe(false)
  })

  it('reads "--global" and "-g" in front of the note only', () => {
    expect(globalNote(' --global use tabs')).toBe('use tabs')
    expect(globalNote('-g use tabs')).toBe('use tabs')
    expect(globalNote('--global')).toBe('')
    expect(globalNote(' use --global tabs')).toBeNull()
    expect(globalNote('--globally')).toBeNull()
  })
})

describe('forgetGlobal', () => {
  it('removes the note it was asked for, and nothing else', () => {
    rememberGlobal('a'); rememberGlobal('b'); rememberGlobal('c')
    const r = forgetGlobal(1, 'b')
    expect(r.ok && r.view.notes).toEqual(['a', 'c'])
    expect(read()).toBe('# Your preferences for LocalCode\n\n- a\n- c\n')
  })

  it('refuses when the note at that place changed meanwhile, or is gone', () => {
    rememberGlobal('a'); rememberGlobal('b')
    expect(forgetGlobal(1, 'a').ok).toBe(false)
    expect(forgetGlobal(5, 'a').ok).toBe(false)
    expect(readMemory().notes).toEqual(['a', 'b'])
  })

  it('changes the file a link points at and keeps the link', () => {
    const real = join(project(), 'prefs.md')
    writeFileSync(real, '- keep\n- drop\n')
    mkdirSync(join(process.env.LOCALCODE_HOME!, '.localcode'), { recursive: true })
    try { symlinkSync(real, file()) } catch { return } // Windows without developer mode
    expect(forgetGlobal(1, 'drop').ok).toBe(true)
    expect(readFileSync(real, 'utf8')).toBe('- keep\n')
    expect(readMemory().notes).toEqual(['keep'])
  })
})

describe('what the model gets', () => {
  it('your notes come first, then the project rules, which win where they differ', () => {
    rememberGlobal('answer in German')
    const dir = project()
    writeFileSync(join(dir, 'LOCALCODE.md'), 'answer in English')
    const ins = loadInstructions(dir)
    expect(ins.sources).toEqual(['~/.localcode/LOCALCODE.md', 'LOCALCODE.md'])
    expect(ins.text.indexOf('answer in German')).toBeLessThan(ins.text.indexOf('answer in English'))
    expect(ins.text).toContain("follow the project's rules")
    // Without project rules there is nothing to win over.
    expect(loadInstructions(project()).text).not.toContain("follow the project's rules")
  })

  it('a quick chat gets your notes too, and /context counts them', () => {
    rememberGlobal('answer in German')
    const g = globalInstructions()
    expect(chatSystemPrompt({ preferences: g.text })).toContain('answer in German')
    expect(chatSystemPrompt({})).not.toContain("The user's preferences")
    const r = contextReport({ cwd: null, mode: 'build', history: [], limit: 32000, lastRequest: 0, native: true })
    const rules = r.parts.find((p) => p.id === 'rules')!
    expect(rules.detail).toBe('~/.localcode/LOCALCODE.md')
    expect(rules.tokens).toBeGreaterThan(0)
  })

  it('the global file is cut at the same budget as the project rules', () => {
    mkdirSync(join(process.env.LOCALCODE_HOME!, '.localcode'), { recursive: true })
    writeFileSync(file(), 'y'.repeat(MAX_CHARS + 500))
    expect(globalInstructions().text.length).toBeLessThan(MAX_CHARS + 200)
  })

  it('the settings list shows how many notes there are', () => {
    const def = SETTINGS.find((d) => d.id === 'memory')!
    expect(def).toMatchObject({ group: 'Agent', kind: 'action' })
    expect(def.show({} as never)).toBe('none')
    rememberGlobal('one')
    expect(def.show({} as never)).toBe('1 note')
  })
})

describe('ACP', () => {
  const servers: Array<{ shutdown(): void }> = []
  afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

  function setup() {
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    const server = startAcpServer(toServer, toClient, {
      createSession: (o) => new ChatSession({ ...o, createRuntime: fakeRuntimes({ steps: [], done: { response: '' } }).create, compactor: null }),
    })
    servers.push(server)
    const client = new RpcPeer(toClient, toServer)
    const updates: any[] = []
    client.onNotification('session/update', (p: any) => updates.push(p.update))
    return { client, updates }
  }
  const answers = (updates: any[]) => updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text)

  it('_localcode/memory/get, add and remove', async () => {
    const { client } = setup()
    expect(await client.request('_localcode/memory/get', {})).toMatchObject({ exists: false, notes: [], file: GLOBAL_FILE_LABEL })
    const added: any = await client.request('_localcode/memory/add', { text: 'answer in German' })
    expect(added).toMatchObject({ exists: true, notes: ['answer in German'], added: 'answer in German', already: false })
    await client.request('_localcode/memory/add', { text: 'short answers' })
    const left: any = await client.request('_localcode/memory/remove', { index: 0, note: 'answer in German' })
    expect(left.notes).toEqual(['short answers'])
    await expect(client.request('_localcode/memory/remove', { index: 0, note: 'answer in German' })).rejects.toMatchObject({ code: -32002 })
  })

  it('refuses bad input and writes nothing then', async () => {
    const { client } = setup()
    await expect(client.request('_localcode/memory/add', {})).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    await expect(client.request('_localcode/memory/add', { text: '   ' })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    await expect(client.request('_localcode/memory/add', { text: 'x'.repeat(5000) })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    await expect(client.request('_localcode/memory/remove', { index: -1, note: 'x' })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    await expect(client.request('_localcode/memory/remove', { index: 0 })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    expect(existsSync(file())).toBe(false)
  })

  it('/remember --global works in a project chat and in a quick chat', async () => {
    const { client, updates } = setup()
    const dir = project()
    const code: any = await client.request('session/new', { cwd: dir, mcpServers: [] })
    await client.request('session/prompt', { sessionId: code.sessionId, prompt: [{ type: 'text', text: '/remember --global answer in German' }] })
    const quick: any = await client.request('session/new', { _meta: { localcode: { kind: 'chat' } } })
    await client.request('session/prompt', { sessionId: quick.sessionId, prompt: [{ type: 'text', text: '/remember -g keep it short' }] })
    expect(answers(updates)).toEqual([
      `Created ${GLOBAL_FILE_LABEL} and remembered for every project: answer in German`,
      'Remembered for every project: keep it short',
    ])
    expect(readMemory().notes).toEqual(['answer in German', 'keep it short'])
    // The project folder got nothing.
    expect(existsSync(join(dir, 'LOCALCODE.md'))).toBe(false)
  })

  it('the settings list carries the memory row in Agent', async () => {
    const { client } = setup()
    const s: any = await client.request('_localcode/settings/get', {})
    expect(s.settings.find((x: any) => x.id === 'memory')).toMatchObject({ group: 'Agent', kind: 'action', value: 'none' })
  })
})
