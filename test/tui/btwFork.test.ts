// /btw and /fork in the built app (npm run build first). The model is a small
// fake server on this machine: a side question is answered from what the chat
// said, and nothing of it reaches the next request of the chat.

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const RIGHT = '\x1b[C'
const sessions: Session[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

/** Answers a side question with "Side answer N", anything else with "DONE: Main answer". Keeps every request's messages. */
async function fakeModel() {
  const requests: Array<Array<{ role: string; content: string }>> = []
  let asides = 0
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs = (JSON.parse(body || '{}').messages ?? []) as Array<{ role: string; content: string }>
      requests.push(msgs)
      const last = String([...msgs].reverse().find((m) => m.role === 'user')?.content ?? '')
      const content = /Side question/.test(last) ? `Side answer ${++asides}` : 'DONE: Main answer'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, requests }
}

function homeFor(url: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  writeFileSync(file, JSON.stringify(cfg))
  return home
}

const start = async (home: string) => {
  const s = new Session({ home, cwd: mkdtempSync(join(tmpdir(), 'localcode-cwd-')) })
  sessions.push(s)
  await s.until((t) => /Ask anything/.test(t))
  await s.wait(300)
  return s
}

const send = async (s: Session, text: string) => {
  await s.type(text)
  s.key(KEY.enter)
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('tui /btw and /fork', () => {
  it('/btw answers in a card, pages, closes with esc, and stays out of the chat', async () => {
    const model = await fakeModel()
    const s = await start(homeFor(model.url))
    await send(s, 'remember the word apple')
    await s.until((t) => /Main answer/.test(t), 15000)

    await send(s, '/btw which word?')
    await s.until((t) => /Side answer 1/.test(t), 15000)
    const card = await s.text()
    expect(card).toMatch(/btw/)
    expect(card).toMatch(/which word\?/)
    expect(card).toMatch(/not kept in the chat/)
    // The side question saw the chat.
    const aside = model.requests.at(-1)!.map((m) => m.content).join('\n')
    expect(aside).toContain('remember the word apple')
    expect(aside).toContain('which word?')

    // A second one: the card pages between them, and the follow-up saw the first.
    s.key(KEY.esc)
    await s.until((t) => !/Side answer 1/.test(t), 5000)
    await send(s, '/btw and its colour?')
    await s.until((t) => /Side answer 2/.test(t) && /2 of 2/.test(t), 15000)
    expect(model.requests.at(-1)!.map((m) => m.content).join('\n')).toContain('which word?')
    s.key(KEY.left)
    await s.until((t) => /1 of 2/.test(t) && /Side answer 1/.test(t), 5000)
    s.key(RIGHT)
    await s.until((t) => /2 of 2/.test(t), 5000)
    s.key(KEY.esc)
    await s.until((t) => !/2 of 2/.test(t), 5000)

    // The next task's request holds none of it.
    await send(s, 'go on')
    const asks = (r: Array<{ content: string }>) => r.map((m) => m.content).join('\n')
    const isNext = (r: Array<{ content: string }>) => /go on/.test(asks(r))
    await s.until(() => model.requests.some(isNext), 15000)
    const next = asks(model.requests.find(isNext)!)
    expect(next).toContain('remember the word apple')
    expect(next).not.toContain('which word?')
    expect(next).not.toContain('Side answer')
  }, 60000)

  it('/fork goes on in a copy and keeps the original as a session', async () => {
    const model = await fakeModel()
    const home = homeFor(model.url)
    const s = await start(home)
    await send(s, 'first task')
    await s.until((t) => /Main answer/.test(t), 15000)
    await send(s, '/fork')
    await s.until((t) => /You are in the fork now/.test(t), 10000)
    expect(await s.text()).toMatch(/\/session load first-task/)
    const saved = readdirSync(join(home, '.localcode', 'sessions')).filter((f) => !f.startsWith('autosave-'))
    expect(saved).toEqual(['first-task.json'])
    expect(readFileSync(join(home, '.localcode', 'sessions', 'first-task.json'), 'utf8')).toContain('first task')

    await send(s, '/fork 5')
    await s.until((t) => /There is no message 5 of yours/.test(t), 10000)
  }, 60000)
})
