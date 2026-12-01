import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager resolves its config path at import time, so the home must exist first.
vi.hoisted(() => {
  const fs = require('fs'), os = require('os'), path = require('path')
  process.env.LOCALCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-chatkind-boot-'))
})

import { AgentRuntime, CHAT_REFUSAL } from '../../src/agent/AgentRuntime'
import { ConfigManager } from '../../src/config/ConfigManager'
import { ChatSession } from '../../src/core/ChatSession'
import { listChats, loadChat, newChatId, saveChat, type StoredChat } from '../../src/core/chatStore'
import { localcodeHome } from '../../src/shared/home'
import { fakeRuntimes } from './fakeRuntime'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lc-chatkind-home-'))
  process.env.LOCALCODE_HOME = home
})

/** A fake LM Studio that answers each request with the next scripted chunks. */
async function fakeLlm(turns: unknown[][]) {
  const bodies: any[] = []
  const server = createServer((req, res) => {
    if (req.method === 'GET') { res.writeHead(404); res.end(); return }
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      bodies.push(JSON.parse(raw))
      const chunks = turns[bodies.length - 1] ?? [{ choices: [{ delta: { content: 'All done.' } }] }]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, bodies, close: () => server.close() }
}

const text = (content: string) => [{ choices: [{ delta: { content } }] }]
const nativeCall = (id: string, name: string, args: string) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: args } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]

function putSkill(root: string, name: string, body: string) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Skill ${name}.\n---\n${body}\n`)
}

/** Runs one chat-policy task against scripted replies; returns what the model was sent and the tool events. */
async function runChat(turns: unknown[][], opts: { native: boolean; hub?: boolean; cwd?: string; instruction?: string }) {
  const srv = await fakeLlm(turns)
  ConfigManager.getInstance().set({
    llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: opts.native ? 'native' : 'text' },
    hub: { enabled: opts.hub ?? false },
  })
  const agent = new AgentRuntime({ toolPolicy: 'web' })
  const results: any[] = []
  const asked: unknown[] = []
  agent.on('tool_result', ({ toolCall, result }: any) => results.push({ tool: toolCall.tool, ...result }))
  agent.on('confirm_required', (e: unknown) => { asked.push(e); agent.confirm(true) })
  const done = new Promise<any>((r) => agent.on('done', r))
  await agent.run(opts.instruction ?? 'what is in my files please', opts.cwd ?? mkdtempSync(join(tmpdir(), 'lc-chatkind-cwd-')))
  const finished = await done
  srv.close()
  return { bodies: srv.bodies, results, asked, done: finished }
}

function oldChat(id: string): Record<string, unknown> {
  return {
    version: 1, id, title: 'old', cwd: '/tmp/proj', mode: 'plan', createdAt: 0, updatedAt: 1,
    history: [], transcript: [{ kind: 'user', text: 'hi' }],
  }
}

describe('chat kind', () => {
  it('chat kind defaults', () => {
    // A file written before chats had a kind loads, and lists, as a code chat.
    const id = newChatId()
    saveChat(oldChat(id) as unknown as StoredChat)
    expect(loadChat(id)!.kind).toBe('code')
    expect(listChats()).toEqual([{ id, title: 'old', cwd: '/tmp/proj', mode: 'plan', kind: 'code', updatedAt: 1 }])

    // A chat keeps its kind and has no folder.
    const chat = newChatId()
    saveChat({ ...oldChat(chat), kind: 'chat', cwd: '', mode: 'build', updatedAt: 2 } as unknown as StoredChat)
    expect(loadChat(chat)!.kind).toBe('chat')
    expect(listChats()[0]).toMatchObject({ id: chat, kind: 'chat', cwd: '' })

    // An unknown kind is not taken for a code chat, and a code chat still needs its folder.
    const odd = newChatId()
    saveChat({ ...oldChat(odd), kind: 'robot' } as unknown as StoredChat)
    expect(loadChat(odd)).toBeNull()
    const noCwd = newChatId()
    saveChat({ ...oldChat(noCwd), cwd: '' } as unknown as StoredChat)
    expect(loadChat(noCwd)).toBeNull()
  })

  describe('chat session has no file tools', () => {
    it('native: only web tools are offered, and a forged read_file is refused', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'lc-chatkind-secret-'))
      writeFileSync(join(cwd, '.env'), 'SECRET=hunter2')
      const r = await runChat([nativeCall('c1', 'read_file', '{"path": ".env"}'), text('I cannot read files here.')], { native: true, cwd })
      expect(r.bodies[0].tools.map((t: any) => t.function.name)).toEqual(['web_search', 'web_fetch'])
      expect(r.results).toEqual([{ tool: 'read_file', success: false, output: '', error: CHAT_REFUSAL }])
      expect(r.asked).toEqual([])
      const sent = JSON.stringify(r.bodies[1].messages)
      expect(sent).toContain(CHAT_REFUSAL)
      expect(sent).not.toContain('hunter2')
      expect(r.done.response).toBe('I cannot read files here.')
    })

    it('native with the hub on: the hub read tools only', async () => {
      const r = await runChat([text('Hello.')], { native: true, hub: true })
      expect(r.bodies[0].tools.map((t: any) => t.function.name)).toEqual(['web_search', 'web_fetch', 'agents_list', 'agent_read'])
    })

    it('text mode: a chat prompt without file tools, LOCALCODE.md or project skills; a forged run_shell is refused', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'lc-chatkind-proj-'))
      writeFileSync(join(cwd, 'LOCALCODE.md'), 'PROJECT RULE XYZ')
      ConfigManager.getInstance().trustPath(cwd)
      putSkill(join(cwd, '.localcode', 'skills'), 'proj-skill', 'Project body.')
      putSkill(join(home, '.localcode', 'skills'), 'user-skill', 'User body.')
      const r = await runChat([
        text('{"tool": "run_shell", "arguments": {"command": "echo hi > made.txt"}}'),
        text('{"tool": "use_skill", "arguments": {"name": "proj-skill"}}'),
        text('{"tool": "use_skill", "arguments": {"name": "user-skill"}}'),
        text('Done.'),
      ], { native: false, cwd })

      const prompt: string = r.bodies[0].messages[0].content
      expect(prompt).toMatch(/^You are LocalCode, a helpful assistant/)
      expect(prompt).toContain('Code')
      expect(prompt).toContain('"web_search"')
      expect(prompt).toContain('"use_skill"')
      expect(prompt).toContain('user-skill')
      for (const absent of ['read_file', 'run_shell', 'write_file', 'edit_file', 'list_files', 'git_', 'agent_send', 'PROJECT RULE XYZ', 'proj-skill', 'DONE:']) {
        expect(prompt).not.toContain(absent)
      }
      // The scratch folder is not the model's business either.
      expect(r.bodies[0].messages.at(-1).content).not.toContain('Working directory')

      expect(r.results.map((x) => [x.tool, x.success])).toEqual([['run_shell', false], ['use_skill', false], ['use_skill', true]])
      expect(r.results[0].error).toBe(CHAT_REFUSAL)
      expect(r.results[2].output).toContain('User body.')
      expect(existsSync(join(cwd, 'made.txt'))).toBe(false)
      expect(r.asked).toEqual([])
    })

    it('text mode with the hub on: the hub read tools only', async () => {
      const r = await runChat([text('Hello.')], { native: false, hub: true })
      const prompt: string = r.bodies[0].messages[0].content
      expect(prompt).toContain('"agents_list"')
      expect(prompt).toContain('"agent_read"')
      expect(prompt).not.toContain('agent_send')
      expect(prompt).not.toContain('agent_start')
    })

    it('a short greeting gets the chat prompt too', async () => {
      const r = await runChat([text('Hi!')], { native: true, instruction: 'hi' })
      expect(r.bodies[0].messages[0].content).toMatch(/^You are LocalCode, a helpful assistant/)
      expect(r.bodies[0].tools).toBeUndefined()
    })
  })

  it('chat session uses scratch cwd', async () => {
    const fakes = fakeRuntimes({ steps: [['token', 'ok']] })
    const policies: string[] = []
    const s = new ChatSession({
      kind: 'chat', cwd: process.cwd(), persist: false,
      createRuntime: (policy) => { policies.push(policy); return fakes.create() },
    })
    const scratch = join(localcodeHome(), 'scratch')
    expect(s.kind).toBe('chat')
    expect(s.cwd).toBe(scratch)
    expect(existsSync(scratch)).toBe(false)

    // @ is plain text in a chat: no file is read, nothing becomes an attachment.
    const file = join(mkdtempSync(join(tmpdir(), 'lc-chatkind-at-')), 'x.txt')
    writeFileSync(file, 'x')
    s.setMode('plan')
    expect(s.mode).toBe('build')
    await s.prompt(`look at @${file} please`)
    const run = fakes.made[0].runs[0]
    expect(run.cwd).toBe(scratch)
    expect(existsSync(scratch)).toBe(true)
    expect(run.instruction).toBe(`look at @${file} please`)
    expect(run.attachments).toEqual([])
    expect(run.mode).toBe('build')
    expect(policies).toEqual(['web'])

    // Saved without the scratch folder; a load comes back as a chat in it.
    const stored = s.toStored()
    expect(stored).toMatchObject({ kind: 'chat', cwd: '' })
    const again = new ChatSession({ cwd: process.cwd(), stored, persist: false })
    expect(again.kind).toBe('chat')
    expect(again.cwd).toBe(scratch)

    // A code chat gets every tool.
    const codePolicies: string[] = []
    const code = new ChatSession({ cwd: process.cwd(), persist: false, createRuntime: (p) => { codePolicies.push(p); return fakeRuntimes({ steps: [] }).create() } })
    await code.prompt('hi')
    expect(code.kind).toBe('code')
    expect(codePolicies).toEqual(['all'])
    expect(code.toStored().kind).toBe('code')
  })
})
