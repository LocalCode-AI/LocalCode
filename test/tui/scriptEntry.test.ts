// `localcode --json` end to end: the built binary against a fake LM Studio
// server. stdout carries exactly one JSON object, a permission without --allow
// is denied, and the exit code says how it went. Needs `npm run build` first
// (`npm run test:tui` does that).

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawn } from 'child_process'
import { ROOT } from './harness'

const ENTRY = join(ROOT, 'dist', 'localcode.js')

/** A chat/completions server: the first reply is a write_file call, the next ones DONE. */
function fakeModel(): Promise<{ server: Server; url: string; requests: () => number }> {
  let calls = 0
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (!req.url?.includes('chat/completions')) { res.writeHead(404); res.end('{}'); return }
      calls++
      const text = calls === 1
        ? '{"tool": "write_file", "arguments": {"path": "hello.txt", "content": "hi"}}'
        : 'DONE: Wrote hello.txt.'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests: () => calls })
  }))
}

function runCli(url: string, argv: string[]): Promise<{ code: number | null; out: string; err: string; proj: string }> {
  const home = mkdtempSync(join(tmpdir(), 'localcode-script-'))
  mkdirSync(join(home, '.localcode'))
  writeFileSync(join(home, '.localcode', 'config.json'), JSON.stringify({ llm: { provider: 'lmstudio', model: 'fake', baseURL: url, toolMode: 'text' } }))
  const proj = mkdtempSync(join(tmpdir(), 'localcode-script-proj-'))
  const child = spawn(process.execPath, [ENTRY, ...argv], {
    cwd: proj,
    env: { ...process.env, LOCALCODE_HOME: home, USERPROFILE: home, HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { err += d })
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, out, err, proj })))
}

describe.skipIf(!existsSync(ENTRY))('localcode --json', () => {
  let server: Server | null = null
  afterEach(() => { server?.close(); server = null })

  it('denies a file change without --allow: one JSON object on stdout, exit 1', async () => {
    const fake = await fakeModel()
    server = fake.server
    const { code, out, err, proj } = await runCli(fake.url, ['--json', 'write', 'hello.txt'])
    expect(code).toBe(1)
    const r = JSON.parse(out)
    expect(r).toMatchObject({ stopReason: 'denied', toolCalls: [{ tool: 'write_file', status: 'denied' }] })
    expect(err).toContain('--allow edit')
    expect(existsSync(join(proj, 'hello.txt'))).toBe(false)
  }, 30000)

  it('runs it with --allow edit and exits 0', async () => {
    const fake = await fakeModel()
    server = fake.server
    const { code, out, proj } = await runCli(fake.url, ['--json', '--allow', 'edit', 'write', 'hello.txt'])
    expect(code).toBe(0)
    expect(JSON.parse(out)).toMatchObject({ result: 'Wrote hello.txt.', stopReason: 'end_turn', toolCalls: [{ tool: 'write_file', title: 'write hello.txt', status: 'completed' }] })
    expect(readFileSync(join(proj, 'hello.txt'), 'utf8')).toBe('hi')
    expect(fake.requests()).toBe(2)
  }, 30000)

  it('--json-stream: every stdout line is JSON, the result last', async () => {
    const fake = await fakeModel()
    server = fake.server
    const { code, out } = await runCli(fake.url, ['--json-stream', '--allow', 'edit', 'write', 'hello.txt'])
    expect(code).toBe(0)
    const lines = out.trim().split('\n').map((l) => JSON.parse(l))
    expect(lines.at(-1)).toMatchObject({ type: 'result', stopReason: 'end_turn' })
  }, 30000)

  it('bad arguments: usage on stderr, nothing on stdout, exit 2', async () => {
    const { code, out, err } = await runCli('http://127.0.0.1:9/v1', ['--json'])
    expect(code).toBe(2)
    expect(out).toBe('')
    expect(err).toContain('No task given.')
  }, 30000)
})
