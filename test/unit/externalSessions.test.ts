// Terminal sessions of Claude Code (~/.claude/projects/*/<uuid>.jsonl) and Codex
// (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl): listed for the desktop app and
// opened as agent chats.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-ext-'))
const { inFolder, listExternalSessions, readExternalSession } = await import('../../src/acp/externalSessions')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { Presence } = await import('../../src/hub/presence')

const CLAUDE_ID = '11111111-2222-4333-8444-555555555555'
const CODEX_ID = '66666666-7777-4888-9999-aaaaaaaaaaaa'
const firstHome = process.env.LOCALCODE_HOME
let claudeDir = '', codexDir = '', cwd = ''

const line = (o: unknown) => JSON.stringify(o)
function claudeFile(updates: unknown[], id = CLAUDE_ID) {
  const dir = join(claudeDir, 'projects', 'C--work-shop')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id}.jsonl`)
  writeFileSync(file, updates.map(line).join('\n') + '\n')
  return file
}

const claudeLines = () => [
  { type: 'permission-mode', permissionMode: 'default', sessionId: CLAUDE_ID },
  { type: 'user', isMeta: true, cwd, sessionId: CLAUDE_ID, message: { role: 'user', content: '<command-name>/clear</command-name>' } },
  { type: 'user', cwd, sessionId: CLAUDE_ID, message: { role: 'user', content: 'Make the checkout page faster please' } },
  { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Profile first.' }, { type: 'text', text: 'Let me look.' }] } },
  { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Edit', input: { file_path: `${cwd}/a.ts`, old_string: 'slow()', new_string: 'fast()' } }] } },
  { type: 'user', cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Edited a.ts' }] } },
  { type: 'assistant', isSidechain: true, cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'SIDECHAIN' }] } },
  { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'npm test' } }] } },
  { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'Done, it is faster.' }] } },
  { type: 'ai-title', aiTitle: 'Speed up checkout', sessionId: CLAUDE_ID },
]

function codexFile() {
  const dir = join(codexDir, 'sessions', '2026', '12', '01')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`), [
    { type: 'session_meta', payload: { id: CODEX_ID, cwd, timestamp: '2026-12-01T10:00:00Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add rate limiting to login' }] } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Token bucket.' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["rg","login"]}', call_id: 'call_1' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: '{"output":"src/login.ts"}' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Added it.' }] } },
  ].map(line).join('\n') + '\n')
}

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-ext-'))
  claudeDir = mkdtempSync(join(tmpdir(), 'lc-ext-claude-'))
  codexDir = mkdtempSync(join(tmpdir(), 'lc-ext-codex-'))
  cwd = mkdtempSync(join(tmpdir(), 'lc-ext-work-'))
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  process.env.CODEX_HOME = codexDir
})
afterEach(() => {
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  process.env.LOCALCODE_HOME = firstHome
})

describe('terminal sessions', () => {
  it('lists Claude Code and Codex sessions with folder, title and whether they are live', () => {
    const file = claudeFile(claudeLines())
    codexFile()
    const old = (Date.now() - 3600_000) / 1000
    utimesSync(file, old, old)
    const list = listExternalSessions()
    expect(list.map((s) => [s.agent, s.sessionId, s.title, s.cwd, s.live, s.source])).toEqual([
      ['codex', CODEX_ID, 'Add rate limiting to login', cwd, true, 'terminal'],
      ['claude', CLAUDE_ID, 'Speed up checkout', cwd, false, 'terminal'],
    ])
  })

  it('lists every session the agent still keeps, however old', () => {
    const file = claudeFile(claudeLines())
    const years = (Date.now() - 400 * 24 * 3600_000) / 1000
    utimesSync(file, years, years)
    expect(listExternalSessions().map((s) => s.sessionId)).toEqual([CLAUDE_ID])
  })

  it('knows the sessions of the Claude desktop app: its title, and that it ran there', () => {
    claudeFile(claudeLines().map((o: any) => (o.type === 'user' || o.type === 'assistant' ? { ...o, entrypoint: 'claude-desktop' } : o)))
    const appData = mkdtempSync(join(tmpdir(), 'lc-ext-appdata-'))
    const dir = join(appData, 'Claude-Data', 'claude_profile', 'claude-code-sessions', 'account', 'org')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'local_abc.json'), JSON.stringify({ sessionId: 'local_abc', cliSessionId: CLAUDE_ID, title: 'Checkout, renamed in the app' }))
    const saved = process.env.LOCALAPPDATA
    process.env.LOCALAPPDATA = appData
    try {
      expect(listExternalSessions()[0]).toMatchObject({ sessionId: CLAUDE_ID, title: 'Checkout, renamed in the app', source: 'desktop' })
    } finally {
      if (saved === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = saved
    }
  })

  it('titles a Claude session by its first typed prompt when it has no title, and skips one without', () => {
    claudeFile(claudeLines().filter((o: any) => o.type !== 'ai-title'))
    claudeFile([{ type: 'user', isMeta: true, cwd, message: { role: 'user', content: 'meta only' } }], '99999999-2222-4333-8444-555555555555')
    expect(listExternalSessions().map((s) => s.title)).toEqual(['Make the checkout page faster please'])
  })

  it('turns a Claude transcript into updates: prompts, thinking, answers, diffs and results, no sidechains', async () => {
    const file = claudeFile(claudeLines())
    const old = (Date.now() - 3600_000) / 1000
    utimesSync(file, old, old)
    const r = (await readExternalSession('claude', CLAUDE_ID))!
    const u = r.updates
    expect(u.map((x) => x.sessionUpdate)).toEqual([
      'user_message_chunk', 'agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update', 'tool_call', 'agent_message_chunk',
    ])
    // A path in the session's folder shows as the project sees it.
    expect(u[3]).toMatchObject({ title: 'Edit a.ts', kind: 'edit', content: [{ type: 'diff', oldText: 'slow()', newText: 'fast()' }] })
    expect(u[4]).toMatchObject({ toolCallId: 'toolu_1', status: 'completed' })
    // A call that never got its result ended with the session.
    expect(u[5]).toMatchObject({ title: 'Bash npm test', status: 'failed' })
    expect(JSON.stringify(u)).not.toContain('SIDECHAIN')
    expect(JSON.stringify(u)).not.toContain('/clear')
  })

  it("hangs a subagent's own steps under the call that started it, as LocalCode's own subagents", async () => {
    const file = claudeFile([
      { type: 'user', cwd, sessionId: CLAUDE_ID, message: { role: 'user', content: 'Find the parser' } },
      { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { subagent_type: 'Explore', description: 'Find it' } }] } },
      { type: 'user', cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'It is in src/parse.ts' }] } },
      { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'Found it.' }] } },
    ])
    const sub = join(file.replace(/\.jsonl$/, ''), 'subagents')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'Explore', toolUseId: 'toolu_agent' }))
    writeFileSync(join(sub, 'agent-a1.jsonl'), [
      { type: 'user', isSidechain: true, agentId: 'a1', message: { role: 'user', content: 'Find the parser' } },
      { type: 'assistant', isSidechain: true, agentId: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'SUBAGENT TALK' }, { type: 'tool_use', id: 'toolu_s1', name: 'Grep', input: { pattern: 'parse' } }] } },
      { type: 'user', isSidechain: true, agentId: 'a1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'src/parse.ts' }] } },
    ].map(line).join('\n') + '\n')
    // A meta file for a call that is not in the session adds nothing.
    writeFileSync(join(sub, 'agent-b2.meta.json'), JSON.stringify({ agentType: 'Plan', toolUseId: 'toolu_gone' }))
    const old = (Date.now() - 3600_000) / 1000
    utimesSync(file, old, old)
    const u = (await readExternalSession('claude', CLAUDE_ID))!.updates
    expect(u.map((x) => [x.sessionUpdate, x.toolCallId ?? null])).toEqual([
      ['user_message_chunk', null], ['tool_call', 'toolu_agent'], ['tool_call', 'toolu_s1'], ['tool_call_update', 'toolu_s1'],
      ['tool_call_update', 'toolu_agent'], ['agent_message_chunk', null],
    ])
    expect(u[1]._meta).toEqual({ localcode: { subagent: 'Explore' } })
    expect(u[2]._meta).toEqual({ localcode: { parent: 'toolu_agent', subagent: 'Explore' } })
    expect(u[3]).toMatchObject({ status: 'completed', _meta: { localcode: { parent: 'toolu_agent' } } })
    expect(JSON.stringify(u)).not.toContain('SUBAGENT TALK')
  })

  it('leaves a call open in a session still open in a terminal: it may be running', async () => {
    claudeFile(claudeLines())
    const u = (await readExternalSession('claude', CLAUDE_ID))!.updates
    expect(u.find((x) => x.title === 'Bash npm test')).toMatchObject({ status: 'in_progress' })
  })

  it('turns a Codex rollout into updates', async () => {
    codexFile()
    const u = (await readExternalSession('codex', CODEX_ID))!.updates
    expect(u.map((x) => x.sessionUpdate)).toEqual(['user_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk'])
    expect(u[2]).toMatchObject({ title: 'shell rg login', kind: 'execute' })
    expect((u[3] as any).content[0].content.text).toBe('src/login.ts')
  })

  it('shows paths relative to the session folder, with any slashes and any case on Windows', () => {
    expect(inFolder('C:\\work\\shop\\src\\a.ts', 'C:/Work/Shop')).toBe('src/a.ts')
    expect(inFolder('/home/me/app/src/b.ts', '/home/me/app')).toBe('src/b.ts')
    expect(inFolder('/etc/hosts', '/home/me/app')).toBe('/etc/hosts')
    expect(inFolder('/home/me/application/x', '/home/me/app')).toBe('/home/me/application/x')
  })

  it('never reads a file outside the agents\' folders', async () => {
    expect(await readExternalSession('claude', '../../etc/passwd')).toBeNull()
  })
})

describe('opening one as a chat', () => {
  function app() {
    const presence = new Presence({ enabled: () => false })
    const toServer = new PassThrough(), toClient = new PassThrough()
    const server = startAcpServer(toServer, toClient, { presence })
    const peer = new RpcPeer(toClient, toServer)
    const updates: any[] = []
    peer.onNotification('session/update', (u: any) => updates.push(u))
    return { peer, updates, server }
  }

  it('opens it once: the chat replays the transcript, the list points at it, and a newer transcript replaces an untouched copy', async () => {
    claudeFile(claudeLines())
    const a = app()
    const chat: any = await a.peer.request('_localcode/agents/open', { agent: 'claude', sessionId: CLAUDE_ID })
    expect(chat).toMatchObject({ agent: 'claude', title: 'Speed up checkout', cwd })
    const list: any[] = await a.peer.request('_localcode/agents/sessions')
    expect(list.find((s) => s.sessionId === CLAUDE_ID).chatId).toBe(chat.id)
    expect((await a.peer.request<any[]>('_localcode/chats/list')).some((c) => c.id === chat.id)).toBe(true)

    // The terminal session went on: opening it again shows the newer transcript in the same chat.
    claudeFile([...claudeLines(), { type: 'user', cwd, message: { role: 'user', content: 'One more thing' } }])
    const again: any = await a.peer.request('_localcode/agents/open', { agent: 'claude', sessionId: CLAUDE_ID })
    expect(again.id).toBe(chat.id)
    await a.peer.request('session/load', { sessionId: chat.id, cwd, mcpServers: [] })
    const typed = a.updates.filter((u) => u.sessionId === chat.id && u.update.sessionUpdate === 'user_message_chunk').map((u) => u.update.content.text)
    expect(typed).toEqual(['Make the checkout page faster please', 'One more thing'])
    a.server.shutdown()
  })

  it('says when the session is gone', async () => {
    const a = app()
    await expect(a.peer.request('_localcode/agents/open', { agent: 'claude', sessionId: CLAUDE_ID })).rejects.toMatchObject({ message: 'That session is gone.' })
    a.server.shutdown()
  })
})
