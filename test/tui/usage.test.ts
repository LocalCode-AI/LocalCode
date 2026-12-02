// /usage in the TUI, end to end against a fake LM Studio server: a turn's
// numbers are kept with the session and counted on the thread. Needs
// `npm run build` first (`npm run test:tui`).

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const sessions: Session[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

/** A model that answers every prompt and reports what it read and wrote. */
async function model(): Promise<string> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { res.writeHead(404).end(); return }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'DONE: answered' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1500, completion_tokens: 20, total_tokens: 1520 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('tui: /usage', () => {
  it('counts a turn: its tokens in and out, its model, on the thread', async () => {
    const home = makeHome()
    const file = join(home, '.localcode', 'config.json')
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    cfg.llm = { ...cfg.llm, baseURL: await model(), toolMode: 'text', model: 'usage-test-model' }
    writeFileSync(file, JSON.stringify(cfg))
    const s = new Session({ home, cwd: mkdtempSync(join(tmpdir(), 'lc-tui-usage-')), rows: 44 })
    sessions.push(s)
    await s.until((t) => /Ask anything/.test(t))
    await s.wait(300)
    await s.type('say hello')
    s.key(KEY.enter)
    await s.until((t) => /answered/.test(t), 15000)
    // The session is saved a moment after the answer.
    await s.wait(1200)
    await s.type('/usage today')
    s.key(KEY.enter)
    await s.until((t) => /Usage {2}Today/.test(t), 10000)
    const text = await s.text()
    expect(text).toMatch(/Turns +: 1/)
    expect(text).toMatch(/Tokens out +: 20, written by the model/)
    expect(text).toMatch(/Tokens in +: 1\.5k, read by the model/)
    expect(text).toMatch(/Chats +: 1 terminal/)
    expect(text).toContain('Nothing leaves it.')
    s.key(KEY.esc)
    await s.wait(200)
    await s.type('/usage forever')
    s.key(KEY.enter)
    await s.until((t) => /Usage: \/usage today, \/usage 7d or \/usage 30d\./.test(t), 10000)
  })
})
