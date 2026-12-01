// /rewind in the terminal: esc esc or /rewind lists your messages, and going
// back takes the chat, the files or both to before one. Runs the built app
// (npm run build) against a fake model that writes a file in each task.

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

/** "make one" writes notes.txt with "one", "make two" with "two"; a tool result gets DONE. */
async function fakeModel(): Promise<string> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msgs: Array<{ role: string; content: unknown }> = JSON.parse(body || '{}').messages ?? []
      const last = String([...msgs].reverse().find((m) => m.role === 'user')?.content ?? '')
      const task = /Task: make (\w+)/.exec(last)
      const content = task && !/result:/.test(last)
        ? JSON.stringify({ tool: 'write_file', arguments: { path: 'notes.txt', content: task[1] } })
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

/** Sends `text` and allows the file write it asks for. */
async function task(s: Session, text: string, cwd: string, expect: string) {
  await s.type(text)
  s.key(KEY.enter)
  await s.until((t) => /Waiting for you/.test(t), 15000)
  await s.wait(500)
  await s.type('y')
  await s.until(() => existsSync(join(cwd, 'notes.txt')) && readFileSync(join(cwd, 'notes.txt'), 'utf8') === expect, 15000)
  await s.until((t) => /wrote it/.test(t) && !/Waiting for you/.test(t), 15000)
  await s.wait(300)
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('/rewind in the TUI', () => {
  it('esc esc goes back to a message: chat and files, the message back in the prompt', async () => {
    const url = await fakeModel()
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-rewind-'))
    const s = await start({ home: homeFor(url), cwd })
    await task(s, 'make one', cwd, 'one')
    await task(s, 'make two', cwd, 'two')

    s.key(KEY.esc)
    await s.wait(100)
    s.key(KEY.esc)
    const list = await s.until((t) => /your messages, newest first/.test(t))
    // Newest first.
    expect(list.indexOf('make two')).toBeLessThan(list.lastIndexOf('make one'))
    s.key(KEY.enter)
    const options = await s.until((t) => /Chat and files/.test(t) && /Files only/.test(t))
    expect(options).toMatch(/restore notes\.txt/)
    s.key(KEY.enter)
    await s.until((t) => /Rewound the chat\. 1 file went back\./.test(t))
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('one')
    const screen = await s.text()
    // The message is back in the prompt, not in the transcript.
    expect(screen.match(/make two/g)).toHaveLength(1)
    expect(screen).toMatch(/│.*make two/)
  }, 60000)

  it('/rewind chat only keeps the files; a file you changed since is named first', async () => {
    const url = await fakeModel()
    const cwd = mkdtempSync(join(tmpdir(), 'localcode-rewind-'))
    const s = await start({ home: homeFor(url), cwd })
    await task(s, 'make one', cwd, 'one')
    writeFileSync(join(cwd, 'notes.txt'), 'mine')

    await s.type('/rewind')
    s.key(KEY.enter)
    await s.until((t) => /your messages, newest first/.test(t))
    s.key(KEY.enter)
    const warned = await s.until((t) => /You changed notes\.txt since LocalCode did/.test(t))
    expect(warned).toMatch(/Chat only/)
    s.key(KEY.down)
    await s.wait(200)
    // On "Chat only" the warning goes: the files stay.
    await s.until((t) => !/You changed notes\.txt/.test(t))
    s.key(KEY.enter)
    await s.until((t) => /Rewound the chat\./.test(t))
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('mine')
  }, 60000)
})
