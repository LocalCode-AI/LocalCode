import { describe, it, expect } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager fixes its directory at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-delivered-'))
const { AgentRuntime } = await import('../../src/agent/AgentRuntime')
const { ConfigManager } = await import('../../src/config/ConfigManager')

/** A fake LM Studio answering each request with the next scripted turn. */
async function fakeServer(turns: unknown[][]) {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const chunks = turns.shift() ?? [{ choices: [{ delta: { content: 'DONE: out of script' } }] }]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, close: () => server.close() }
}

const call = (name: string, args: unknown) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]
const finish = [{ choices: [{ delta: { content: 'DONE: ok' } }] }]

interface Asked { reason: string; once?: boolean }

/** Runs one tool call in `dir`; every card is answered with "allow" and, where offered, "trust this folder". */
async function runOne(dir: string, name: string, args: unknown, delivered: boolean) {
  const srv = await fakeServer([call(name, args), finish])
  ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' } })
  const agent = new AgentRuntime()
  const asked: Asked[] = []
  const ran: unknown[] = []
  agent.on('confirm_required', (c: Asked) => { asked.push({ reason: c.reason, once: c.once }); setTimeout(() => agent.confirm(true, true), 5) })
  agent.on('tool_result', ({ result }: { result: unknown }) => ran.push(result))
  const done = new Promise((r) => agent.on('done', r))
  await agent.run('go', dir, [], 'build', [], 'chat1', { delivered })
  await done
  srv.close()
  return { asked, ran }
}

const tempDir = (name: string) => mkdtempSync(join(tmpdir(), `lc-delivered-${name}-`))

describe('a delivered turn never borrows the human\'s trust', () => {
  it('asks before a shell command in a trusted folder, with allow once or deny only', async () => {
    const dir = tempDir('trusted')
    ConfigManager.getInstance().trustPath(dir)
    const { asked, ran } = await runOne(dir, 'run_shell', { command: 'echo delivered' }, true)
    expect(asked).toEqual([{ reason: 'Shell: echo delivered', once: true }])
    expect(ran).toHaveLength(1)
  })

  it('the same command from the human runs without asking in the trusted folder', async () => {
    const dir = tempDir('trusted')
    ConfigManager.getInstance().trustPath(dir)
    const { asked, ran } = await runOne(dir, 'run_shell', { command: 'echo human' }, false)
    expect(asked).toEqual([])
    expect(ran).toHaveLength(1)
  })

  it('a "trust this folder" answer to a delivered card does not trust the folder', async () => {
    const dir = tempDir('untrusted')
    const { asked } = await runOne(dir, 'write_file', { path: 'x.txt', content: 'hi' }, true)
    expect(asked).toEqual([{ reason: 'Write file: x.txt', once: true }])
    expect(ConfigManager.getInstance().isTrusted(dir)).toBe(false)
  })
})

describe('language servers in a delivered turn', () => {
  it('start only in a trusted folder', async () => {
    const untrusted = await runOne(tempDir('lsp'), 'lsp_hover', { path: 'a.ts', line: 1, col: 1 }, true)
    expect(untrusted.asked).toEqual([])
    expect(untrusted.ran).toEqual([expect.objectContaining({ success: false, error: expect.stringMatching(/not trusted/) })])
    // The human's own turn in the same kind of folder goes on to the server (here: no such file).
    const human = await runOne(tempDir('lsp'), 'lsp_hover', { path: 'a.ts', line: 1, col: 1 }, false)
    expect(human.ran).toEqual([expect.objectContaining({ error: expect.not.stringMatching(/not trusted/) })])
    const dir = tempDir('lsp-trusted')
    ConfigManager.getInstance().trustPath(dir)
    const trusted = await runOne(dir, 'lsp_definition', { path: 'a.ts', line: 1, col: 1 }, true)
    expect(trusted.ran).toEqual([expect.objectContaining({ error: expect.not.stringMatching(/not trusted/) })])
  })
})

describe('run_tests runs the project\'s own code', () => {
  it('asks in an untrusted folder', async () => {
    const dir = tempDir('tests')
    const { asked } = await runOne(dir, 'run_tests', {}, false)
    expect(asked).toEqual([{ reason: 'Run tests', once: undefined }])
  })

  it('runs without asking in a trusted folder', async () => {
    const dir = tempDir('tests-trusted')
    ConfigManager.getInstance().trustPath(dir)
    const { asked, ran } = await runOne(dir, 'run_tests', {}, false)
    expect(asked).toEqual([])
    expect(ran).toHaveLength(1)
  })

  it('always asks in a delivered turn', async () => {
    const dir = tempDir('tests-delivered')
    ConfigManager.getInstance().trustPath(dir)
    const { asked } = await runOne(dir, 'run_tests', {}, true)
    expect(asked).toEqual([{ reason: 'Run tests', once: true }])
  })
})
