// MCP servers in the terminal: /mcp lists them, a tool call asks with server,
// tool and arguments, and a project's own server asks once before it starts.
// Runs the built app (npm run build) against a fake model and a fake MCP server.

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const FAKE = resolve(__dirname, '../fixtures/fake-mcp-server.mjs')
const fake = { command: process.execPath, args: [FAKE] }

const sessions: Session[] = []
const servers: Server[] = []
const start = async (opts: ConstructorParameters<typeof Session>[0] = {}) => {
  const s = new Session(opts)
  sessions.push(s)
  await s.until((t) => /Ask anything/.test(t))
  await s.wait(300)
  return s
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

/** A model that answers the task "run it" with `call`, and everything else with DONE. */
async function fakeModel(call: string): Promise<string> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Array<{ role: string; content: unknown }> = JSON.parse(body || '{}').messages ?? []
      const last = [...msgs].reverse().find((m) => m.role === 'user')?.content
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const content = typeof last === 'string' && /Task: run it/.test(last) ? call : 'DONE: ok'
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
}

function homeWith(extra: Record<string, unknown>, url?: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  if (url) cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  writeFileSync(file, JSON.stringify({ ...cfg, ...extra }))
  return home
}

const config = (home: string) => JSON.parse(readFileSync(join(home, '.localcode', 'config.json'), 'utf8'))

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('MCP servers in the TUI', () => {
  it('/mcp lists a server, its state and its tools, and turns it off', async () => {
    const home = homeWith({ mcpServers: { fake } })
    const s = await start({ home, cwd: mkdtempSync(join(tmpdir(), 'localcode-mcp-')) })
    await s.type('/mcp')
    s.key(KEY.enter)
    await s.until((t) => /fake\s+connected\s+user\s+6 tools/.test(t) && /echo, fail, slow/.test(t), 15000)
    s.key(KEY.esc)
    await s.wait(200)
    await s.type('/tools')
    s.key(KEY.enter)
    await s.until((t) => /What the agent can use/.test(t), 10000)
    // The MCP tools come last: page down to them.
    s.key('\x1b[6~')
    await s.wait(150)
    s.key('\x1b[6~')
    await s.until((t) => /From MCP servers/.test(t) && /mcp__fake__echo/.test(t), 10000)
    s.key(KEY.esc)
    await s.wait(200)
    await s.type('/mcp off fake')
    s.key(KEY.enter)
    await s.until((t) => /fake\s+off\s+user/.test(t), 10000)
    expect(config(home).mcp.disabled).toEqual(['user:fake'])
  }, 40000)

  it('a tool call asks with server, tool and arguments, offers "always allow this tool" and no folder trust', async () => {
    const url = await fakeModel('{"tool": "mcp__fake__echo", "arguments": {"text": "from-mcp"}}')
    const home = homeWith({ mcpServers: { fake } }, url)
    const s = await start({ home, cwd: mkdtempSync(join(tmpdir(), 'localcode-mcp-')) })
    await s.type('run it')
    s.key(KEY.enter)
    const card = await s.until((t) => /Waiting for you/.test(t) && /MCP server fake: echo/.test(t), 20000)
    expect(card).toMatch(/a always allow this tool/)
    expect(card).not.toMatch(/trust this folder/)
    await s.wait(500)
    await s.type('a')
    // The step shows, its output folded.
    await s.until((t) => /fake:\s+echo/.test(t) && /│ ok/.test(t), 15000)
    expect(config(home).permissions.allow).toEqual(['mcp__fake__echo'])
    expect(config(home).trustedPaths).toEqual([])
  }, 50000)

  it('a project\'s server in a trusted folder asks once before it starts', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-mcp-proj-'))
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { proj: fake } }))
    const url = await fakeModel('DONE: fine')
    const home = homeWith({ trustedPaths: [cwd] }, url)
    const s = await start({ home, cwd })
    await s.type('hello there, what is in this folder')
    s.key(KEY.enter)
    const card = await s.until((t) => /This project wants to start the MCP server proj/.test(t), 20000)
    expect(card).not.toMatch(/always allow/)
    await s.wait(500)
    await s.type('y')
    await s.until((t) => /Starting the MCP server proj/.test(t), 15000)
    expect(config(home).mcp.approved).toHaveLength(1)
  }, 50000)
})
