// /threads in the terminal: the model proposes a plan, the user starts it, the
// threads run one at a time and report back, and the coordinator's view hangs
// above the prompt. Runs the built app (npm run build) against a fake model.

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

/** A text-mode model: the coordinator proposes two threads, each thread reports, the coordinator sums up. */
async function fakeModel(): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Msg[] = JSON.parse(body || '{}').messages ?? []
      const last = String([...msgs].reverse().find((m) => m.role === 'user')?.content ?? '')
      asked.push(last.slice(0, 80))
      let content: string
      if (last.includes('call threads_start once')) {
        content = JSON.stringify({ tool: 'threads_start', arguments: { threads: [
          { title: 'Alpha file', task: 'Create alpha.txt' },
          { title: 'Beta file', task: 'Create beta.txt' },
        ] } })
      } else if (last.startsWith('Tool "threads_start" result')) content = 'DONE: I proposed two threads.'
      else if (last.includes('You work on one thread')) content = `DONE: Finished ${/Create (\w+)\.txt/.exec(last)?.[1] ?? 'it'}.`
      else if (last.includes('Message from the agent "threads"')) content = 'DONE: Both threads are finished.'
      else content = 'DONE: ok'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, asked }
}

function homeFor(url: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  writeFileSync(file, JSON.stringify(cfg))
  return home
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('/threads in the TUI', () => {
  it('proposes a plan, starts it on /threads start, and shows the threads above the prompt', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-threads-'))
    const { url } = await fakeModel()
    const s = new Session({ home: homeFor(url), cwd, cols: 120, rows: 36 })
    sessions.push(s)
    await s.until((t) => /Ask anything/.test(t))
    await s.wait(300)
    await s.type('/threads Two files')
    s.key(KEY.enter)
    // The plan, with how to start it; nothing runs yet.
    const proposed = await s.until((t) => /Proposed plan, 2 threads/.test(t) && /\/threads start to start it/.test(t), 20000)
    expect(proposed).toMatch(/1\. Alpha file/)
    expect(proposed).toMatch(/◇ threads\s+Two files/)
    expect(proposed).toMatch(/plan of 2 · \/threads start/)
    await s.wait(300)
    await s.type('/threads start')
    s.key(KEY.enter)
    // One at a time; each reports to the coordinator, which sums up at the end.
    const done = await s.until((t) => /Both threads are finished\./.test(t), 30000)
    expect(done).toMatch(/Thread 1 "Alpha file" is done\./)
    expect(done).toMatch(/Thread 2 "Beta file" is done\./)
    expect(done).toMatch(/2 done · \/threads to review/)
    // Not a git repository: the threads say they worked in the folder.
    await s.wait(300)
    await s.type('/threads 2')
    s.key(KEY.enter)
    const detail = await s.until((t) => /Agent: LocalCode/.test(t), 10000)
    expect(detail).toMatch(/No separate branch: This folder is not a git repository/)
    expect(detail).toMatch(/Finished beta\./)
  }, 90000)
})
