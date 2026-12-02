// /goal in the built app: the agent works toward a goal over several turns, a
// short check after each one decides whether it goes on, and the line above the
// prompt says where the goal stands. Run `npm run build` first. The model is a
// small fake server on this machine; nothing leaves it.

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

const start = async (home: string, cwd = mkdtempSync(join(tmpdir(), 'localcode-cwd-')), args: string[] = []) => {
  const s = new Session({ home, cwd, args, cols: 110 })
  sessions.push(s)
  await s.until((t) => /Ask anything|goal/.test(t))
  await s.wait(300)
  return s
}

const CHECK = /Is the goal reached\?/

/**
 * An OpenAI-style model server. `work` answers the agent's turns ('hold' keeps the request open);
 * `check` answers the goal's checks, by how many came before.
 */
async function fakeModel(work: (user: string) => string | 'hold', check: (n: number) => string) {
  const seen: string[] = []
  const checks: string[] = []
  const held: ServerResponse[] = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) return void res.writeHead(404).end()
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Array<{ role: string; content: unknown }> = JSON.parse(body).messages
      const last = [...msgs].reverse().find((m) => m.role === 'user')?.content
      const text = typeof last === 'string' ? last : JSON.stringify(last)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (content: string) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      if (CHECK.test(text)) {
        checks.push(text)
        chunk(check(checks.length))
        return void res.end('data: [DONE]\n\n')
      }
      seen.push(text)
      const answer = work(text)
      if (answer === 'hold') { chunk('Working on it'); held.push(res); return }
      chunk(answer)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  return { url: `http://127.0.0.1:${port}/v1`, seen, checks }
}

function modelHome(url: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  writeFileSync(file, JSON.stringify(cfg))
  return home
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('tui goal', () => {
  it('works over several turns until the check finds the goal met, with the line above the prompt', async () => {
    let n = 0
    const model = await fakeModel(() => `DONE: Did step ${++n}.`, (k) => (k < 2 ? 'NOT MET: the second half is missing' : 'MET: both halves are written'))
    const s = await start(modelHome(model.url))
    await s.type('/goal write both halves --steps 5')
    s.key(KEY.enter)
    const t = await s.until((x) => /◆ goal\s+write both halves\s+met · step 2 of 5/.test(x), 20000)
    expect(t).toMatch(/Goal set: write both halves/)
    expect(t).toMatch(/Goal not met yet: the second half is missing/)
    expect(model.seen[0]).toMatch(/Work toward this goal.*write both halves/)
    expect(model.seen[1]).toMatch(/not reached yet: the second half is missing/)
    expect(model.seen).toHaveLength(2)
  }, 40000)

  it('stops when the steps are used up', async () => {
    const model = await fakeModel(() => 'DONE: Tried.', () => 'NOT MET: still failing')
    const s = await start(modelHome(model.url))
    await s.type('/goal make it green --steps 2')
    s.key(KEY.enter)
    await s.until((x) => /◆ goal\s+make it green\s+budget used up · step 2 of 2/.test(x), 20000)
    await s.wait(600)
    expect(model.seen).toHaveLength(2)
  }, 40000)

  it('ctrl+c pauses the goal; it comes back paused with /continue after a restart', async () => {
    const model = await fakeModel(() => 'hold', () => 'NOT MET: x')
    const home = modelHome(model.url)
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-cwd-'))
    const s = await start(home, cwd)
    await s.type('/goal keep going')
    s.key(KEY.enter)
    await s.until((x) => /Working on it/.test(x) && /◆ goal\s+keep going\s+working/.test(x), 15000)
    s.key(KEY.ctrlC)
    await s.until((x) => /◆ goal\s+keep going\s+paused/.test(x))
    await s.wait(900)
    await s.quit()

    const again = await start(home, cwd)
    await again.type('/continue')
    again.key(KEY.enter)
    const t = await again.until((x) => /◆ goal\s+keep going\s+paused/.test(x), 15000)
    expect(t).not.toMatch(/Working on it\s*$/)
    await again.type('/goal')
    again.key(KEY.enter)
    await again.until((x) => /\/goal resume goes on/.test(x))
    await again.wait(500)
    // Nothing ran on its own after the restart.
    expect(model.seen).toHaveLength(1)
  }, 60000)
})
