// Thinking on, off or auto in the terminal, end to end: ctrl+t and /think switch it for
// this chat, the status line shows it, and the next request asks Ollama for it. Runs the
// built app (`npm run build` first) in a home of its own against a fake Ollama.

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const CTRL_T = '\x14'

const sessions: Session[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

/** A fake Ollama: /api/show says what the model can do, /api/chat answers and keeps the request. */
async function fakeOllama(show: Record<string, unknown>): Promise<{ url: string; chats: any[] }> {
  const chats: any[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url === '/api/show') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify(show))
      }
      if (req.url === '/api/chat') {
        chats.push(JSON.parse(body))
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write(JSON.stringify({ message: { content: 'DONE: fine' } }) + '\n')
        return res.end(JSON.stringify({ done: true, eval_count: 2, prompt_eval_count: 10 }) + '\n')
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }))
      }
      res.writeHead(404).end()
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, chats }
}

function homeFor(url: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...cfg, llm: { provider: 'ollama', model: 'qwen3:8b', baseURL: url, toolMode: 'text' } }))
  return home
}

const start = async (home: string) => {
  const s = new Session({ home, cols: 110, rows: 30 })
  sessions.push(s)
  await s.until((t) => /Ask anything/.test(t))
  await s.wait(300)
  return s
}

const lastRow = async (s: Session) => (await s.screen()).filter((r) => r.trim()).pop() ?? ''

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('thinking', () => {
  it('ctrl+t and /think switch it for this chat; the request asks for it', async () => {
    const ollama = await fakeOllama({ capabilities: ['completion', 'thinking'], thinking: { values: [true, false] } })
    const s = await start(homeFor(ollama.url))
    // The app asks /api/show once at start.
    await s.wait(500)
    s.key(CTRL_T)
    await s.until((t) => /thinking on/.test(t))
    s.key(CTRL_T)
    await s.until((t) => /thinking off/.test(t))

    await s.type('list the files please')
    s.key(KEY.enter)
    await s.until(() => ollama.chats.length === 1, 15000)
    expect(ollama.chats[0].think).toBe(false)
    await s.until((t) => /fine/.test(t), 15000)
    // The status line (once the chat has begun) says it too.
    await s.until((t) => /qwen3:8b\s+thinking off/.test(t))
    expect(await lastRow(s)).toMatch(/qwen3:8b\s+thinking off/)

    await s.type('/think auto')
    s.key(KEY.enter)
    await s.until((t) => /Thinking: auto, the server decides/.test(t))
    await s.type('and again please')
    s.key(KEY.enter)
    await s.until(() => ollama.chats.length === 2, 15000)
    expect('think' in ollama.chats[1]).toBe(false)
  }, 60000)

  it('a model that can not be told shows nothing and says so', async () => {
    const ollama = await fakeOllama({ capabilities: ['completion', 'tools'] })
    const s = await start(homeFor(ollama.url))
    await s.wait(500)
    expect(await s.text()).not.toMatch(/thinking (auto|on|off)/)
    s.key(CTRL_T)
    await s.until((t) => /can not be told to think/.test(t))
    await s.type('/think off')
    s.key(KEY.enter)
    await s.until((t) => /This model can not be told to think or not/.test(t))
  }, 30000)
})
