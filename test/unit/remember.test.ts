import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes } from './fakeRuntime'

// ConfigManager fixes its directory at import time, so the home must be set
// before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-remember-'))
const { remember, rememberReply, cleanNote, NOTE_MAX, REMEMBER_USAGE, REMEMBER_NO_FOLDER } = await import('../../src/agent/remember')
const { MAX_CHARS, loadInstructions } = await import('../../src/agent/projectInstructions')
const { parseSlashCommand, ACP_COMMANDS } = await import('../../src/acp/commands')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { reservedCommands } = await import('../../src/skills/skills')

const project = () => mkdtempSync(join(tmpdir(), 'lc-remember-proj-'))
const read = (dir: string, name = 'LOCALCODE.md') => readFileSync(join(dir, name), 'utf8')

/** Whether this system lets us make symlinks (Windows needs developer mode or admin). */
function canLink(): boolean {
  const d = project()
  try { symlinkSync(join(d, 'x'), join(d, 'y')); return true } catch { return false }
}

describe('remember', () => {
  it('creates LOCALCODE.md with the note when the project has no rules yet', () => {
    const dir = project()
    const r = remember(dir, 'use pnpm, not npm')
    expect(r).toEqual({ ok: true, file: 'LOCALCODE.md', created: true, note: 'use pnpm, not npm', cutOff: false })
    expect(read(dir)).toBe('# Project instructions for LocalCode\n\n- use pnpm, not npm\n')
    // The model gets it with the next task.
    expect(loadInstructions(dir).text).toContain('- use pnpm, not npm')
    expect(rememberReply(r)).toBe('Created LOCALCODE.md and remembered: use pnpm, not npm')
  })

  it('appends a bullet point to an existing LOCALCODE.md, keeping its line endings', () => {
    const dir = project()
    writeFileSync(join(dir, 'LOCALCODE.md'), '# Rules\r\n- tabs')
    const r = remember(dir, 'run the tests before a commit')
    expect(r.ok && r.created).toBe(false)
    expect(read(dir)).toBe('# Rules\r\n- tabs\r\n- run the tests before a commit\r\n')
    expect(rememberReply(r)).toBe('Remembered in LOCALCODE.md: run the tests before a commit')
  })

  it('writes to the AGENTS.md LocalCode reads when there is no LOCALCODE.md, instead of hiding it', () => {
    const dir = project()
    writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n')
    const r = remember(dir, 'answer in English')
    expect(r).toMatchObject({ ok: true, file: 'AGENTS.md', created: false })
    expect(read(dir, 'AGENTS.md')).toBe('# Agents\n- answer in English\n')
    expect(existsSync(join(dir, 'LOCALCODE.md'))).toBe(false)
  })

  it('makes one clean line of the note: no line breaks, control characters or bullet of its own', () => {
    expect(cleanNote('  - first\nsecond\t\u001b[31mred ')).toBe('first second [31mred')
    expect(cleanNote('x'.repeat(NOTE_MAX + 50))).toHaveLength(NOTE_MAX)
    const dir = project()
    remember(dir, 'line one\n# Heading injected')
    expect(read(dir).split('\n').filter((l) => l.startsWith('- '))).toEqual(['- line one # Heading injected'])
  })

  it('refuses an empty note and writes nothing', () => {
    const dir = project()
    expect(remember(dir, '   ')).toEqual({ ok: false, error: REMEMBER_USAGE })
    expect(existsSync(join(dir, 'LOCALCODE.md'))).toBe(false)
  })

  it('fails for a folder that does not exist', () => {
    const r = remember(join(project(), 'gone'), 'note')
    expect(r.ok).toBe(false)
  })

  it('does not write into a LOCALCODE.md that is a folder', () => {
    const dir = project()
    mkdirSync(join(dir, 'LOCALCODE.md'))
    const r = remember(dir, 'note')
    expect(r).toEqual({ ok: false, error: 'LOCALCODE.md is not a file.' })
  })

  it.skipIf(!canLink())('never follows a link out of the project folder', () => {
    const outside = project()
    writeFileSync(join(outside, 'secret.txt'), 'untouched\n')
    const dir = project()
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'LOCALCODE.md'))
    const r = remember(dir, 'note')
    expect(r.ok).toBe(false)
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('untouched\n')
  })

  it.skipIf(!canLink())('does not create a file through a dangling link', () => {
    const outside = project()
    const dir = project()
    symlinkSync(join(outside, 'new.md'), join(dir, 'LOCALCODE.md'))
    expect(remember(dir, 'note').ok).toBe(false)
    expect(existsSync(join(outside, 'new.md'))).toBe(false)
  })

  it('warns when the file is longer than what the model gets', () => {
    const dir = project()
    writeFileSync(join(dir, 'LOCALCODE.md'), 'x'.repeat(MAX_CHARS) + '\n')
    const r = remember(dir, 'late note')
    expect(r.ok && r.cutOff).toBe(true)
    expect(rememberReply(r)).toContain('cut off')
  })
})

describe('/remember over ACP', () => {
  const servers: Array<{ shutdown(): void }> = []
  afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

  function setup() {
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    const runs: unknown[] = []
    const server = startAcpServer(toServer, toClient, {
      createSession: (o) => {
        const fakes = fakeRuntimes()
        runs.push(fakes.made)
        return new ChatSession({ ...o, createRuntime: fakes.create, compactor: null })
      },
    })
    servers.push(server)
    const client = new RpcPeer(toClient, toServer)
    const updates: any[] = []
    client.onNotification('session/update', (p: any) => updates.push(p.update))
    return { client, updates }
  }

  const answers = (updates: any[]) => updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text)

  it('is a command with a hint, and no skill can take its name', () => {
    expect(ACP_COMMANDS.find((c) => c.name === 'remember')?.input?.hint).toBeTruthy()
    expect(parseSlashCommand('/remember use pnpm')).toBe('remember')
    expect(parseSlashCommand('/remember')).toBe('remember')
    expect(parseSlashCommand('/remembered')).toBeNull()
    expect(reservedCommands().has('remember')).toBe(true)
  })

  it('writes the note in a code chat and answers without the model', async () => {
    const dir = project()
    const { client, updates } = setup()
    const s: any = await client.request('session/new', { cwd: dir, mcpServers: [] })
    const r = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/remember  keep functions small' }] })
    expect(r).toEqual({ stopReason: 'end_turn' })
    expect(read(dir)).toContain('- keep functions small\n')
    expect(answers(updates)).toEqual(['Created LOCALCODE.md and remembered: keep functions small'])
    const cmds = updates.find((u) => u.sessionUpdate === 'available_commands_update').availableCommands
    expect(cmds.map((c: any) => c.name)).toContain('remember')
  })

  it('declines kindly in a chat without a folder and writes nothing', async () => {
    const { client, updates } = setup()
    const s: any = await client.request('session/new', { _meta: { localcode: { kind: 'chat' } } })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/remember something' }] })
    expect(answers(updates)).toEqual([REMEMBER_NO_FOLDER])
    expect(existsSync(join(process.env.LOCALCODE_HOME!, '.localcode', 'scratch', 'LOCALCODE.md'))).toBe(false)
  })
})
