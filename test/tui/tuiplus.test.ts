// Comfort in the terminal, end to end: ctrl+f finds text in the chat, tab
// completes what follows a slash command, and /mcp add browser shows the exact
// command and asks before it writes anything. They run the built app
// (`npm run build` first) in a home of their own, with a fake model server and
// no npx in reach, so nothing is downloaded or started for real.

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const CTRL_F = '\x06'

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

/** A home whose config.json gets `patch` merged in. */
function homeWith(patch: Record<string, unknown>): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }))
  return home
}
const configOf = (home: string) => JSON.parse(readFileSync(join(home, '.localcode', 'config.json'), 'utf8'))

/** The prompt's text: what follows the ▍ marker. */
async function promptText(s: Session): Promise<string> {
  const rows = await s.screen()
  return rows.filter((r) => r.includes('▍')).map((r) => r.split('▍')[1].replace(/│\s*$/, '').trim()).join('\n')
}

/** An OpenAI-style server that lists two models and answers "Noted." */
async function fakeModel(): Promise<string> {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'qwen-small' }, { id: 'qwen-large' }, { id: 'llama-mid' }] }))
      return
    }
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'DONE: Noted.' } }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
}

/** Sends a prompt and waits until `answers` answers are on screen. */
async function say(s: Session, text: string, answers: number) {
  await s.type(text)
  s.key(KEY.enter)
  await s.until((t) => (t.match(/Noted\./g) ?? []).length >= answers)
  await s.wait(300)
}

/** Waits until the prompt holds `want`. */
async function untilPrompt(s: Session, want: string) {
  const t0 = Date.now()
  while (Date.now() - t0 < 8000) {
    if ((await promptText(s)) === want) return
    await s.wait(100)
  }
  throw new Error(`The prompt holds "${await promptText(s)}", not "${want}"`)
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('tui comfort', () => {
  it('ctrl+f finds text in the chat: counts the hits, n and N jump, esc gives the prompt back', async () => {
    const url = await fakeModel()
    const s = await start({ home: homeWith({ llm: { provider: 'openai-compatible', model: 'qwen-small', baseURL: url } }) })
    await say(s, 'alpha one', 1)
    await say(s, 'beta two', 2)
    await say(s, 'alpha three', 3)
    await s.type('draft')
    s.key(CTRL_F)
    await s.until((t) => /find/.test(t) && /Find in this chat/.test(t) && /esc close/.test(t))
    await s.type('ALPHA')
    // Any case; the newest hit is shown first.
    await s.until((t) => /2 of 2/.test(t))
    // The hit of the entry shown sits on the selection colour.
    const lit = await litCells(s, 'alpha three')
    expect(lit).toBe(true)
    s.key(KEY.enter)
    await s.until((t) => /n older/.test(t) && /N newer/.test(t))
    await s.type('n')
    await s.until((t) => /1 of 2/.test(t))
    await s.type('n')
    await s.until((t) => /2 of 2/.test(t))
    await s.type('N')
    await s.until((t) => /1 of 2/.test(t))
    s.key(KEY.esc)
    await s.until((t) => !/1 of 2/.test(t) && /build/.test(t))
    // The prompt kept what you had typed.
    expect(await promptText(s)).toBe('draft')
  }, 60000)

  it('/find opens the bar on its text; nothing found says so', async () => {
    const url = await fakeModel()
    const s = await start({ home: homeWith({ llm: { provider: 'openai-compatible', model: 'qwen-small', baseURL: url } }) })
    await say(s, 'gamma ray', 1)
    await s.type('/find gamma')
    s.key(KEY.enter)
    await s.until((t) => /1 of 1/.test(t))
    await s.type('/zzz')
    await s.until((t) => /no match/.test(t))
    s.key(KEY.esc)
    await s.until((t) => !/no match/.test(t))
  }, 60000)

  it('ctrl+f on an empty chat only says there is nothing yet', async () => {
    const s = await start()
    s.key(CTRL_F)
    await s.until((t) => /nothing to find yet/.test(t))
    expect(await s.text()).not.toMatch(/Find in this chat/)
  }, 30000)

  it('tab completes arguments: /mode b, /theme li, /model from the server, /mcp add', async () => {
    const url = await fakeModel()
    const s = await start({ home: homeWith({ llm: { provider: 'openai-compatible', model: 'qwen-small', baseURL: url } }) })
    await s.type('/mode b')
    s.key(KEY.tab)
    await untilPrompt(s, '/mode build')
    s.key(KEY.ctrlK)
    await s.wait(200)

    await s.type('/theme ')
    await s.until((t) => /themes/.test(t) && /\/theme light/.test(t) && /\/theme contrast/.test(t))
    await s.type('li')
    s.key(KEY.tab)
    await untilPrompt(s, '/theme light')
    s.key(KEY.ctrlK)
    await s.wait(200)

    await s.type('/model qwen')
    await s.until((t) => /models/.test(t) && /\/model qwen-small/.test(t) && /\/model qwen-large/.test(t) && !/llama-mid/.test(t))
    s.key(KEY.down)
    await s.wait(150)
    s.key(KEY.enter)
    await s.until((t) => /Switched to qwen-large/.test(t))

    await s.type('/mcp add ')
    await s.until((t) => /\/mcp add browser/.test(t))
    s.key(KEY.tab)
    await untilPrompt(s, '/mcp add browser')
  }, 60000)

  it('enter on an argument not yet typed sends the line as it is', async () => {
    const s = await start()
    await s.type('/theme ')
    await s.until((t) => /\/theme light/.test(t))
    s.key(KEY.enter)
    // /theme alone lists the themes; no theme was switched.
    await s.until((t) => /\/theme <name> uses one/.test(t))
  }, 30000)

  it('/mcp add browser shows the exact command and asks; n adds nothing, y adds it without npx starting anything', async () => {
    const home = makeHome()
    // No npx anywhere on PATH: even after yes nothing is downloaded or started.
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    const s = await start({ home, env: { [pathKey]: mkdtempSync(join(tmpdir(), 'lc-nopath-')) } })
    await s.type('/mcp add browser')
    s.key(KEY.enter)
    await s.until((t) => /Runs:\s+npx @playwright\/mcp@\d+\.\d+\.\d+ --isolated/.test(t) && /permission/.test(t) && /Add MCP server browser and start npx @playwright/.test(t))
    expect(await s.text()).not.toMatch(/t trust this folder|a always allow/)
    await s.wait(600)
    await s.type('n')
    await s.until((t) => /Not added\. Nothing was installed or started\./.test(t))
    expect(configOf(home).mcpServers ?? {}).toEqual({})

    await s.type('/mcp add browser')
    s.key(KEY.enter)
    await s.until((t) => /Add MCP server browser and start/.test(t) && /y allow/.test(t))
    await s.wait(600)
    await s.type('y')
    await s.until((t) => /Added\. It is starting/.test(t))
    expect(configOf(home).mcpServers.browser).toEqual({ command: 'npx', args: [expect.stringMatching(/^@playwright\/mcp@\d+\.\d+\.\d+$/), '--isolated'] })
    await s.type('/mcp')
    s.key(KEY.enter)
    await s.until((t) => /browser/.test(t) && /Command not found: npx/.test(t))
  }, 60000)
})

/** Whether some cell of the last `text` on screen has a background colour of its own (the lit hit). */
async function litCells(s: Session, text: string): Promise<boolean> {
  const at = await s.find(text)
  if (!at) return false
  const line = s.term.buffer.active.getLine(s.term.buffer.active.baseY + at.y)
  for (let x = at.x; x < at.x + 5; x++) {
    const cell = line?.getCell(x)
    if (cell && !cell.isBgDefault()) return true
  }
  return false
}
