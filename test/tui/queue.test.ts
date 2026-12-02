// Messages while the agent works, in the built app: enter queues, tab steers,
// ctrl+c pauses what waits and enter on an empty prompt sends it. Run
// `npm run build` first. The model is a small fake server on this machine.

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server, type ServerResponse } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const sessions: Session[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

const start = async (home: string) => {
  const s = new Session({ home, cwd: mkdtempSync(join(tmpdir(), 'localcode-cwd-')) })
  sessions.push(s)
  await s.until((t) => /Ask anything/.test(t))
  await s.wait(300)
  return s
}

/**
 * An OpenAI-style model server. `reply` gets the last user message and returns
 * the answer; 'hold' streams "Working on it" and keeps the request open until
 * release() (a turn that runs until the test lets it end).
 */
async function fakeModel(reply: (user: string) => string | 'hold') {
  const seen: string[] = []
  const held: ServerResponse[] = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) return void res.writeHead(404).end()
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Array<{ role: string; content: unknown }> = JSON.parse(body).messages
      const last = [...msgs].reverse().find((m) => m.role === 'user')?.content
      const text = typeof last === 'string' ? last : JSON.stringify(last)
      seen.push(text)
      const answer = reply(text)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (content: string) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      if (answer === 'hold') { chunk('Working on it'); held.push(res); return }
      chunk(answer)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  /** Ends the held request with `answer` (a tool call or DONE:). */
  const release = (answer: string) => {
    const res = held.shift()!
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`)
    res.end('data: [DONE]\n\n')
  }
  return { url: `http://127.0.0.1:${port}/v1`, seen, release }
}

function modelHome(url: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  writeFileSync(file, JSON.stringify(cfg))
  return home
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('tui queue and steer', () => {
  it('enter queues while the agent works, and the message goes out when the turn ends', async () => {
    const model = await fakeModel((u) => (/take your time/.test(u) ? 'hold' : 'DONE: Second done.'))
    const s = await start(modelHome(model.url))
    await s.type('please take your time')
    s.key(KEY.enter)
    await s.until((t) => /Working on it/.test(t), 15000)
    await s.type('and then the readme')
    s.key(KEY.enter)
    const t = await s.until((x) => /◇ queued\s+and then the readme/.test(x))
    expect(t).toMatch(/tab steer/)
    // Not sent while the turn runs.
    expect(model.seen.some((u) => /readme/.test(u))).toBe(false)
    model.release('DONE: First done.')
    await s.until((x) => /Second done\./.test(x), 15000)
    expect(model.seen.at(-1)).toMatch(/and then the readme/)
    expect(await s.text()).not.toMatch(/◇ queued/)
  }, 40000)

  it('ctrl+c pauses the queue instead of dropping it; enter on an empty prompt sends it', async () => {
    const model = await fakeModel((u) => (/take your time/.test(u) ? 'hold' : 'DONE: Resumed fine.'))
    const s = await start(modelHome(model.url))
    await s.type('please take your time')
    s.key(KEY.enter)
    await s.until((t) => /Working on it/.test(t), 15000)
    await s.type('queued after stop')
    s.key(KEY.enter)
    await s.until((x) => /◇ queued\s+queued after stop/.test(x))
    s.key(KEY.ctrlC)
    const t = await s.until((x) => /Aborted\./.test(x) && /paused\s+↵ send/.test(x))
    expect(t).toMatch(/◇ queued\s+queued after stop/)
    await s.wait(500)
    expect(model.seen.some((u) => /queued after stop/.test(u))).toBe(false)
    s.key(KEY.enter)
    await s.until((x) => /Resumed fine\./.test(x), 15000)
    expect(model.seen.at(-1)).toMatch(/queued after stop/)
  }, 40000)

  it('up on an empty prompt takes a queued message back to edit it', async () => {
    const model = await fakeModel(() => 'hold')
    const s = await start(modelHome(model.url))
    await s.type('please take your time')
    s.key(KEY.enter)
    await s.until((t) => /Working on it/.test(t), 15000)
    await s.type('fix the typo')
    s.key(KEY.enter)
    await s.until((x) => /◇ queued\s+fix the typo/.test(x))
    s.key(KEY.up)
    const t = await s.until((x) => /▍ fix the typo/.test(x))
    expect(t).not.toMatch(/◇ queued/)
  }, 40000)

  it('tab steers: the model gets the message before its next step, and it shows as steering', async () => {
    const model = await fakeModel((u) => (/please list/.test(u) ? 'hold' : /\[User message during task\]: look in docs/.test(u) ? 'DONE: Steered.' : 'DONE: Not steered.'))
    const s = await start(modelHome(model.url))
    await s.type('please list the files')
    s.key(KEY.enter)
    await s.until((t) => /Working on it/.test(t), 15000)
    await s.type('look in docs')
    s.key(KEY.tab)
    await s.until((x) => /◇ steer\s+look in docs/.test(x) && /next step/.test(x))
    // The model asked for a read-only step: it runs, and the next request carries the steer.
    model.release('{"tool": "list_files", "arguments": {"path": "."}}')
    const t = await s.until((x) => /Steered\./.test(x), 15000)
    expect(t).toMatch(/you, steering/)
    expect(t).not.toMatch(/◇ steer/)
  }, 40000)
})
