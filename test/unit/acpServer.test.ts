import { describe, it, expect, vi, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

// ConfigManager fixes its directory at import time, so the home must be set
// before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-acp-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { checkpoints } = await import('../../src/agent/checkpoints')
const { loadChat, saveChat } = await import('../../src/core/chatStore')
const { REVIEW_PROMPT } = await import('../../src/shared/prompts')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { ACP_COMMANDS } = await import('../../src/acp/commands')
const { CHAT_COMMANDS } = await import('../../src/acp/server')
/** The built-in commands the menu lists before the skills: in a project chat, and in a chat without a folder. */
const BUILTIN = ACP_COMMANDS.map((c) => c.name)
const CHAT_BUILTIN = CHAT_COMMANDS.map((c) => c.name)

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }

// Every server listens on the shared Presence until it shuts down.
const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

/** A server and a client on a PassThrough pair; each session gets the next script list. */
function setup(...perSession: FakeScript[][]) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const made: FakeRuntime[][] = []
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => {
      const fakes = fakeRuntimes(...(perSession[made.length] ?? []))
      made.push(fakes.made)
      return new ChatSession({ ...o, createRuntime: fakes.create })
    },
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: Update[] = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  return { client, updates, made, server }
}

const textOf = (updates: Update[], kind: string) => updates
  .filter((u) => u.update.sessionUpdate === kind)
  .map((u) => u.update.content.text)

const kinds = (updates: Update[]) => updates.map((u) => u.update.sessionUpdate)
const tick = () => new Promise((r) => setTimeout(r, 20))

const toolCall = { tool: 'write_file', arguments: { path: 'a.txt', content: 'new' } }
const permissionScript: FakeScript = {
  steps: [
    ['confirm_required', {
      toolCall, reason: 'writes a file', dangerous: false,
      diffPreview: { filePath: 'a.txt', oldLines: ['old'], newLines: ['new'] },
    }],
    ['wait'],
    ['tool_call', { toolCall }],
    ['tool_result', { toolCall, result: { success: true, output: 'wrote a.txt' } }],
  ],
  done: { response: 'ok', aborted: false },
}

describe('ACP server', () => {
  it('initialize', async () => {
    const { client } = setup()
    const r: any = await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    expect(r.protocolVersion).toBe(1)
    expect(r.agentCapabilities.loadSession).toBe(true)
    expect(r.agentInfo.name).toBe('localcode')
    expect(r.authMethods).toEqual([])
  })

  it('new + prompt streams', async () => {
    const { client, updates } = setup([{ steps: [['token', 'Hel'], ['token', 'lo']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    expect(s.modes.currentModeId).toBe('build')
    expect(s.modes.availableModes.map((m: any) => m.id)).toEqual(['build', 'plan', 'debug'])
    const r = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    expect(r).toEqual({ stopReason: 'end_turn' })
    const text = updates
      .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.update.content.text)
      .join('')
    expect(text).toBe('Hello')
    expect(kinds(updates)).toContain('available_commands_update')
    const cmds = updates.find((u) => u.update.sessionUpdate === 'available_commands_update')!.update.availableCommands
    expect(cmds.map((c: any) => c.name)).toEqual(expect.arrayContaining(['undo', 'compact', 'review', 'init', 'remember']))
  })

  it('skills are commands and expand on prompt', async () => {
    const dir = join(process.env.LOCALCODE_HOME!, '.localcode', 'skills', 'a')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: a\ndescription: ${'d'.repeat(150)}\n---\nSkill body.\n`)
    const { client, updates, made } = setup([{ steps: [['token', 'ok']] }])
    const s: any = await client.request('session/new', { cwd: mkdtempSync(join(tmpdir(), 'lc-acp-cwd-')), mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/a do it' }] })
    const cmds = updates.find((u) => u.update.sessionUpdate === 'available_commands_update')!.update.availableCommands
    expect(cmds.map((c: any) => c.name)).toEqual([...BUILTIN, 'a'])
    expect(cmds[BUILTIN.length].description).toBe('d'.repeat(100))
    expect(made[0][0].runs[0].instruction).toMatch(/Skill body\.[\s\S]*for this task: do it$/)
    const second = setup()
    await second.client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd() })
    expect(textOf(second.updates, 'user_message_chunk')).toEqual(['/a do it'])
    // The home is shared by the whole file.
    rmSync(dir, { recursive: true, force: true })
  })

  it('skills methods: list, get, save, set, delete', async () => {
    const home = process.env.LOCALCODE_HOME!
    const cwd = mkdtempSync(join(tmpdir(), 'lc-acp-skills-'))
    const agents = join(home, '.agents', 'skills', 'ag')
    mkdirSync(agents, { recursive: true })
    writeFileSync(join(agents, 'SKILL.md'), '---\nname: ag\ndescription: From agents.\n---\nAgent body.\n')
    try {
      const { client, updates } = setup()
      const s: any = await client.request('session/new', { cwd, mcpServers: [] })
      const latest = () => [...updates].reverse().find((u) => u.update.sessionUpdate === 'available_commands_update')!.update.availableCommands.map((c: any) => c.name)
      await tick()

      expect(await client.request('_localcode/skills/save', { name: 'a', description: 'Use when: asked', body: 'Body A.', scope: 'user' }))
        .toEqual({ path: join(home, '.localcode', 'skills', 'a', 'SKILL.md') })
      await tick()
      expect(latest()).toContain('a')

      // No cwd: user skills only, and a project skill needs trust.
      const list: any = await client.request('_localcode/skills/list', {})
      expect(list.skills.map((x: any) => [x.name, x.scope, x.enabled, x.editable])).toEqual([
        ['a', 'user', true, true], ['ag', 'user', true, false],
      ])
      expect(list.skills[0]).toMatchObject({ description: 'Use when: asked', warnings: [] })
      expect(list.skipped).toEqual([])
      await expect(client.request('_localcode/skills/save', { name: 'p', description: 'd', body: 'b', scope: 'project', cwd }))
        .rejects.toMatchObject({ code: -32602, message: 'Trust this folder first to keep skills in it.' })

      // A trusted project skill is editable; a truncated one is not.
      ConfigManager.getInstance().trustPath(cwd)
      await client.request('_localcode/skills/save', { name: 'pj', description: 'P.', body: 'pb', scope: 'project', cwd })
      const withProject: any = await client.request('_localcode/skills/list', { cwd })
      expect(withProject.skills.find((x: any) => x.name === 'pj')).toMatchObject({ scope: 'project', editable: true })
      expect(await client.request('_localcode/skills/get', { name: 'pj', cwd })).toMatchObject({ editable: true, truncated: false, body: 'pb' })
      await client.request('_localcode/skills/delete', { name: 'pj', scope: 'project', cwd })
      const big = join(home, '.localcode', 'skills', 'big')
      mkdirSync(big, { recursive: true })
      writeFileSync(join(big, 'SKILL.md'), `---\nname: big\ndescription: Big.\n---\n${'x'.repeat(70 * 1024)}\n`)
      expect(await client.request('_localcode/skills/get', { name: 'big' })).toMatchObject({ editable: false, truncated: true })
      await expect(client.request('_localcode/skills/save', { name: 'big', description: 'B.', body: 'y', scope: 'user', overwrite: true }))
        .rejects.toMatchObject({ code: -32602, message: 'This skill is too large to edit here. Edit SKILL.md directly.' })
      rmSync(big, { recursive: true, force: true })

      const got: any = await client.request('_localcode/skills/get', { name: 'a' })
      expect(got).toMatchObject({ name: 'a', body: 'Body A.', scope: 'user', editable: true, description: 'Use when: asked' })
      await expect(client.request('_localcode/skills/get', { name: 'nope' })).rejects.toMatchObject({ code: -32602 })

      await expect(client.request('_localcode/skills/save', { name: 'a', description: 'x', body: 'y', scope: 'user' }))
        .rejects.toMatchObject({ code: -32602, message: 'A skill named a already exists.' })
      await client.request('_localcode/skills/save', { name: 'a', description: 'New.', body: 'Body 2.', scope: 'user', overwrite: true })
      expect((await client.request('_localcode/skills/get', { name: 'a' }) as any).body).toBe('Body 2.')

      // set: disabling sends a command list without the skill.
      expect(await client.request('_localcode/skills/set', { name: 'a', enabled: false })).toEqual({})
      await tick()
      expect(latest()).not.toContain('a')
      expect(((await client.request('_localcode/skills/list', {})) as any).skills[0].enabled).toBe(false)
      await client.request('_localcode/skills/set', { name: 'a', enabled: true })
      await tick()
      expect(latest()).toContain('a')
      await expect(client.request('_localcode/skills/set', { name: 'a', enabled: 'yes' })).rejects.toMatchObject({ code: -32602 })

      // delete: only .localcode folders, then the command goes away.
      await expect(client.request('_localcode/skills/delete', { name: 'ag', scope: 'user' })).rejects.toMatchObject({ code: -32602 })
      expect(await client.request('_localcode/skills/delete', { name: 'a', scope: 'user' })).toEqual({})
      await tick()
      expect(latest()).not.toContain('a')
      expect(s.sessionId).toBeTruthy()
    } finally {
      rmSync(join(home, '.localcode', 'skills'), { recursive: true, force: true })
      rmSync(join(home, '.agents'), { recursive: true, force: true })
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('sends the command list again after a turn that changed the skills, and only then', async () => {
    const home = process.env.LOCALCODE_HOME!
    const root = join(home, '.localcode', 'skills')
    const put = (name: string) => {
      mkdirSync(join(root, name), { recursive: true })
      writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}.\n---\nx\n`)
    }
    const { globalCommandRegistry } = await import('../../src/plugins/registry')
    try {
      put('first')
      const { client, updates } = setup([{ steps: [['token', 'a']] }, { steps: [['token', 'b']] }, { steps: [['token', 'c']] }])
      const s: any = await client.request('session/new', { cwd: mkdtempSync(join(tmpdir(), 'lc-acp-cmds-')), mcpServers: [] })
      await tick()
      const lists = () => updates.filter((u) => u.update.sessionUpdate === 'available_commands_update')
        .map((u) => u.update.availableCommands.map((c: any) => c.name))
      expect(lists()).toEqual([[...BUILTIN, 'first']])

      // Unchanged skills: no new list.
      await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'one' }] })
      expect(lists()).toHaveLength(1)

      // Edited on disk (or in the TUI) meanwhile: the list follows after the turn.
      put('second')
      await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'two' }] })
      expect(lists()).toEqual([[...BUILTIN, 'first'], [...BUILTIN, 'first', 'second']])

      // A plugin command takes the name: the skill is not offered.
      globalCommandRegistry.addCommand({ cmd: '/second', description: 'P', handler: async () => ({ type: 'done', content: '' }) }, 'acp-test')
      await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'three' }] })
      expect(lists().at(-1)).toEqual([...BUILTIN, 'first'])
    } finally {
      globalCommandRegistry.removePluginCommands('acp-test')
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('permission flow', async () => {
    const { client, updates, made } = setup([permissionScript])
    const asked: any[] = []
    client.onRequest('session/request_permission', (p: any) => {
      asked.push(p)
      return { outcome: { outcome: 'selected', optionId: 'always' } }
    })
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    const r = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'write' }] })
    expect(r).toEqual({ stopReason: 'end_turn' })
    expect(made[0][0].confirms).toEqual([[true, true]])
    expect(asked[0].options.map((o: any) => o.optionId)).toEqual(['allow', 'always', 'deny'])
    const calls = updates.filter((u) => u.update.sessionUpdate === 'tool_call')
    expect(calls[0].update.status).toBe('pending')
    expect(calls[0].update.content[0]).toEqual({ type: 'diff', path: resolve(process.cwd(), 'a.txt'), oldText: 'old', newText: 'new' })
    expect(calls[0].update._meta).toEqual({ localcode: { dangerous: false, reason: 'writes a file' } })
    expect(asked[0].toolCall.toolCallId).toBe(calls[0].update.toolCallId)
    // The pending call came before the question was asked, and is finished after.
    const done = updates.filter((u) => u.update.sessionUpdate === 'tool_call_update' && u.update.status === 'completed')
    expect(done).toHaveLength(1)
    expect(done[0].update.rawOutput).toEqual({ output: 'wrote a.txt' })
  })

  it('cancel during permission', async () => {
    const { client, made } = setup([permissionScript])
    let asked!: () => void
    const wasAsked = new Promise<void>((r) => { asked = r })
    client.onRequest('session/request_permission', () => {
      asked()
      return new Promise(() => {})
    })
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    const prompt = client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'write' }] })
    await wasAsked
    client.notify('session/cancel', { sessionId: s.sessionId })
    expect(await prompt).toEqual({ stopReason: 'cancelled' })
    expect(made[0][0].aborts).toBe(1)
  })

  it('two sessions stay apart', async () => {
    const { client, updates } = setup(
      [{ steps: [['token', 'one'], ['token', ' first']] }],
      [{ steps: [['token', 'two'], ['token', ' second']] }],
    )
    const a: any = await client.request('session/new', { cwd: process.cwd() })
    const b: any = await client.request('session/new', { cwd: process.cwd() })
    await Promise.all([
      client.request('session/prompt', { sessionId: a.sessionId, prompt: [{ type: 'text', text: 'a' }] }),
      client.request('session/prompt', { sessionId: b.sessionId, prompt: [{ type: 'text', text: 'b' }] }),
    ])
    const textOf = (id: string) => updates
      .filter((u) => u.sessionId === id && u.update.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.update.content.text)
      .join('')
    expect(textOf(a.sessionId)).toBe('one first')
    expect(textOf(b.sessionId)).toBe('two second')
  })

  it('load replays', async () => {
    const first = setup([{ steps: [['token', 'Hello there']] }])
    const s: any = await first.client.request('session/new', { cwd: process.cwd() })
    await first.client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })

    const second = setup()
    expect(await second.client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd(), mcpServers: [] })).toEqual({})
    const user = second.updates.find((u) => u.update.sessionUpdate === 'user_message_chunk')
    const agent = second.updates.find((u) => u.update.sessionUpdate === 'agent_message_chunk')
    expect(user?.update.content).toEqual({ type: 'text', text: 'hi' })
    expect(agent?.update.content).toEqual({ type: 'text', text: 'Hello there' })
    expect(second.updates.every((u) => u.sessionId === s.sessionId)).toBe(true)

    const list: any = await second.client.request('_localcode/chats/list')
    expect(list.map((c: any) => c.id)).toContain(s.sessionId)
  })

  it('settings get/set', async () => {
    const { client } = setup()
    const got: any = await client.request('_localcode/settings/get')
    expect(got.groups).toContain('Interface')
    const set: any = await client.request('_localcode/settings/set', { id: 'animations', value: false })
    expect(set.settings.find((x: any) => x.id === 'animations')).toMatchObject({ kind: 'toggle', on: false, value: 'off' })
    await expect(client.request('_localcode/settings/set', { id: 'model', value: 'x' }))
      .rejects.toMatchObject({ code: -32602, message: 'Use _localcode/models/set' })
    await expect(client.request('_localcode/settings/set', { id: 'nope', value: 1 })).rejects.toMatchObject({ code: -32602 })
  })

  it('trusted folders can be listed and removed, not added', async () => {
    const a = resolve('/lc-trust-a'), b = resolve('/lc-trust-b')
    ConfigManager.getInstance().set({ trustedPaths: [a, b] })
    const { client } = setup()
    const entry = (v: any) => v.settings.find((x: any) => x.id === 'trusted')
    expect(entry(await client.request('_localcode/settings/get')).list).toEqual([a, b])
    const set: any = await client.request('_localcode/settings/set', { id: 'trusted', value: [b] })
    expect(entry(set).list).toEqual([b])
    for (const value of [[b, resolve('/other')], 'x', [1], null]) {
      await expect(client.request('_localcode/settings/set', { id: 'trusted', value }))
        .rejects.toMatchObject({ code: -32602, message: 'Trusted folders can only be removed here.' })
    }
    expect(entry(await client.request('_localcode/settings/get')).list).toEqual([b])
  })

  it('update check carries the release link', async () => {
    const fetchMock = vi.fn(async (url: any) => String(url).includes('api.github.com')
      ? new Response(JSON.stringify({ tag_name: 'localcode-agent-v99.0.0' }))
      : new Response('{}', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const { client } = setup()
      const info: any = await client.request('_localcode/update/check')
      expect(info.latestVersion).toBe('99.0.0')
      expect(info.releaseUrl).toBe('https://github.com/LocalCode-AI/LocalCode/releases/tag/localcode-agent-v99.0.0')
      fetchMock.mockImplementation(async (url: any) => String(url).includes('registry.npmjs.org')
        ? new Response(JSON.stringify({ version: '99.0.0' }))
        : new Response('{}', { status: 404 }))
      const fallback: any = await client.request('_localcode/update/check')
      expect(fallback.releaseUrl).toBe('https://github.com/LocalCode-AI/LocalCode/releases/latest')
    } finally { vi.unstubAllGlobals() }
  })

  it('unknown session', async () => {
    const { client } = setup()
    await expect(client.request('session/prompt', { sessionId: 'c_000000000000', prompt: [] }))
      .rejects.toMatchObject({ code: -32002 })
    await expect(client.request('session/load', { sessionId: 'c_000000000000', cwd: process.cwd() }))
      .rejects.toMatchObject({ code: -32002 })
  })

  it('slash commands run in the server', async () => {
    const { client, updates, made } = setup()
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    const r = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/undo' }] })
    expect(r).toEqual({ stopReason: 'end_turn' })
    expect(made[0]).toHaveLength(0)
    const msg = updates.find((u) => u.update.sessionUpdate === 'agent_message_chunk')
    expect(msg?.update.content.text).toMatch(/^Nothing to undo/)
  })

  it('throttles tool output and keeps the tail', async () => {
    const shell = { tool: 'run_shell', arguments: { command: 'ls' } }
    const { client, updates, made } = setup([{
      steps: [
        ['tool_call', { toolCall: shell }],
        ['tool_output', { toolCall: shell, chunk: 'a' }],
        ['tool_output', { toolCall: shell, chunk: 'b' }],
        ['tool_output', { toolCall: shell, chunk: 'c' }],
        ['hang'],
        ['tool_result', { toolCall: shell, result: { success: false, output: '', error: 'boom' } }],
      ],
    }])
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    const prompt = client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'run' }] })
    await new Promise((r) => setTimeout(r, 150))
    const outputs = updates.filter((u) => u.update.sessionUpdate === 'tool_call_update' && !u.update.status)
    // The first chunk goes out at once, the rest together after 100 ms.
    expect(outputs.map((u) => u.update.content[0].content.text)).toEqual(['a', 'abc'])
    made[0][0].release()
    await prompt
    const last = updates.filter((u) => u.update.sessionUpdate === 'tool_call_update').at(-1)!
    expect(last.update).toMatchObject({ status: 'failed', rawOutput: { error: 'boom' } })
  })

  it('a new file has no old text', async () => {
    const created = { tool: 'write_file', arguments: { path: 'new.txt', content: 'hello' } }
    const { client, updates } = setup([{
      steps: [
        ['confirm_required', { toolCall: created, reason: 'creates a file' }],
        ['wait'],
        ['tool_call', { toolCall: created }],
        ['tool_result', { toolCall: created, result: {
          success: true, output: 'Written',
          meta: { diffPath: 'new.txt', diffOld: [], diffNew: ['hello'], diffIsNew: true },
        } }],
      ],
      done: { response: 'ok' },
    }])
    client.onRequest('session/request_permission', () => ({ outcome: { outcome: 'selected', optionId: 'allow' } }))
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'make it' }] })
    const want = { type: 'diff', path: resolve(process.cwd(), 'new.txt'), oldText: null, newText: 'hello' }
    expect(updates.find((u) => u.update.sessionUpdate === 'tool_call')!.update.content[0]).toEqual(want)
    expect(updates.find((u) => u.update.status === 'completed')!.update.content[0]).toEqual(want)
  })

  it('caps tool results', async () => {
    const shell = { tool: 'run_shell', arguments: { command: 'big' } }
    const big = 'x'.repeat(25_000) + 'END'
    const { client, updates } = setup([{
      steps: [['tool_call', { toolCall: shell }], ['tool_result', { toolCall: shell, result: { success: true, output: big } }]],
    }])
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'go' }] })
    const r = updates.find((u) => u.update.status === 'completed')!.update
    expect(r.content[0].content.text).toHaveLength(20_000)
    expect(r.content[0].content.text.endsWith('END')).toBe(true)
    expect(r.rawOutput.output).toHaveLength(20_000)
  })

  it('undo stays within its chat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-undo-'))
    const fileA = join(dir, 'a.txt')
    const fileB = join(dir, 'b.txt')
    writeFileSync(fileA, 'a old')
    writeFileSync(fileB, 'b old')
    const { client, updates } = setup()
    const a: any = await client.request('session/new', { cwd: dir })
    const b: any = await client.request('session/new', { cwd: dir })
    checkpoints.beginTask(a.sessionId)
    checkpoints.beginTask(b.sessionId)
    await checkpoints.record(fileA, a.sessionId)
    writeFileSync(fileA, 'a new')
    await checkpoints.record(fileB, b.sessionId)
    writeFileSync(fileB, 'b new')

    await expect(client.request('_localcode/undo', {})).rejects.toMatchObject({ code: -32602 })
    const undone: any = await client.request('_localcode/undo', { sessionId: a.sessionId, all: true })
    expect(undone).toEqual([{ path: fileA, action: 'restored' }])
    expect(readFileSync(fileA, 'utf8')).toBe('a old')
    expect(readFileSync(fileB, 'utf8')).toBe('b new')
    // A's slash command finds nothing left; B's own undo still works.
    await client.request('session/prompt', { sessionId: a.sessionId, prompt: [{ type: 'text', text: '/undo' }] })
    expect(readFileSync(fileB, 'utf8')).toBe('b new')
    const sayA = updates.filter((u) => u.sessionId === a.sessionId && u.update.sessionUpdate === 'agent_message_chunk')
    expect(sayA.at(-1)!.update.content.text).toMatch(/^Nothing to undo/)
    await client.request('session/prompt', { sessionId: b.sessionId, prompt: [{ type: 'text', text: '/undo' }] })
    expect(readFileSync(fileB, 'utf8')).toBe('b old')
  })

  it('runs are tagged with the chat id', async () => {
    const { client, made } = setup([{ steps: [['token', 'ok']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    expect(made[0][0].runs[0].owner).toBe(s.sessionId)
  })

  it('turns content blocks into attachments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-att-'))
    const linked = join(dir, 'linked.txt')
    writeFileSync(linked, 'linked text')
    const { client, made } = setup([{ steps: [['token', 'ok']] }])
    const s: any = await client.request('session/new', { cwd: dir })
    await client.request('session/prompt', {
      sessionId: s.sessionId,
      prompt: [
        { type: 'text', text: 'look' },
        { type: 'text', text: 'here' },
        { type: 'resource_link', uri: pathToFileURL(linked).href, name: 'linked.txt' },
        { type: 'resource', resource: { uri: pathToFileURL(join(dir, 'inline.ts')).href, text: 'const x = 1' } },
        { type: 'image', data: 'aGk=', mimeType: 'image/png' },
      ],
    })
    const run = made[0][0].runs[0]
    expect(run.instruction).toBe('look\nhere')
    expect(run.attachments.map((x) => [x.name, x.type, x.data])).toEqual([
      ['linked.txt', 'file', 'linked text'],
      ['inline.ts', 'file', 'const x = 1'],
      ['image', 'image', 'aGk='],
    ])
    expect(run.attachments[2].mimeType).toBe('image/png')
  })

  it('a cancel while attachments load cancels the prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-att-'))
    const linked = join(dir, 'linked.txt')
    writeFileSync(linked, 'linked text')
    const { client, made } = setup([{ steps: [['token', 'ok']] }])
    const s: any = await client.request('session/new', { cwd: dir })
    const prompt = client.request('session/prompt', {
      sessionId: s.sessionId,
      prompt: [{ type: 'text', text: 'go' }, { type: 'resource_link', uri: pathToFileURL(linked).href, name: 'linked.txt' }],
    })
    client.notify('session/cancel', { sessionId: s.sessionId })
    expect(await prompt).toEqual({ stopReason: 'cancelled' })
    expect(made[0]).toHaveLength(0)
  })

  it('an error ends the turn normally with an Error: message', async () => {
    const { client, updates } = setup([{ steps: [['error', 'server down']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    const r = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    expect(r).toEqual({ stopReason: 'end_turn' })
    const msg = updates.find((u) => u.update.sessionUpdate === 'agent_message_chunk')
    expect(msg?.update.content.text).toBe('Error: server down')
  })

  it('with notices declared, an error is an error notice with its code', async () => {
    const msg = ['Ollama is not reachable.', '', '  Switch provider: /config provider lmstudio'].join('\n')
    const { client, updates } = setup([{ steps: [['error', msg, 'provider_unreachable']] }])
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: { session: { notices: true } } })
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    const notices = updates.filter((u) => u.update.sessionUpdate === 'notice')
    expect(notices.map((u) => u.update)).toEqual([
      { sessionUpdate: 'notice', severity: 'error', title: 'Ollama is not reachable.', code: 'provider_unreachable' },
    ])
    expect(updates.some((u) => u.update.sessionUpdate === 'agent_message_chunk' && /Error/.test(u.update.content.text))).toBe(false)

    const second = setup()
    await second.client.request('initialize', { protocolVersion: 1, clientCapabilities: { session: { notices: true } } })
    await second.client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd() })
    expect(second.updates.filter((u) => u.update.sessionUpdate === 'notice').map((u) => u.update)).toEqual(notices.map((u) => u.update))
  })

  it('without notices, a coded error stays a text chunk', async () => {
    const { client, updates } = setup([{ steps: [['error', 'Ollama is not reachable.', 'provider_unreachable']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    expect(updates.some((u) => u.update.sessionUpdate === 'notice')).toBe(false)
    expect(updates.find((u) => u.update.sessionUpdate === 'agent_message_chunk')?.update.content.text).toBe('Error: Ollama is not reachable.')
  })

  it('rejects a relative cwd', async () => {
    const { client } = setup()
    await expect(client.request('session/new', { cwd: 'some/dir' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('session/load', { sessionId: 'c_000000000000', cwd: 'rel' })).rejects.toMatchObject({ code: -32602 })
  })

  it('models/set', async () => {
    const { client } = setup()
    const r: any = await client.request('_localcode/models/set', { model: 'model-a' })
    expect(r.current).toBe('model-a')
    expect(Array.isArray(r.models)).toBe(true)
    await client.request('_localcode/models/set', { model: 'model-p', mode: 'plan' })
    const llm = ConfigManager.getInstance().get().llm
    expect(llm.model).toBe('model-a')
    expect(llm.modeModels?.plan).toBe('model-p')
    await expect(client.request('_localcode/models/set', { model: 'x', mode: 'build' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/models/set', {})).rejects.toMatchObject({ code: -32602 })
  }, 15_000)

  it('chats/delete removes live and saved chats', async () => {
    const { client } = setup([{ steps: [['token', 'saved']] }])
    // A live chat with a save still pending (set_mode) must not come back.
    const live: any = await client.request('session/new', { cwd: process.cwd() })
    await client.request('session/set_mode', { sessionId: live.sessionId, modeId: 'debug' })
    expect(await client.request('_localcode/chats/delete', { id: live.sessionId })).toEqual({})
    await new Promise((r) => setTimeout(r, 700))
    expect(loadChat(live.sessionId)).toBeNull()
    await expect(client.request('session/prompt', { sessionId: live.sessionId, prompt: [] })).rejects.toMatchObject({ code: -32002 })

    // A chat only on disk.
    const first = setup([{ steps: [['token', 'saved']] }])
    const s: any = await first.client.request('session/new', { cwd: process.cwd() })
    await first.client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'keep me' }] })
    expect(loadChat(s.sessionId)).not.toBeNull()
    expect(await client.request('_localcode/chats/delete', { id: s.sessionId })).toEqual({})
    expect(loadChat(s.sessionId)).toBeNull()
    expect(existsSync(join(process.env.LOCALCODE_HOME!, '.localcode', 'chats', `${s.sessionId}.json`))).toBe(false)

    await expect(client.request('_localcode/chats/delete', { id: 'c_000000000000' })).rejects.toMatchObject({ code: -32002 })
  })

  it('chats/rename', async () => {
    const { client } = setup([{ steps: [['token', 'ok']] }])
    // Live and not saved yet: the title sticks once the first turn saves.
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    expect(await client.request('_localcode/chats/rename', { id: s.sessionId, title: 'Named' })).toEqual({})
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'first words' }] })
    expect(loadChat(s.sessionId)?.title).toBe('Named')

    // Saved: renamed on disk.
    await client.request('_localcode/chats/rename', { id: s.sessionId, title: 'Again' })
    expect(loadChat(s.sessionId)?.title).toBe('Again')
    const list: any = await client.request('_localcode/chats/list')
    expect(list.find((c: any) => c.id === s.sessionId).title).toBe('Again')

    await expect(client.request('_localcode/chats/rename', { id: 'c_000000000000', title: 'x' })).rejects.toMatchObject({ code: -32002 })
  })

  it('shutdown stops and saves every chat, once', async () => {
    const { client, server } = setup([{ steps: [['token', 'half'], ['hang']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    const prompt = client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'long job' }] })
    await tick()
    server.shutdown()
    server.shutdown()
    expect(await prompt).toEqual({ stopReason: 'cancelled' })
    const saved = loadChat(s.sessionId)!
    expect(saved.transcript[0]).toMatchObject({ kind: 'user', text: 'long job' })
    expect(saved.transcript.filter((e) => e.kind === 'done')).toEqual([expect.objectContaining({ stopReason: 'cancelled' })])
  })

  it('skips a bad file URI with a notice', async () => {
    const { client, updates, made } = setup([{ steps: [['token', 'ok']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    const r = await client.request('session/prompt', {
      sessionId: s.sessionId,
      prompt: [
        { type: 'text', text: 'look' },
        { type: 'resource_link', uri: 'file:///a%2Fb', name: 'broken' },
        { type: 'resource', resource: { uri: 'file:///c%2Fd.ts', text: 'inline' } },
      ],
    })
    expect(r).toEqual({ stopReason: 'end_turn' })
    expect(made[0][0].runs[0].attachments.map((a) => [a.name, a.data])).toEqual([['c%2Fd.ts', 'inline']])
    expect(textOf(updates, 'agent_thought_chunk')).toEqual(['Skipped broken: not a valid file URI.'])
  })

  it('attaches embedded image blobs and skips other binary files', async () => {
    const { client, updates, made } = setup([{ steps: [['token', 'ok']] }])
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: { session: { notices: true } } })
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    await client.request('session/prompt', {
      sessionId: s.sessionId,
      prompt: [
        { type: 'text', text: 'see' },
        { type: 'resource', resource: { uri: 'file:///shot.png', blob: 'aGk=', mimeType: 'image/png' } },
        { type: 'resource', resource: { uri: 'file:///app.zip', blob: 'UEs=', mimeType: 'application/zip' } },
      ],
    })
    const run = made[0][0].runs[0]
    expect(run.attachments.map((a) => [a.name, a.type, a.data, a.mimeType])).toEqual([['shot.png', 'image', 'aGk=', 'image/png']])
    const notice = updates.find((u) => u.update.sessionUpdate === 'notice')
    expect(notice?.update.title).toBe('Skipped app.zip: binary files cannot be attached.')
  })

  it('titles tools relative to the session folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-title-'))
    const read = { tool: 'read_file', arguments: { path: join(dir, 'src', 'a.ts') } }
    const { client, updates } = setup([{
      steps: [['tool_call', { toolCall: read }], ['tool_result', { toolCall: read, result: { success: true, output: 'x' } }]],
    }])
    const s: any = await client.request('session/new', { cwd: dir })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'read' }] })
    expect(updates.find((u) => u.update.sessionUpdate === 'tool_call')!.update.title).toBe('read src/a.ts')
  })

  it('load replays the last usage only and fails calls a dead turn left open', async () => {
    const id = 'c_replayreplay'
    const shell = { tool: 'run_shell', arguments: { command: 'ls' } }
    saveChat({
      version: 1, id, title: 't', cwd: process.cwd(), mode: 'build', createdAt: 1, updatedAt: 1, history: [],
      transcript: [
        { kind: 'user', text: 'one' }, { kind: 'usage', contextTokens: 100 }, { kind: 'done', stopReason: 'end_turn', response: '' },
        { kind: 'user', text: 'two' }, { kind: 'usage', contextTokens: 200 },
        { kind: 'tool_call', id: 't1', tool: shell.tool, args: shell.arguments },
      ],
    })
    const { client, updates } = setup()
    await client.request('session/load', { sessionId: id, cwd: process.cwd() })
    // The context size is asked of the model server first.
    await vi.waitFor(() => expect(kinds(updates)).toContain('usage_update'), { timeout: 10_000 })
    await tick()
    const usage = updates.filter((u) => u.update.sessionUpdate === 'usage_update')
    expect(usage.map((u) => u.update.used)).toEqual([200])
    const t1 = updates.filter((u) => u.update.toolCallId === 't1')
    expect(t1.map((u) => u.update.status)).toEqual(['in_progress', 'failed'])
  })

  it('deleting a chat mid-tool fails its open call', async () => {
    const shell = { tool: 'run_shell', arguments: { command: 'sleep' } }
    const { client, updates } = setup([{ steps: [['tool_call', { toolCall: shell }], ['hang']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    const prompt = client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await vi.waitFor(() => expect(updates.some((u) => u.update.sessionUpdate === 'tool_call')).toBe(true))
    await client.request('_localcode/chats/delete', { id: s.sessionId })
    expect(await prompt).toEqual({ stopReason: 'cancelled' })
    const last = updates.filter((u) => u.update.toolCallId).at(-1)!
    expect(last.update).toMatchObject({ sessionUpdate: 'tool_call_update', status: 'failed' })
  })

  it('slash commands are kept for session/load; /review shows as itself', async () => {
    const first = setup([{ steps: [['token', 'reviewed']] }])
    const s: any = await first.client.request('session/new', { cwd: process.cwd() })
    await first.client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/undo' }] })
    await first.client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/review' }] })
    expect(first.made[0][0].runs[0].instruction).toBe(REVIEW_PROMPT)
    const saved = loadChat(s.sessionId)!
    expect(saved.title).toBe('Review uncommitted changes')

    const second = setup()
    await second.client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd() })
    expect(textOf(second.updates, 'user_message_chunk')).toEqual(['/undo', '/review'])
    const agent = textOf(second.updates, 'agent_message_chunk')
    expect(agent[0]).toMatch(/^Nothing to undo/)
    expect(agent[1]).toBe('reviewed')
  })

  it('a write_file prompt for an existing file without a preview shows no diff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-perm-'))
    writeFileSync(join(dir, 'old.txt'), 'there')
    const write = (path: string) => ({ tool: 'write_file', arguments: { path, content: 'hello' } })
    const script = (path: string): FakeScript => ({
      steps: [['confirm_required', { toolCall: write(path), reason: 'writes' }], ['wait']],
      done: { response: 'ok' },
    })
    const { client, updates } = setup([script('old.txt'), script('fresh.txt')])
    client.onRequest('session/request_permission', () => ({ outcome: { outcome: 'selected', optionId: 'deny' } }))
    const s: any = await client.request('session/new', { cwd: dir })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'a' }] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'b' }] })
    const calls = updates.filter((u) => u.update.sessionUpdate === 'tool_call')
    expect(calls[0].update.content).toBeUndefined()
    expect(calls[1].update.content[0]).toEqual({ type: 'diff', path: join(dir, 'fresh.txt'), oldText: null, newText: 'hello' })
  })

  it('acp session/new kind chat', async () => {
    const home = process.env.LOCALCODE_HOME!
    const skillDir = join(home, '.localcode', 'skills', 'chat-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: chat-skill\ndescription: For chats.\n---\nBody.\n')
    const proj = mkdtempSync(join(tmpdir(), 'lc-acp-chatproj-'))
    ConfigManager.getInstance().trustPath(proj)
    const projSkill = join(proj, '.localcode', 'skills', 'proj-only')
    mkdirSync(projSkill, { recursive: true })
    writeFileSync(join(projSkill, 'SKILL.md'), '---\nname: proj-only\ndescription: Project.\n---\nBody.\n')
    try {
      const { client, updates, made } = setup([{ steps: [['token', 'hello']] }])
      // No cwd: a chat has no folder, and one given is ignored.
      const s: any = await client.request('session/new', { mcpServers: [], _meta: { localcode: { kind: 'chat' } } })
      // A chat offers no mode to pick.
      expect(s.modes).toEqual({ currentModeId: 'build', availableModes: [{ id: 'build', name: 'Build' }] })
      const t: any = await client.request('session/new', { cwd: proj, _meta: { localcode: { kind: 'chat' } } })
      await tick()
      const cmds = (id: string) => updates.find((u) => u.sessionId === id && u.update.sessionUpdate === 'available_commands_update')!.update.availableCommands
      // A chat has no folder: nothing that works on one.
      expect(CHAT_BUILTIN).toEqual(expect.arrayContaining(['compact', 'context']))
      for (const n of ['undo', 'review', 'init', 'remember']) expect(CHAT_BUILTIN).not.toContain(n)
      expect(cmds(s.sessionId).map((c: any) => c.name)).toEqual([...CHAT_BUILTIN, 'chat-skill'])
      expect(cmds(t.sessionId).map((c: any) => c.name)).toEqual([...CHAT_BUILTIN, 'chat-skill'])

      await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
      const scratch = join(home, '.localcode', 'scratch')
      expect(made[0][0].runs[0].cwd).toBe(scratch)

      // The modes stay put, and project commands are not run.
      await expect(client.request('session/set_mode', { sessionId: s.sessionId, modeId: 'plan' })).rejects.toMatchObject({ code: -32602 })
      for (const cmd of ['/init', '/review']) {
        expect(await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: cmd }] })).toEqual({ stopReason: 'end_turn' })
      }
      expect(made[0]).toHaveLength(1)
      expect(existsSync(join(scratch, 'LOCALCODE.md'))).toBe(false)
      expect(textOf(updates.filter((u) => u.sessionId === s.sessionId), 'agent_message_chunk').slice(-2))
        .toEqual(['Not available in a chat. Open a project in Code to work with files.', 'Not available in a chat. Open a project in Code to work with files.'])

      // session/load restores the kind, without a cwd.
      const second = setup([{ steps: [['token', 'again']] }])
      expect(await second.client.request('session/load', { sessionId: s.sessionId, mcpServers: [] })).toEqual({})
      await second.client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'more' }] })
      expect(second.made[0][0].runs[0].cwd).toBe(scratch)
      const loadedCmds = second.updates.find((u) => u.update.sessionUpdate === 'available_commands_update')!.update.availableCommands
      expect(loadedCmds.map((c: any) => c.name)).toEqual([...CHAT_BUILTIN, 'chat-skill'])

      // A code chat still needs its folder, and an unknown kind is refused.
      await expect(client.request('session/new', { _meta: { localcode: { kind: 'code' } } })).rejects.toMatchObject({ code: -32602 })
      await expect(client.request('session/new', { cwd: proj, _meta: { localcode: { kind: 'robot' } } })).rejects.toMatchObject({ code: -32602 })
    } finally {
      rmSync(skillDir, { recursive: true, force: true })
    }
  })

  it('a chat tool call names no location, so the scratch folder never reaches the client', async () => {
    const call = { tool: 'read_file', arguments: { path: '.env' } }
    const { client, updates } = setup([{ steps: [
      ['tool_call', { toolCall: call }],
      ['tool_result', { toolCall: call, result: { success: false, output: '', error: 'Not available in a chat.' } }],
    ], done: { response: 'no' } }])
    const s: any = await client.request('session/new', { _meta: { localcode: { kind: 'chat' } } })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'read my .env' }] })
    const shown = updates.find((u) => u.update.sessionUpdate === 'tool_call')!.update
    expect(shown.locations).toBeUndefined()
    expect(JSON.stringify(updates)).not.toContain('scratch')
  })

  it('chats/list returns kind', async () => {
    const { client } = setup([{ steps: [['token', 'a']] }], [{ steps: [['token', 'b']] }])
    const chat: any = await client.request('session/new', { _meta: { localcode: { kind: 'chat' } } })
    const code: any = await client.request('session/new', { cwd: process.cwd() })
    await client.request('session/prompt', { sessionId: chat.sessionId, prompt: [{ type: 'text', text: 'question' }] })
    await client.request('session/prompt', { sessionId: code.sessionId, prompt: [{ type: 'text', text: 'task' }] })
    const list: any[] = await client.request('_localcode/chats/list')
    expect(list.find((c) => c.id === chat.sessionId)).toMatchObject({ kind: 'chat', cwd: '' })
    expect(list.find((c) => c.id === code.sessionId)).toMatchObject({ kind: 'code', cwd: process.cwd() })
  })

  it('set_mode answers and reports the mode', async () => {
    const { client, updates } = setup()
    const s: any = await client.request('session/new', { cwd: process.cwd() })
    expect(await client.request('session/set_mode', { sessionId: s.sessionId, modeId: 'plan' })).toEqual({})
    await tick()
    expect(updates.some((u) => u.update.sessionUpdate === 'current_mode_update' && u.update.currentModeId === 'plan')).toBe(true)
  })
})
