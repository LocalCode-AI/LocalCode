// Your own slash commands, /context and CLAUDE.md in the TUI, end to end
// against a fake LM Studio server. Needs `npm run build` first (`npm run test:tui`).

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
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

/** A model with an 8000-token window that answers every prompt and records what it was sent. */
async function model(): Promise<{ url: string; requests: Array<{ system: string; user: string }> }> {
  const requests: Array<{ system: string; user: string }> = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url?.startsWith('/api/v0/models/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ loaded_context_length: 8000 }))
        return
      }
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { res.writeHead(404).end(); return }
      const messages = JSON.parse(body).messages
      requests.push({
        system: String(messages.find((m: any) => m.role === 'system')?.content ?? ''),
        user: String(messages.filter((m: any) => m.role === 'user').at(-1)?.content ?? ''),
      })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'DONE: answered' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1500, completion_tokens: 20, total_tokens: 1520 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests }
}

function homeFor(url: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.llm = { ...cfg.llm, baseURL: url, toolMode: 'text' }
  writeFileSync(file, JSON.stringify(cfg))
  return home
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('tui: your commands, /context and CLAUDE.md', () => {
  it('offers your command in the / menu and sends its filled-in prompt', async () => {
    const m = await model()
    const home = homeFor(m.url)
    mkdirSync(join(home, '.localcode', 'commands'), { recursive: true })
    writeFileSync(join(home, '.localcode', 'commands', 'deploy-to.md'), '---\ndescription: Deploy the app somewhere\nargument-hint: <env>\n---\nDeploy the app to $1 and report back.\n')
    const s = await start({ home, cwd: mkdtempSync(join(tmpdir(), 'lc-tui-cmds-')) })
    await s.type('/deploy-')
    await s.until((t) => /\/deploy-to\s+<env>\s+Deploy the app somewhere/.test(t))
    // It takes an argument: Enter puts it in the prompt instead of running it.
    s.key(KEY.enter)
    await s.wait(200)
    await s.type('staging')
    s.key(KEY.enter)
    await s.until(() => m.requests.length >= 1, 15000)
    expect(m.requests[0].user).toContain('Deploy the app to staging and report back.')
    await s.until((t) => /answered/.test(t), 15000)
    // The chat keeps what you typed.
    expect(await s.text()).toContain('/deploy-to staging')
  })

  it('lists your commands in /help and says when a file has a built-in name', async () => {
    const home = makeHome()
    mkdirSync(join(home, '.localcode', 'commands'), { recursive: true })
    writeFileSync(join(home, '.localcode', 'commands', 'undo.md'), 'Undo everything.\n')
    const s = await start({ home, cwd: mkdtempSync(join(tmpdir(), 'lc-tui-help-')), rows: 40 })
    await s.type('/help')
    s.key(KEY.enter)
    await s.until((t) => /help/.test(t))
    for (let i = 0; i < 40 && !/undo\.md is not used/.test(await s.text()); i++) {
      s.key('\x1b[6~') // PgDn
      await s.wait(80)
    }
    expect(await s.text()).toContain('undo.md is not used: /undo is a built-in command')
  })

  it('/context shows the parts on the thread, and CLAUDE.md counts as project rules', async () => {
    const m = await model()
    const cwd = mkdtempSync(join(tmpdir(), 'lc-tui-ctx-'))
    writeFileSync(join(cwd, 'CLAUDE.md'), '# Rules\n- answer briefly\n')
    const s = await start({ home: homeFor(m.url), cwd, rows: 40 })
    await s.type('explain the parser please')
    s.key(KEY.enter)
    await s.until((t) => /answered/.test(t), 15000)
    expect(m.requests[0].system).toContain('### This project (CLAUDE.md)')
    await s.wait(300)
    await s.type('/context')
    s.key(KEY.enter)
    await s.until((t) => /Context {2}~[\d.]+k? of 8k tokens/.test(t))
    const text = await s.text()
    expect(text).toMatch(/├─ . Project rules ·+ +[\d.]+k?  CLAUDE\.md/)
    expect(text).toMatch(/├─ . Conversation ·+/)
    expect(text).toMatch(/└─ ─ Free ·+/)
    expect(text).toContain('Last request: 1.5k tokens, as the model server counted them.')
  })
})
