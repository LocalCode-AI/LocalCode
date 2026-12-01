// The TUI's automatic compaction and "# note" (/remember), end to end against
// a fake LM Studio server. Needs `npm run build` first (`npm run test:tui`).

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

async function start(opts: ConstructorParameters<typeof Session>[0]) {
  const s = new Session(opts)
  sessions.push(s)
  await s.until((t) => /Ask anything/.test(t))
  await s.wait(300)
  return s
}

/**
 * A model with a 1000-token window whose every request uses 900 of it, so the
 * prompt after the first one compacts. Records the system prompt of each request.
 */
async function fullModel(): Promise<{ url: string; requests: Array<{ system: string; messages: Array<{ role: string; content: string }> }> }> {
  const requests: Array<{ system: string; messages: Array<{ role: string; content: string }> }> = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url?.startsWith('/api/v0/models/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ loaded_context_length: 1000 }))
        return
      }
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { res.writeHead(404).end(); return }
      const messages = JSON.parse(body).messages
      const system = String(messages.find((m: any) => m.role === 'system')?.content ?? '')
      requests.push({ system, messages })
      const answer = /Summarize the following conversation/.test(system) ? '- the user asked for one thing' : 'DONE: answered'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 880, completion_tokens: 20, total_tokens: 900 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests }
}

function homeFor(url: string, extra: Record<string, unknown> = {}): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  writeFileSync(file, JSON.stringify({ ...cfg, ...extra }))
  return home
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('tui: compaction and notes', () => {
  it('compacts before the next prompt once the context is nearly full, and says so', async () => {
    const model = await fullModel()
    const s = await start({ home: homeFor(model.url), cwd: mkdtempSync(join(tmpdir(), 'lc-tui-compact-')) })
    await s.type('explain the first thing')
    s.key(KEY.enter)
    await s.until((t) => /answered/.test(t), 15000)
    await s.wait(300)
    await s.type('now the second thing')
    s.key(KEY.enter)
    await s.until((t) => /Compacted the conversation to free up context\./.test(t), 15000)
    await s.until(() => model.requests.length >= 3, 15000)
    expect(model.requests.map((r) => /Summarize the following conversation/.test(r.system))).toEqual([false, true, false])
    // The turn after it sees the summary, not the old conversation.
    const last = JSON.stringify(model.requests[2].messages)
    expect(last).toContain('Summary of the conversation so far')
    expect(last).toContain('the user asked for one thing')
  }, 40000)

  it('does not compact with the setting off', async () => {
    const model = await fullModel()
    const s = await start({ home: homeFor(model.url, { context: { autoCompact: false } }), cwd: mkdtempSync(join(tmpdir(), 'lc-tui-compact-')) })
    await s.type('explain the first thing')
    s.key(KEY.enter)
    await s.until((t) => /answered/.test(t), 15000)
    await s.wait(300)
    await s.type('now the second thing')
    s.key(KEY.enter)
    await s.until(() => model.requests.length >= 2, 15000)
    await s.wait(500)
    expect(model.requests.some((r) => /Summarize the following conversation/.test(r.system))).toBe(false)
    expect(await s.text()).not.toMatch(/Compacted the conversation/)
  }, 40000)

  it('"# note" adds a bullet point to LOCALCODE.md and confirms it, without asking the model', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'lc-tui-remember-'))
    const s = await start({ cwd })
    await s.type('# use pnpm, not npm')
    s.key(KEY.enter)
    await s.until((t) => /created\s+LOCALCODE\.md/.test(t) && /use pnpm, not npm/.test(t), 10000)
    expect(readFileSync(join(cwd, 'LOCALCODE.md'), 'utf8')).toContain('- use pnpm, not npm\n')
    await s.type('/remember run the tests first')
    s.key(KEY.enter)
    await s.until((t) => /run the tests first/.test(t) && /noted\s+in LOCALCODE\.md/.test(t), 10000)
    expect(readFileSync(join(cwd, 'LOCALCODE.md'), 'utf8')).toMatch(/- use pnpm, not npm\n- run the tests first\n$/)
  }, 30000)
})
