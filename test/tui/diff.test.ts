// /diff in the terminal: what the agent changed in this chat, comments on
// lines sent to it as your message, and a file taken back after asking. Runs
// the built app (npm run build) against a fake model that writes a file.

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const sessions: Session[] = []
const servers: Server[] = []
const seen: string[] = []

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

/** "make X" writes notes.txt with two lines; anything else gets DONE. Keeps what it was asked. */
async function fakeModel(): Promise<string> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Array<{ role: string; content: unknown }> = JSON.parse(body || '{}').messages ?? []
      const last = String([...msgs].reverse().find((m) => m.role === 'user')?.content ?? '')
      seen.push(last)
      const task = /Task: make (\w+)/.exec(last)
      const content = task && !/result:/.test(last)
        ? JSON.stringify({ tool: 'write_file', arguments: { path: 'notes.txt', content: `${task[1]}\nsecond line\n` } })
        : 'DONE: wrote it'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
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

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('/diff in the TUI', () => {
  it('shows the chat\'s changes, sends comments on lines as your message, and reverts a file after asking', async () => {
    const url = await fakeModel()
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-diff-'))
    const s = new Session({ home: homeFor(url), cwd })
    sessions.push(s)
    await s.until((t) => /Ask anything/.test(t))
    await s.wait(300)

    await s.type('make one')
    s.key(KEY.enter)
    await s.until((t) => /Waiting for you/.test(t), 15000)
    await s.wait(500)
    await s.type('y')
    await s.until((t) => /wrote it/.test(t) && !/Waiting for you/.test(t), 15000)
    await s.wait(300)

    await s.type('/diff')
    s.key(KEY.enter)
    const popup = await s.until((t) => /change 1, lines 1 to 2/.test(t))
    expect(popup).toMatch(/1 file changed by the agent in this chat: \+2 -0/)
    expect(popup).toMatch(/notes\.txt {2}added {2}\+2 -0/)
    expect(popup).toMatch(/\+ {4}2 {2}second line/)
    s.key(KEY.esc)
    await s.wait(300)

    await s.type('/diff comment notes.txt:2 Say what the second line is for')
    s.key(KEY.enter)
    await s.until((t) => /1 comment waiting; \/diff send sends them to the agent/.test(t))
    await s.type('/diff send')
    s.key(KEY.enter)
    await s.until((t) => /Comments on your changes/.test(t), 15000)
    await s.until(() => seen.some((m) => /notes\.txt, line 2:/.test(m) && /Say what the second line is for/.test(m)), 15000)
    await s.wait(500)

    await s.type('/diff revert notes.txt')
    s.key(KEY.enter)
    await s.until((t) => /Delete notes\.txt, which the agent made\?/.test(t), 15000)
    await s.wait(500)
    await s.type('y')
    await s.until((t) => /the file the agent made is gone/.test(t), 15000)
    expect(existsSync(join(cwd, 'notes.txt'))).toBe(false)
  }, 90000)
})
