import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

// ConfigManager resolves its config path at import time, so the home must exist first.
vi.hoisted(() => {
  const fs = require('fs'), os = require('os'), path = require('path')
  process.env.LOCALCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ctx-boot-'))
})

import { loadInstructions, MAX_CHARS, projectInstructionsPath } from '../../src/agent/projectInstructions'
import { remember } from '../../src/agent/remember'
import { contextBar, contextLines, contextReport, contextText, IMAGE_TOKENS, PART_GLYPHS } from '../../src/core/contextUsage'
import { ConfigManager } from '../../src/config/ConfigManager'
import { ChatSession } from '../../src/core/ChatSession'
import { startAcpServer } from '../../src/acp/server'
import { RpcPeer } from '../../src/acp/rpc'
import { parseSlashCommand } from '../../src/acp/commands'
import { reservedCommands } from '../../src/skills/skills'
import { fakeRuntimes } from './fakeRuntime'
import type { Message } from '../../src/shared/types'

const project = () => mkdtempSync(join(tmpdir(), 'lc-ctx-proj-'))
const projectOnly = (dir: string) => loadInstructions(dir).sources.filter((s) => !s.startsWith('~'))

function canLink(): boolean {
  const d = project()
  try { symlinkSync(join(d, 'x'), join(d, 'y')); return true } catch { return false }
}

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-ctx-home-'))
  // Text mode: no server is asked whether native tools work.
  ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: 'http://127.0.0.1:9/v1', toolMode: 'native' } })
})

describe('CLAUDE.md as a third rules file', () => {
  it('reads CLAUDE.md on its own', () => {
    const dir = project()
    writeFileSync(join(dir, 'CLAUDE.md'), 'claude rules')
    const i = loadInstructions(dir)
    expect(i.text).toContain('### This project (CLAUDE.md)\n\nclaude rules')
    expect(projectOnly(dir)).toEqual(['CLAUDE.md'])
  })

  it('sends all three, LOCALCODE.md first, then AGENTS.md, then CLAUDE.md', () => {
    const dir = project()
    writeFileSync(join(dir, 'CLAUDE.md'), 'claude rules')
    writeFileSync(join(dir, 'AGENTS.md'), 'agents rules')
    writeFileSync(join(dir, 'LOCALCODE.md'), 'local rules')
    const { text } = loadInstructions(dir)
    expect(projectOnly(dir)).toEqual(['LOCALCODE.md', 'AGENTS.md', 'CLAUDE.md'])
    expect(text.indexOf('local rules')).toBeLessThan(text.indexOf('agents rules'))
    expect(text.indexOf('agents rules')).toBeLessThan(text.indexOf('claude rules'))
  })

  it('sends a copy once: the same text in two files', () => {
    const dir = project()
    writeFileSync(join(dir, 'AGENTS.md'), '# Rules\r\n\r\n\r\n- tabs  \n')
    writeFileSync(join(dir, 'CLAUDE.md'), '# Rules\n- tabs\n')
    const i = loadInstructions(dir)
    expect(projectOnly(dir)).toEqual(['AGENTS.md'])
    expect(i.skipped).toEqual([{ file: 'CLAUDE.md', reason: 'the same text as AGENTS.md' }])
  })

  it('sends a CLAUDE.md that only imports AGENTS.md once, and keeps the rest of one that adds more', () => {
    const dir = project()
    writeFileSync(join(dir, 'AGENTS.md'), 'agents rules')
    writeFileSync(join(dir, 'CLAUDE.md'), '@AGENTS.md\n')
    expect(loadInstructions(dir).skipped).toEqual([{ file: 'CLAUDE.md', reason: 'only points at AGENTS.md' }])
    writeFileSync(join(dir, 'CLAUDE.md'), '@./AGENTS.md\n\n- answer briefly\n@docs/other.md\n')
    const i = loadInstructions(dir)
    expect(projectOnly(dir)).toEqual(['AGENTS.md', 'CLAUDE.md'])
    expect(i.text).toContain('- answer briefly\n@docs/other.md')
    expect(i.text).not.toContain('@./AGENTS.md')
  })

  it.skipIf(!canLink())('sends a file once that is linked under two names', () => {
    const dir = project()
    writeFileSync(join(dir, 'AGENTS.md'), 'agents rules')
    symlinkSync(join(dir, 'AGENTS.md'), join(dir, 'CLAUDE.md'))
    expect(loadInstructions(dir).skipped).toEqual([{ file: 'CLAUDE.md', reason: 'the same file as AGENTS.md' }])
  })

  it('shares one budget between the project files', () => {
    const dir = project()
    writeFileSync(join(dir, 'LOCALCODE.md'), 'a'.repeat(MAX_CHARS - 100))
    writeFileSync(join(dir, 'AGENTS.md'), 'b'.repeat(500))
    writeFileSync(join(dir, 'CLAUDE.md'), 'c'.repeat(500))
    const i = loadInstructions(dir)
    expect(i.text).toContain('b'.repeat(100) + '\n\n[… cut off, the file is longer]')
    expect(i.text).not.toContain('b'.repeat(101))
    expect(i.text).not.toContain('ccc')
    expect(i.skipped?.[0]).toMatchObject({ file: 'CLAUDE.md' })
    expect(i.text).not.toMatch(/[\u2013\u2014]/)
  })

  it('/remember never writes to CLAUDE.md: it creates LOCALCODE.md next to it', () => {
    const dir = project()
    writeFileSync(join(dir, 'CLAUDE.md'), 'claude rules\n')
    expect(remember(dir, 'use pnpm')).toMatchObject({ ok: true, file: 'LOCALCODE.md', created: true })
    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toBe('claude rules\n')
    expect(projectOnly(dir)).toEqual(['LOCALCODE.md', 'CLAUDE.md'])
  })

  it('/init finds a CLAUDE.md and makes no second file', () => {
    const dir = project()
    writeFileSync(join(dir, 'CLAUDE.md'), 'claude rules\n')
    expect(projectInstructionsPath(dir)).toBe(join(dir, 'CLAUDE.md'))
  })
})

describe('context report', () => {
  const history: Message[] = [
    { role: 'user', content: '<file path="a.ts">\n' + 'x'.repeat(400) + '\n</file>\n\nTask: fix it' },
    { role: 'assistant', content: 'y'.repeat(800) },
  ]

  it('splits the next request into its parts', () => {
    const dir = project()
    writeFileSync(join(dir, 'LOCALCODE.md'), 'r'.repeat(4000))
    const r = contextReport({ cwd: dir, mode: 'build', history, limit: 32_000, lastRequest: 0 })
    const by = Object.fromEntries(r.parts.map((p) => [p.id, p]))
    expect(Object.keys(by)).toEqual(['system', 'rules', 'skills', 'tools', 'history', 'attachments'])
    expect(by.system.tokens).toBeGreaterThan(200)
    expect(by.rules.tokens).toBeGreaterThanOrEqual(1000)
    expect(by.rules.detail).toBe('LOCALCODE.md')
    expect(by.skills.tokens).toBe(0)
    expect(by.tools.tokens).toBeGreaterThan(500)
    expect(by.tools.detail).toMatch(/^\d+ tools, native$/)
    // The file that went with the first prompt counts as an attachment, not as the conversation.
    expect(by.attachments).toMatchObject({ tokens: Math.ceil(('<file path="a.ts">\n' + 'x'.repeat(400) + '\n</file>').length / 4), detail: '1 file' })
    expect(by.history.tokens).toBeGreaterThanOrEqual(200)
    expect(by.history.tokens).toBeLessThan(220)
    expect(r.total).toBe(r.parts.reduce((n, p) => n + p.tokens, 0))
  })

  it('counts files and images attached for the next prompt', () => {
    const r = contextReport({
      cwd: project(), mode: 'build', history: [], limit: null, lastRequest: 0,
      pending: [{ path: 'b', name: 'b.md', type: 'file', data: 'z'.repeat(100) }, { path: 'i', name: 'i.png', type: 'image', data: 'AAAA' }],
    })
    const att = r.parts.find((p) => p.id === 'attachments')!
    expect(att.tokens).toBe(Math.ceil('<file path="b.md">\n'.concat('z'.repeat(100), '\n</file>').length / 4) + IMAGE_TOKENS)
    expect(att.detail).toBe('1 file, 1 image')
  })

  it('counts the tool list as part of the prompt in text mode', () => {
    ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: 'http://127.0.0.1:9/v1', toolMode: 'text' } })
    const r = contextReport({ cwd: project(), mode: 'build', history: [], limit: null, lastRequest: 0 })
    const tools = r.parts.find((p) => p.id === 'tools')!
    expect(tools.tokens).toBeGreaterThan(300)
    expect(tools.detail).toContain('in the prompt')
    expect(r.native).toBe(false)
  })

  it('has no project rules, tools of a folder or plugin tools in a chat', () => {
    const r = contextReport({ cwd: null, mode: 'build', history: [], limit: 8000, lastRequest: 0 })
    expect(r.parts.find((p) => p.id === 'rules')!.tokens).toBe(0)
    expect(r.parts.find((p) => p.id === 'system')!.detail).toBe('chat')
  })

  it('draws a bar with one texture per part and the free rest', () => {
    const r = { parts: [
      { id: 'system', label: '', tokens: 250, detail: '' },
      { id: 'rules', label: '', tokens: 0, detail: '' },
      { id: 'history', label: '', tokens: 10, detail: '' },
    ], total: 260, limit: 1000, lastRequest: 0, native: true } as any
    const bar = contextBar(r, 20)
    expect(bar).toHaveLength(20)
    // 25 % is 5 cells; a small part still gets one, an empty one none.
    expect(bar).toBe(PART_GLYPHS.system.repeat(5) + PART_GLYPHS.history + '─'.repeat(14))
    // A window that is over full never draws past its width.
    expect(contextBar({ ...r, limit: 100 }, 20)).toHaveLength(20)
  })

  it('shows the headline, the parts on the thread and what the server counted', () => {
    const r = contextReport({ cwd: project(), mode: 'build', history, limit: 32_000, lastRequest: 5_400 })
    const lines = contextLines(r, 80)
    expect(lines[0]).toMatch(/^\*\*Context {2}~[\d.]+k of 32k tokens \(\d+%\)\*\*$/)
    expect(lines[2]).toMatch(/^ {2}[█▓▒░▆▃]+─+ {2}\d+%$/)
    expect(lines.filter((l) => /^ {2}[├└]─ /.test(l)).map((l) => l.split(/\s+/)[3])).toEqual(['System', 'Project', 'Skills', 'Tools', 'Conversation', 'Attachments', 'Free'])
    expect(lines.join('\n')).toContain('Last request: 5.4k tokens, as the model server counted them.')
    expect(lines.join('\n')).not.toMatch(/[\u2013\u2014]/)
    expect(contextText(r)).toContain('Conversation: ')
  })

  it('without a known window: the estimate alone, and it says why', () => {
    const r = contextReport({ cwd: project(), mode: 'plan', history: [], limit: null, lastRequest: 0 })
    const lines = contextLines(r, 80)
    expect(lines[0]).toMatch(/^\*\*Context {2}~[\d.]+k? tokens\*\*$/)
    expect(lines.some((l) => l.includes('does not say how large its window is'))).toBe(true)
    expect(lines.some((l) => l.includes('Free'))).toBe(false)
  })
})

describe('/context over ACP', () => {
  const servers: Array<{ shutdown(): void }> = []
  afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

  function setup() {
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    const fakes = fakeRuntimes({ steps: [['token', 'Done.'], ['usage', { contextTokens: 1234 }]] })
    const server = startAcpServer(toServer, toClient, {
      createSession: (o) => new ChatSession({ ...o, createRuntime: fakes.create, compactor: null }),
    })
    servers.push(server)
    const client = new RpcPeer(toClient, toServer)
    const updates: any[] = []
    client.onNotification('session/update', (p: any) => updates.push(p.update))
    return { client, updates, fakes }
  }

  it('is a command no skill can take', () => {
    expect(parseSlashCommand('/context')).toBe('context')
    expect(reservedCommands().has('context')).toBe(true)
  })

  it('_localcode/context breaks the chat down, with what the last request used', async () => {
    const dir = project()
    writeFileSync(join(dir, 'CLAUDE.md'), 'claude rules')
    const { client } = setup()
    const s: any = await client.request('session/new', { cwd: dir, mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hello there, explain the parser' }] })
    const r: any = await client.request('_localcode/context', { sessionId: s.sessionId })
    expect(r.lastRequest).toBe(1234)
    expect(r.parts.map((p: any) => p.id)).toEqual(['system', 'rules', 'skills', 'tools', 'history', 'attachments'])
    expect(r.parts.find((p: any) => p.id === 'rules').detail).toBe('CLAUDE.md')
    expect(r.parts.find((p: any) => p.id === 'history').tokens).toBeGreaterThan(0)
  })

  it('refuses an unknown session and a chat with another agent', async () => {
    const { client } = setup()
    await expect(client.request('_localcode/context', { sessionId: 'nope' })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/context', {})).rejects.toMatchObject({ code: -32602 })
  })

  it('/context answers in the chat without the model, also in a chat without a folder', async () => {
    const { client, updates, fakes } = setup()
    const s: any = await client.request('session/new', { _meta: { localcode: { kind: 'chat' } } })
    const r = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/context' }] })
    expect(r).toEqual({ stopReason: 'end_turn' })
    expect(fakes.made).toHaveLength(0)
    const text = updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join('')
    expect(text).toMatch(/^Context: ~/)
    const cmds = updates.find((u) => u.sessionUpdate === 'available_commands_update').availableCommands.map((c: any) => c.name)
    expect(cmds).toContain('context')
    expect(existsSync(join(process.env.LOCALCODE_HOME!, '.localcode', 'scratch', 'LOCALCODE.md'))).toBe(false)
  })
})
