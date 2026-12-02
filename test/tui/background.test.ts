// Background commands in the terminal: the agent starts one, the footer says
// so, /jobs lists it, and quitting LocalCode ends it with its whole tree.
// Runs the built app (npm run build).

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const sessions: Session[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

/** A model that answers the task "start it" with `call`, and everything else with DONE. */
async function fakeModel(call: string): Promise<string> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Array<{ role: string; content: unknown }> = JSON.parse(body || '{}').messages ?? []
      const last = [...msgs].reverse().find((m) => m.role === 'user')?.content
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const content = typeof last === 'string' && /Task: start it/.test(last) ? call : 'DONE: started'
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('background commands in the TUI', () => {
  it('show in the footer and in /jobs, and end when LocalCode quits', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-bg-'))
    // Writes its pid where the test can read it, then waits forever.
    const command = `node -e "require('fs').writeFileSync('pid.txt', String(process.pid)); console.log('server ready'); setInterval(() => {}, 1000)"`
    const url = await fakeModel(JSON.stringify({ tool: 'run_shell', arguments: { command, background: true } }))
    const home = makeHome()
    const file = join(home, '.localcode', 'config.json')
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
    cfg.trustedPaths = [cwd]
    writeFileSync(file, JSON.stringify(cfg))

    const s = new Session({ home, cwd, cols: 120 })
    sessions.push(s)
    await s.until((t) => /Ask anything/.test(t))
    await s.wait(300)
    await s.type('start it')
    s.key(KEY.enter)
    await s.until((t) => /started/.test(t) && /1 in background/.test(t), 20000)
    const start = Date.now()
    while (!existsSync(join(cwd, 'pid.txt')) && Date.now() - start < 8000) await s.wait(50)
    const pid = Number(readFileSync(join(cwd, 'pid.txt'), 'utf8'))
    expect(alive(pid)).toBe(true)

    await s.type('/jobs')
    s.key(KEY.enter)
    const list = await s.until((t) => /1 running/.test(t) && /bg1/.test(t))
    expect(list).toMatch(/bg1\s+running \d+s/)
    s.key(KEY.esc)
    await s.wait(300)

    await s.quit()
    const gone = Date.now()
    while (alive(pid) && Date.now() - gone < 8000) await s.wait(100)
    expect(alive(pid)).toBe(false)
  }, 60000)
})
