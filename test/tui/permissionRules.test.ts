// The permission rules in the terminal: "a" on a card stores a rule, and
// /permissions lists, adds and removes them. Runs the built app (npm run build).

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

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

/** A model that answers the task "run it" with `call`, and everything else (the tool's result) with DONE. */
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

function homeFor(url: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  writeFileSync(file, JSON.stringify(cfg))
  return home
}

const config = (home: string) => JSON.parse(readFileSync(join(home, '.localcode', 'config.json'), 'utf8'))

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('permission rules in the TUI', () => {
  it('"a" on a card allows the command for good, without trusting the folder', async () => {
    const url = await fakeModel('{"tool": "run_shell", "arguments": {"command": "echo rule-made"}}')
    const home = homeFor(url)
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-rules-'))
    const s = await start({ home, cwd })
    await s.type('run it')
    s.key(KEY.enter)
    const card = await s.until((t) => /Waiting for you/.test(t) && /always allow echo rule-made/.test(t), 15000)
    expect(card).toMatch(/t trust this folder/)
    // Past the card's first moment, when it takes no answer.
    await s.wait(500)
    await s.type('a')
    await s.until((t) => /rule-made/.test(t.split('├─ run')[1] ?? ''), 15000)
    const cfg = config(home)
    expect(cfg.permissions.allow).toEqual(['shell(echo rule-made)'])
    expect(cfg.trustedPaths).toEqual([])
  }, 40000)

  it('/permissions adds, lists and removes rules', async () => {
    const home = makeHome()
    const s = await start({ home, cwd: mkdtempSync(join(tmpdir(), 'localcode-rules-')) })
    await s.type('/permissions deny shell(rm -rf:*)')
    s.key(KEY.enter)
    await s.until((t) => /Deny rule added: shell\(rm -rf:\*\)/.test(t))
    expect(config(home).permissions.deny).toEqual(['shell(rm -rf:*)'])
    await s.type('/permissions')
    s.key(KEY.enter)
    await s.until((t) => /Your rules/.test(t) && /deny\s+shell\(rm -rf:\*\)/.test(t))
    s.key(KEY.esc)
    await s.wait(200)
    await s.type('/permissions remove shell(rm -rf:*)')
    s.key(KEY.enter)
    await s.until((t) => /Rule removed: shell\(rm -rf:\*\)/.test(t))
    expect(config(home).permissions.deny).toEqual([])
  }, 30000)
})
