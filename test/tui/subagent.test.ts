// Subagents in the terminal: the task step shows the subagent's own steps as
// an indented branch while it runs, folds them away once it is done and shows
// its report; a step of a subagent that asks says so on the card.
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

type Msg = { role: string; content: string }

/**
 * A text-mode model. The main agent hands `task` to a subagent; the subagent
 * makes `step`, waits `slowMs` before its report and then reports.
 */
async function fakeModel(task: object, step: object, slowMs: number): Promise<string> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Msg[] = JSON.parse(body || '{}').messages ?? []
      const child = String(msgs[0]?.content ?? '').includes('a LocalCode subagent')
      const last = String([...msgs].reverse().find((m) => m.role === 'user')?.content ?? '')
      let content: string
      let delay = 0
      if (child) {
        if (last.startsWith('Task:')) content = JSON.stringify(step)
        else { content = 'DONE: The port is 8080, in config.ts line 1.'; delay = slowMs }
      } else {
        content = last.startsWith('Task:') ? JSON.stringify(task) : 'DONE: It is 8080.'
      }
      setTimeout(() => {
        if (res.destroyed) return
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      }, delay)
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
}

function homeFor(url: string, trusted: string[]): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  cfg.trustedPaths = trusted
  writeFileSync(file, JSON.stringify(cfg))
  return home
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('subagents in the TUI', () => {
  it('show the steps as a branch while it runs, then fold them and show the report', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-sub-'))
    writeFileSync(join(cwd, 'config.ts'), 'export const port = 8080\n')
    const url = await fakeModel(
      { tool: 'task', arguments: { agent: 'explore', description: 'find the port', prompt: 'Where is the port set?' } },
      { tool: 'read_file', arguments: { path: 'config.ts' } },
      2500,
    )
    const s = new Session({ home: homeFor(url, [cwd]), cwd, cols: 110 })
    sessions.push(s)
    await s.until((t) => /Ask anything/.test(t))
    await s.wait(300)
    await s.type('which port?')
    s.key(KEY.enter)
    // While it runs: the task row and the subagent's step indented below it.
    const running = await s.until((t) => /agent\s+explore: find the port/.test(t) && /└─ read\s+config\.ts/.test(t), 20000)
    expect(running).toMatch(/1 step/)
    // Done: the steps fold away, the report shows under the row.
    const done = await s.until((t) => /It is 8080\./.test(t), 20000)
    expect(done).toMatch(/✓ 1 step/)
    expect(done).toMatch(/The port is 8080, in config\.ts line 1\./)
    expect(done).not.toMatch(/└─ read/)
  }, 60000)

  it('mark a subagent\'s permission card', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-sub-'))
    const url = await fakeModel(
      { tool: 'task', arguments: { agent: 'general', description: 'write notes', prompt: 'Write notes.txt' } },
      { tool: 'write_file', arguments: { path: 'notes.txt', content: 'hi' } },
      0,
    )
    const s = new Session({ home: homeFor(url, []), cwd, cols: 110 })
    sessions.push(s)
    await s.until((t) => /Ask anything/.test(t))
    await s.wait(300)
    await s.type('write the notes')
    s.key(KEY.enter)
    await s.until((t) => /permission from subagent general/.test(t) && /notes\.txt/.test(t), 20000)
    await s.wait(600)
    await s.type('y')
    await s.until((t) => /It is 8080\./.test(t), 20000)
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('hi')
  }, 60000)
})
