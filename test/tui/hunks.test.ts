// A change in several hunks on the permission card: arrows move, space leaves
// one out, y writes the rest. Runs the built app (npm run build).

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

const BASE = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', ''].join('\n')
const BOTH = BASE.replace('two', 'TWO').replace('nine', 'NINE')

/** A model that answers "change it" with `call`, and the tool's result with DONE (keeping what it was told). */
async function fakeModel(call: string, told: string[]): Promise<string> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Array<{ role: string; content: unknown }> = JSON.parse(body || '{}').messages ?? []
      const last = [...msgs].reverse().find((m) => m.role === 'user')?.content
      if (typeof last === 'string') told.push(last)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const content = typeof last === 'string' && /Task: change it/.test(last) ? call : 'DONE: ok'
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

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('hunks on the permission card', () => {
  it('space leaves the focused change out, y writes the others, and the model hears which', async () => {
    const told: string[] = []
    const url = await fakeModel(JSON.stringify({ tool: 'write_file', arguments: { path: 'file.txt', content: BOTH } }), told)
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-hunks-'))
    writeFileSync(join(cwd, 'file.txt'), BASE)
    const s = new Session({ home: homeFor(url), cwd })
    sessions.push(s)
    await s.until((t) => /Ask anything/.test(t))
    await s.wait(300)
    await s.type('change it')
    s.key(KEY.enter)
    const card = await s.until((t) => /change 2 of 2/.test(t) && /2 of 2 changes/.test(t), 15000)
    expect(card).toMatch(/change 1 of 2/)
    expect(card).toMatch(/y allow/)
    // Past the card's first moment, when it takes no answer.
    await s.wait(500)
    s.key(KEY.down)
    await s.wait(150)
    await s.type(' ')
    await s.until((t) => /1 of 2 changes/.test(t) && /left out/.test(t))
    // Space again takes it back, and again leaves it out (a press, not a held key: apart in time).
    await s.wait(200)
    await s.type(' ')
    await s.until((t) => /2 of 2 changes/.test(t))
    await s.wait(200)
    await s.type(' ')
    await s.until((t) => /1 of 2 changes/.test(t))
    await s.wait(200)
    await s.type('y')
    await s.until(() => readFileSync(join(cwd, 'file.txt'), 'utf8') !== BASE, 15000)
    expect(readFileSync(join(cwd, 'file.txt'), 'utf8')).toBe(BASE.replace('two', 'TWO'))
    await s.until(() => told.some((m) => /rejected change 2 at line 9/.test(m)), 15000)
  }, 40000)

  it('with every change left out, y does nothing and n denies', async () => {
    const url = await fakeModel(JSON.stringify({ tool: 'write_file', arguments: { path: 'file.txt', content: BOTH } }), [])
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-hunks-'))
    writeFileSync(join(cwd, 'file.txt'), BASE)
    const s = new Session({ home: homeFor(url), cwd })
    sessions.push(s)
    await s.until((t) => /Ask anything/.test(t))
    await s.wait(300)
    await s.type('change it')
    s.key(KEY.enter)
    await s.until((t) => /change 2 of 2/.test(t), 15000)
    await s.wait(500)
    await s.type(' ')
    await s.wait(150)
    s.key(KEY.down)
    await s.wait(150)
    await s.type(' ')
    await s.until((t) => /no change taken, n denies/.test(t))
    await s.type('y')
    await s.wait(400)
    expect(await s.text()).toMatch(/no change taken/)
    await s.type('n')
    await s.until((t) => /denied/i.test(t) && !/no change taken/.test(t), 15000)
    expect(readFileSync(join(cwd, 'file.txt'), 'utf8')).toBe(BASE)
  }, 40000)
})
