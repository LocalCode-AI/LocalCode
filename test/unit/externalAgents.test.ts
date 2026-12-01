// Terminal sessions of Gemini CLI (~/.gemini/tmp/<project>/chats/session-*.json[l]) and opencode
// (its SQLite database ~/.local/share/opencode/opencode.db, or its older JSON storage), and
// following a session that is still open in a terminal while it goes on there.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { createRequire } from 'module'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-extag-'))
const ext = await import('../../src/acp/externalSessions')
const { listExternalSessions, readExternalSession, newUpdates, followTiming, geminiRecord } = ext
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { Presence } = await import('../../src/hub/presence')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { stopAllForeign } = await import('../../src/hub/foreign')
const sqlite: any = (() => { try { return createRequire(import.meta.url)('node:sqlite') } catch { return null } })()

const FIXTURE = join(__dirname, '..', 'fixtures', 'fake-acp-agent.mjs')
const FAKE = { command: process.execPath, args: [FIXTURE] }
const GEM_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555'
const OC_A = 'ses_AAAAAAAAAAAAAAAAAAAAAAAAAA'
const OC_B = 'ses_BBBBBBBBBBBBBBBBBBBBBBBBBB'
const firstHome = process.env.LOCALCODE_HOME
const saved = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME }
const timing = { ...followTiming }
let home = '', cwd = '', claudeDir = ''

const line = (o: unknown) => JSON.stringify(o)
const until = async (pred: () => boolean, ms = 5000) => {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ago = (ms: number) => (Date.now() - ms) / 1000

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lc-extag-'))
  process.env.LOCALCODE_HOME = home
  cwd = mkdtempSync(join(tmpdir(), 'lc-extag-work-')).replace(/\\/g, '/')
  claudeDir = mkdtempSync(join(tmpdir(), 'lc-extag-claude-'))
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  process.env.CODEX_HOME = join(home, '.codex')
  delete process.env.XDG_DATA_HOME
  delete process.env.GEMINI_CLI_HOME
  ConfigManager.getInstance().set({ agents: { commands: { claude: FAKE } }, hub: { enabled: false } })
})
afterEach(async () => {
  await stopAllForeign()
  Object.assign(followTiming, timing)
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  process.env.LOCALCODE_HOME = firstHome
})

// ── Gemini CLI fixtures ──────────────────────────────────────────────────────

const geminiLines = () => [
  { sessionId: GEM_ID, projectHash: 'h', startTime: '2026-12-01T10:00:00Z', lastUpdated: '2026-12-01T10:00:00Z', kind: 'main' },
  // What the model got (the file's content pasted in) and what the user typed.
  { id: 'm1', timestamp: 't', type: 'user', content: [{ text: 'Add dark mode to\n--- Content from referenced files ---\nSECRET FILE BODY' }], displayContent: [{ text: 'Add dark mode to @src/theme.ts' }] },
  { id: 'm2', timestamp: 't', type: 'gemini', content: 'I will look first.', thoughts: [{ subject: 'Plan', description: 'Read the theme.' }] },
  // The same message again, now with its tool calls: it replaces the first one.
  {
    id: 'm2', timestamp: 't', type: 'gemini', content: 'I will look first.', thoughts: [{ subject: 'Plan', description: 'Read the theme.' }],
    toolCalls: [
      { id: 'read-1', name: 'read_file', args: { absolute_path: `${cwd}/src/theme.ts` }, status: 'success', result: [{ functionResponse: { id: 'read-1', name: 'read_file', response: { output: 'export const theme = {}' } } }] },
      { id: 'edit-1', name: 'replace', args: { file_path: `${cwd}/src/theme.ts`, old_string: 'light', new_string: 'dark' }, status: 'error', resultDisplay: 'No match' },
    ],
  },
  { id: 'm3', timestamp: 't', type: 'info', content: 'Model switched' },
  { id: 'm4', timestamp: 't', type: 'user', content: 'scrap that' },
  { id: 'm5', timestamp: 't', type: 'gemini', content: 'Scrapped.' },
  { $rewindTo: 'm4' },
  { id: 'm6', timestamp: 't', type: 'gemini', content: 'Dark mode is in.' },
  { $set: { summary: 'Dark mode for the theme', lastUpdated: '2026-12-01T10:05:00Z' } },
]

function geminiProject(name = 'shop', root: string | null = cwd) {
  const dir = join(home, '.gemini', 'tmp', name)
  mkdirSync(join(dir, 'chats'), { recursive: true })
  if (root !== null) writeFileSync(join(dir, '.project_root'), root)
  return dir
}
function geminiChat(lines: unknown[], file = 'session-2026-12-01T10-00-aaaaaaaa.jsonl', dir = geminiProject()) {
  const path = join(dir, 'chats', file)
  writeFileSync(path, lines.map(line).join('\n') + '\n')
  return path
}

// ── opencode fixtures ────────────────────────────────────────────────────────

const ocDir = () => join(home, '.local', 'share', 'opencode')
const ocDbFile = () => join(ocDir(), 'opencode.db')

function ocCreate() {
  mkdirSync(ocDir(), { recursive: true })
  const db = new sqlite.DatabaseSync(ocDbFile())
  db.exec('PRAGMA journal_mode=WAL')
  db.exec(`
    CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL,
      title text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer);
    CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  `)
  return db
}
function ocSession(db: any, id: string, title: string, updated: number, extra: { parent?: string; archived?: number } = {}) {
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'p1', extra.parent ?? null, 'slug', cwd, title, '1.18.18', updated, updated, extra.archived ?? null)
}
let partSeq = 0
function ocMessage(db: any, session: string, id: string, role: string, parts: any[], t = 1) {
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(id, session, t, t, JSON.stringify({ id, sessionID: session, role, time: { created: t } }))
  for (const p of parts) {
    const pid = `prt_${String(++partSeq).padStart(12, '0')}`
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run(pid, id, session, t, t, JSON.stringify({ id: pid, messageID: id, sessionID: session, ...p }))
  }
}
function ocFill(db: any, now = Date.now()) {
  ocSession(db, OC_A, 'Fix the build', now)
  ocSession(db, OC_B, 'New session - 2026-11-01T10:00:00.000Z', now - 3600_000)
  ocSession(db, 'ses_CCCCCCCCCCCCCCCCCCCCCCCCCC', 'A subagent', now, { parent: OC_A })
  ocSession(db, 'ses_DDDDDDDDDDDDDDDDDDDDDDDDDD', 'Archived one', now, { archived: now })
  ocMessage(db, OC_A, 'msg_000000000001', 'user', [{ type: 'text', text: 'Fix the build please' }], 1)
  ocMessage(db, OC_A, 'msg_000000000002', 'assistant', [
    { type: 'step-start' },
    { type: 'reasoning', text: 'Check tsc first.' },
    { type: 'text', text: 'Looking.' },
    { type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed', input: { command: 'npm run build' }, output: 'ok', title: 'npm run build' } },
    { type: 'tool', tool: 'edit', callID: 'call_2', state: { status: 'completed', input: { filePath: `${cwd}/src/a.ts`, oldString: 'x', newString: 'y' }, output: 'Edit applied' } },
    { type: 'tool', tool: 'read', callID: 'call_3', state: { status: 'error', input: { filePath: '/etc/hosts' }, error: 'denied' } },
    { type: 'tool', tool: 'glob', callID: 'call_4', state: { status: 'pending', input: {} } },
    { type: 'text', text: 'Fixed.' },
    { type: 'step-finish', reason: 'stop' },
  ], 2)
  ocMessage(db, OC_B, 'msg_000000000003', 'user', [{ type: 'text', text: 'Called the Read tool with a file', synthetic: true }, { type: 'text', text: 'Why is CI red?' }], 3)
}

function app() {
  const presence = new Presence({ enabled: () => false })
  const toServer = new PassThrough(), toClient = new PassThrough()
  const server = startAcpServer(toServer, toClient, { presence })
  const peer = new RpcPeer(toClient, toServer)
  const updates: any[] = []
  const following: any[] = []
  peer.onNotification('session/update', (u: any) => updates.push(u))
  peer.onNotification('_localcode/agents/following', (f: any) => following.push(f))
  const of = (id: string) => updates.filter((u) => u.sessionId === id).map((u) => u.update)
  return { peer, updates, following, server, of }
}

// ── Gemini CLI ───────────────────────────────────────────────────────────────

describe('Gemini CLI sessions', () => {
  it('lists one with its folder, its summary as title, and whether it is live', () => {
    geminiChat(geminiLines())
    expect(listExternalSessions().filter((s) => s.agent === 'gemini')).toEqual([
      { agent: 'gemini', sessionId: GEM_ID, title: 'Dark mode for the theme', cwd, updatedAt: expect.any(Number), live: true, source: 'terminal' },
    ])
  })

  it('reads an older single JSON session, finds its folder in the registry, and titles it by the first prompt', () => {
    const dir = geminiProject('6c9f0a', null)
    writeFileSync(join(home, '.gemini', 'projects.json'), JSON.stringify({ projects: { [cwd]: '6c9f0a' } }))
    const path = geminiChat([], 'session-2025-06-01T09-00-aaaaaaaa.json', dir)
    writeFileSync(path, JSON.stringify({ sessionId: GEM_ID, projectHash: 'h', startTime: 's', lastUpdated: 'l', messages: [{ id: 'u', type: 'user', content: 'Write a README for the CLI' }] }, null, 2))
    utimesSync(path, ago(3600_000), ago(3600_000))
    expect(listExternalSessions().find((s) => s.agent === 'gemini')).toMatchObject({ title: 'Write a README for the CLI', cwd, live: false })
  })

  it('skips subagent sessions, sessions without a folder and sessions with nothing typed', () => {
    geminiChat([{ ...geminiLines()[0], kind: 'subagent' }, geminiLines()[1]])
    const sub = join(geminiProject(), 'chats', GEM_ID)
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, 'abc.jsonl'), geminiLines().map(line).join('\n'))
    geminiChat(geminiLines(), 'session-2026-12-01T11-00-aaaaaaaa.jsonl', geminiProject('nofolder', null))
    geminiChat([geminiLines()[0], { id: 'x', type: 'info', content: 'hi' }], 'session-2026-12-01T12-00-aaaaaaaa.jsonl', geminiProject('empty'))
    expect(listExternalSessions().filter((s) => s.agent === 'gemini')).toEqual([])
  })

  it('turns a session into updates: typed prompt, thoughts, answers, tool calls with relative paths and diffs, rewinds applied', async () => {
    const path = geminiChat(geminiLines())
    utimesSync(path, ago(3600_000), ago(3600_000))
    const { updates } = (await readExternalSession('gemini', GEM_ID))!
    expect(updates.map((u) => u.sessionUpdate)).toEqual([
      'user_message_chunk', 'agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update', 'tool_call', 'tool_call_update', 'agent_message_chunk',
    ])
    expect(updates[0]).toMatchObject({ content: { text: 'Add dark mode to @src/theme.ts' } })
    expect(updates[1]).toMatchObject({ content: { text: 'Plan\nRead the theme.' } })
    expect(updates[3]).toMatchObject({ toolCallId: 'read-1', title: 'read_file src/theme.ts', kind: 'read' })
    expect(updates[4]).toMatchObject({ status: 'completed', content: [{ content: { text: 'export const theme = {}' } }] })
    expect(updates[5]).toMatchObject({ title: 'replace src/theme.ts', kind: 'edit', content: [{ type: 'diff', oldText: 'light', newText: 'dark' }] })
    expect(updates[6]).toMatchObject({ status: 'failed', content: [{ content: { text: 'No match' } }] })
    const all = JSON.stringify(updates)
    for (const gone of ['scrap that', 'Scrapped.', 'Model switched', 'SECRET FILE BODY']) expect(all).not.toContain(gone)
  })

  it('applies patches the way Gemini CLI does', () => {
    const r = geminiRecord([
      { sessionId: GEM_ID },
      { id: 'a', type: 'user', content: 'one' },
      { id: 'b', type: 'gemini', content: 'two', toolCalls: [{ id: 't', name: 'x', args: {}, status: 'success' }] },
      { id: 'c', type: 'user', content: 'three' },
      { $patch: { updates: [{ id: 'b', content: 'TWO', toolCalls: [{ id: 't', result: [{ text: 'r' }] }] }], removeIds: ['a'], orderIds: ['c', 'b'] } },
    ].map(line).join('\n'))!
    expect(r.messages.map((m) => [m.id, m.content])).toEqual([['c', 'three'], ['b', 'TWO']])
    expect(r.messages[1].toolCalls[0].result).toEqual([{ text: 'r' }])
  })

  it('never reads outside its folders', async () => {
    geminiChat(geminiLines())
    expect(await readExternalSession('gemini', '../../etc/passwd')).toBeNull()
    expect(await readExternalSession('gemini', 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee')).toBeNull()
  })
})

// ── opencode ─────────────────────────────────────────────────────────────────

describe.skipIf(!sqlite)('opencode sessions in its database', () => {
  it('lists the main sessions, with titles, folders and live; untitled ones by their first typed prompt', () => {
    const db = ocCreate()
    ocFill(db)
    db.close()
    expect(listExternalSessions().filter((s) => s.agent === 'opencode').map((s) => [s.sessionId, s.title, s.cwd, s.live, s.source])).toEqual([
      [OC_A, 'Fix the build', cwd, true, 'terminal'],
      [OC_B, 'Why is CI red?', cwd, false, 'terminal'],
    ])
  })

  it('turns a session into updates, tools with relative paths, a call still being written left out', async () => {
    const db = ocCreate()
    ocFill(db)
    db.close()
    const { updates } = (await readExternalSession('opencode', OC_A))!
    expect(updates.map((u) => u.sessionUpdate)).toEqual([
      'user_message_chunk', 'agent_thought_chunk', 'agent_message_chunk',
      'tool_call', 'tool_call_update', 'tool_call', 'tool_call_update', 'tool_call', 'tool_call_update', 'agent_message_chunk',
    ])
    expect(updates[3]).toMatchObject({ toolCallId: 'call_1', title: 'bash npm run build', kind: 'execute' })
    expect(updates[5]).toMatchObject({ title: 'edit src/a.ts', kind: 'edit', content: [{ type: 'diff', oldText: 'x', newText: 'y' }] })
    expect(updates[8]).toMatchObject({ status: 'failed', content: [{ content: { text: 'denied' } }] })
    expect(JSON.stringify(updates)).not.toContain('call_4')
  })

  it('only reads the database: it stays as it was', async () => {
    const db = ocCreate()
    ocFill(db)
    db.close()
    const before = statSync(ocDbFile())
    listExternalSessions()
    await readExternalSession('opencode', OC_A)
    const after = statSync(ocDbFile())
    expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size])
  })

  it('reads while opencode writes, and while it holds the database locked shows the last list and tries again later', async () => {
    const db = ocCreate()
    ocFill(db)
    // A write going on in WAL mode does not stop a reader.
    db.exec('BEGIN IMMEDIATE')
    ocSession(db, 'ses_EEEEEEEEEEEEEEEEEEEEEEEEEE', 'Not committed yet', Date.now())
    expect(listExternalSessions().filter((s) => s.agent === 'opencode')).toHaveLength(2)
    db.exec('COMMIT')
    // Locked for good: the last list, and opening one says to try again.
    db.exec('PRAGMA locking_mode=EXCLUSIVE')
    db.exec('BEGIN EXCLUSIVE')
    ocSession(db, 'ses_FFFFFFFFFFFFFFFFFFFFFFFFFF', 'Behind the lock', Date.now())
    db.exec('COMMIT')
    expect(listExternalSessions().filter((s) => s.agent === 'opencode').map((s) => s.title)).toEqual(['Fix the build', 'Why is CI red?'])
    await expect(readExternalSession('opencode', OC_A)).rejects.toThrow(/busy/)
    db.close()
    expect(listExternalSessions().filter((s) => s.agent === 'opencode').map((s) => s.title)).toContain('Behind the lock')
  })

  it('never takes an id that is not one of opencode\'s', async () => {
    const db = ocCreate()
    ocFill(db)
    db.close()
    expect(await readExternalSession('opencode', "ses_x' OR 1=1 --")).toBeNull()
    expect(await readExternalSession('opencode', '../opencode.db')).toBeNull()
  })
})

describe('opencode sessions in its older JSON storage', () => {
  const store = () => join(ocDir(), 'storage')
  const put = (path: string, o: unknown) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(o)) }

  it('lists and reads them, and ignores ids that would leave the storage', async () => {
    put(join(store(), 'session', 'proj1', `${OC_A}.json`), { id: OC_A, directory: cwd, title: 'From the old storage', time: { created: 1, updated: Date.now() - 3600_000 } })
    put(join(store(), 'message', OC_A, 'msg_000000000001.json'), { id: 'msg_000000000001', role: 'user', time: { created: 1 } })
    put(join(store(), 'part', 'msg_000000000001', 'prt_1.json'), { type: 'text', text: 'Old prompt' })
    put(join(store(), 'message', OC_A, 'msg_000000000002.json'), { id: 'msg_000000000002', role: 'assistant', time: { created: 2 } })
    put(join(store(), 'part', 'msg_000000000002', 'prt_2.json'), { type: 'text', text: 'Old answer' })
    put(join(store(), 'message', OC_A, 'evil.json'), { id: '../../escape', role: 'user', time: { created: 3 } })
    expect(listExternalSessions().filter((s) => s.agent === 'opencode').map((s) => s.title)).toEqual(['From the old storage'])
    const { updates } = (await readExternalSession('opencode', OC_A))!
    expect(updates.map((u) => (u.content as any).text)).toEqual(['Old prompt', 'Old answer'])
  })
})

// ── Following ────────────────────────────────────────────────────────────────

describe('what a followed session adds', () => {
  const t = (sessionUpdate: string, s: string) => ({ sessionUpdate, content: { type: 'text', text: s } })

  it('is each new update once, a grown text as its new end only, and a call shown before not again', () => {
    const prev = [t('user_message_chunk', 'hi'), t('agent_message_chunk', 'Hel'), { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'read', status: 'in_progress' }]
    const next = [
      t('user_message_chunk', 'hi'), t('agent_message_chunk', 'Hello there'),
      { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'read src/a.ts', status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' },
      t('user_message_chunk', 'hi'),
    ]
    expect(newUpdates(prev, next)).toEqual([
      t('agent_message_chunk', 'lo there'),
      { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' },
      t('user_message_chunk', 'hi'),
    ])
    expect(newUpdates(next, next)).toEqual([])
  })
})

describe('following a terminal session from its chat', () => {
  const claudeFile = () => join(claudeDir, 'projects', 'C--work-shop', `${CLAUDE_ID}.jsonl`)
  const claudeWrite = (lines: unknown[]) => {
    mkdirSync(join(claudeDir, 'projects', 'C--work-shop'), { recursive: true })
    writeFileSync(claudeFile(), lines.map(line).join('\n') + '\n')
  }
  const claudeAdd = (...lines: unknown[]) => appendFileSync(claudeFile(), lines.map(line).join('\n') + '\n')
  const say = (text: string) => ({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text }] } })
  const typed = (text: string) => ({ type: 'user', cwd, message: { role: 'user', content: text } })
  const texts = (a: ReturnType<typeof app>, id: string) => a.of(id).filter((u) => u.content?.type === 'text').map((u) => u.content.text)

  beforeEach(() => { followTiming.intervalMs = 40 })

  it('shows what comes in there, once each, and says it follows', async () => {
    claudeWrite([typed('Make checkout faster'), say('On it.')])
    const a = app()
    const chat: any = await a.peer.request('_localcode/agents/open', { agent: 'claude', sessionId: CLAUDE_ID })
    expect(chat.following).toBe(true)
    await until(() => a.following.length === 1)
    expect(a.following[0]).toEqual({ sessionId: chat.id, following: true })
    claudeAdd(say('Profiled it.'), { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_9', name: 'Read', input: { file_path: `${cwd}/src/cart.ts` } }] } })
    await until(() => a.of(chat.id).some((u) => u.sessionUpdate === 'tool_call'))
    claudeAdd(say('Done.'))
    await until(() => texts(a, chat.id).includes('Done.'))
    await sleep(150)
    // Only the new entries came, never the ones the chat had.
    expect(texts(a, chat.id)).toEqual(['Profiled it.', 'Done.'])
    expect(a.of(chat.id).find((u) => u.sessionUpdate === 'tool_call')).toMatchObject({ title: 'Read src/cart.ts', status: 'in_progress' })
    // The chat keeps them: opening it again shows everything once.
    a.updates.length = 0
    await a.peer.request('session/load', { sessionId: chat.id, cwd, mcpServers: [] })
    expect(texts(a, chat.id)).toEqual(['Make checkout faster', 'On it.', 'Profiled it.', 'Done.'])
    a.server.shutdown()
  })

  it('stops when you write in the app: the chat goes on through the agent', async () => {
    claudeWrite([typed('Make checkout faster'), say('On it.')])
    const a = app()
    const chat: any = await a.peer.request('_localcode/agents/open', { agent: 'claude', sessionId: CLAUDE_ID })
    await until(() => a.following.length === 1)
    const r: any = await a.peer.request('session/prompt', { sessionId: chat.id, prompt: [{ type: 'text', text: 'Now add tests' }] })
    expect(r.stopReason).toBe('end_turn')
    expect(a.following.at(-1)).toEqual({ sessionId: chat.id, following: false })
    claudeAdd(say('Typed in the terminal afterwards'))
    await sleep(250)
    expect(texts(a, chat.id).join('|')).not.toContain('Typed in the terminal afterwards')
    expect((await a.peer.request<any[]>('_localcode/chats/list')).find((c) => c.id === chat.id).following).toBeUndefined()
    a.server.shutdown()
  })

  it('does not follow a session that ended, and ends by itself when the session goes quiet', async () => {
    claudeWrite([typed('Old work'), say('Old answer.')])
    utimesSync(claudeFile(), ago(3600_000), ago(3600_000))
    const a = app()
    const old: any = await a.peer.request('_localcode/agents/open', { agent: 'claude', sessionId: CLAUDE_ID })
    expect(old.following).toBeUndefined()
    a.server.shutdown()

    followTiming.idleMs = 150
    claudeWrite([typed('Fresh work'), say('Fresh answer.')])
    const b = app()
    const chat: any = await b.peer.request('_localcode/agents/open', { agent: 'claude', sessionId: CLAUDE_ID })
    expect(chat.following).toBe(true)
    await until(() => b.following.some((f) => f.following === false))
    b.server.shutdown()
  })

  it('follows again after the app restarts, from session/load', async () => {
    claudeWrite([typed('Make checkout faster'), say('On it.')])
    const a = app()
    const chat: any = await a.peer.request('_localcode/agents/open', { agent: 'claude', sessionId: CLAUDE_ID })
    a.server.shutdown()
    claudeAdd(say('While the app was closed.'))
    const b = app()
    await b.peer.request('session/load', { sessionId: chat.id, cwd, mcpServers: [] })
    expect(texts(b, chat.id)).toEqual(['Make checkout faster', 'On it.', 'While the app was closed.'])
    await until(() => b.following.length === 1)
    claudeAdd(say('And after.'))
    await until(() => texts(b, chat.id).includes('And after.'))
    b.server.shutdown()
  })

  it('follows a Gemini session: a message written again with its tool calls adds only the calls', async () => {
    const lines = geminiLines()
    geminiChat(lines.slice(0, 3))
    const a = app()
    const chat: any = await a.peer.request('_localcode/agents/open', { agent: 'gemini', sessionId: GEM_ID })
    expect(chat.following).toBe(true)
    appendFileSync(join(home, '.gemini', 'tmp', 'shop', 'chats', 'session-2026-12-01T10-00-aaaaaaaa.jsonl'), line(lines[3]) + '\n')
    await until(() => a.of(chat.id).filter((u) => u.sessionUpdate === 'tool_call_update').length === 2)
    await sleep(120)
    expect(a.of(chat.id).map((u) => u.sessionUpdate)).toEqual(['tool_call', 'tool_call_update', 'tool_call', 'tool_call_update'])
    a.server.shutdown()
  })

  it.skipIf(!sqlite)('follows an opencode session: an answer that streams in comes as its new words', async () => {
    const db = ocCreate()
    ocFill(db)
    db.close()
    const a = app()
    const chat: any = await a.peer.request('_localcode/agents/open', { agent: 'opencode', sessionId: OC_A })
    expect(chat.following).toBe(true)
    const w = new sqlite.DatabaseSync(ocDbFile())
    ocMessage(w, OC_A, 'msg_000000000009', 'assistant', [{ type: 'text', text: 'Now the' }], 9)
    w.prepare('UPDATE session SET time_updated = ? WHERE id = ?').run(Date.now(), OC_A)
    await until(() => texts(a, chat.id).includes('Now the'))
    const pid = w.prepare("SELECT id FROM part WHERE message_id = 'msg_000000000009'").get().id
    w.prepare('UPDATE part SET data = ? WHERE id = ?').run(JSON.stringify({ type: 'text', text: 'Now the tests pass.' }), pid)
    await until(() => texts(a, chat.id).includes(' tests pass.'))
    w.close()
    expect(texts(a, chat.id)).toEqual(['Now the', ' tests pass.'])
    a.server.shutdown()
  })
})
