// The prompt's extras, end to end: ctrl+r history search, the status line,
// vim keys and pasting an image. They run the built app (`npm run build`
// first) in a home of their own; the clipboard is a test file, never yours.

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const CTRL_R = '\x12'
const CTRL_V = '\x16'
const ALT_V = '\x1bv'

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
function homeWith(patch: Record<string, unknown>, history?: string[]): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }))
  if (history) writeFileSync(join(home, '.localcode', 'history.json'), JSON.stringify(history))
  return home
}

/** The prompt's text row(s): what follows the ▍ marker. */
async function promptText(s: Session): Promise<string> {
  const rows = await s.screen()
  return rows.filter((r) => r.includes('▍')).map((r) => r.split('▍')[1].replace(/│\s*$/, '').trim()).join('\n')
}

/** An OpenAI-style server that answers "ok" and keeps what it was sent. */
async function fakeModel(): Promise<{ url: string; bodies: string[] }> {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end()
      return
    }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      bodies.push(body)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, bodies }
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('prompt input', () => {
  it('ctrl+r finds an earlier prompt and puts it in the prompt without sending it', async () => {
    const home = homeWith({}, ['explain the build', 'fix the login bug', 'add tests for login'])
    const s = await start({ home })
    s.key(CTRL_R)
    await s.until((t) => /history/.test(t) && /3 prompts/.test(t) && /Search your earlier prompts/.test(t))
    // A list is drawn a moment before it takes keys.
    await s.wait(300)
    await s.type('login')
    await s.until((t) => /2 of 3/.test(t) && !/explain the build/.test(t))
    // ctrl+r again: the next (older) match.
    s.key(CTRL_R)
    await s.wait(200)
    s.key(KEY.enter)
    await s.until((t) => !/2 of 3/.test(t))
    expect(await promptText(s)).toBe('add tests for login')
    expect(await s.text()).not.toMatch(/◆ you/)
  }, 30000)

  it('esc closes the search and leaves the prompt as it was', async () => {
    const s = await start({ home: homeWith({}, ['an old prompt']) })
    await s.type('draft')
    s.key(CTRL_R)
    await s.until((t) => / 1 prompt /.test(t))
    await s.wait(300)
    await s.type('zzz')
    await s.until((t) => /Nothing matches “zzz”/.test(t))
    s.key(KEY.esc)
    await s.until((t) => !/Nothing matches/.test(t))
    expect(await promptText(s)).toBe('draft')
  }, 30000)

  it('shows the built-in status line under the hints', async () => {
    const s = await start({ cols: 100, rows: 30 })
    await s.type('$ echo hi')
    s.key(KEY.enter)
    await s.until((t) => /├─ run/.test(t))
    const rows = await s.screen()
    expect(rows[rows.length - 1]).toMatch(/^\s*test-model/)
  }, 30000)

  it('shows the first line of your status line command, fed the session as JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'localcode-status-'))
    const script = join(dir, 'status.js')
    writeFileSync(script, `let s = ''
process.stdin.on('data', (d) => (s += d))
process.stdin.on('end', () => {
  const j = JSON.parse(s)
  console.log('MY STATUS ' + j.model.id + ' ' + j.mode)
  console.log('not shown')
})`)
    const s = await start({ home: homeWith({ statusLine: { type: 'command', command: `node "${script}"` } }) })
    await s.type('$ echo hi')
    s.key(KEY.enter)
    const t = await s.until((x) => /MY STATUS test-model build/.test(x), 15000)
    expect(t).not.toMatch(/not shown/)
  }, 30000)

  it('the status line can be turned off', async () => {
    const s = await start({ home: homeWith({ statusLine: false }) })
    await s.type('$ echo hi')
    s.key(KEY.enter)
    await s.until((t) => /├─ run/.test(t))
    const rows = await s.screen()
    expect(rows.join('\n')).not.toMatch(/^\s*test-model/m)
  }, 30000)

  it('vim keys: esc for normal mode, cw changes a word, u undoes it', async () => {
    const s = await start({ home: homeWith({ ui: { vimMode: true } }) })
    await s.until((t) => /build {2}insert/.test(t))
    await s.type('one two')
    s.key(KEY.esc)
    await s.until((t) => /build {2}normal/.test(t))
    // Normal mode never types.
    await s.type('zq')
    await s.type('b')
    await s.type('cw')
    await s.until((t) => /build {2}insert/.test(t))
    await s.type('XY')
    await s.until((t) => /▍ one XY/.test(t))
    expect(await promptText(s)).toBe('one XY')
    s.key(KEY.esc)
    await s.until((t) => /build {2}normal/.test(t))
    await s.type('u')
    await s.wait(300)
    expect(await promptText(s)).toBe('one two')
    await s.type('0x')
    await s.wait(300)
    expect(await promptText(s)).toBe('ne two')
  }, 30000)

  it('/vim turns vim keys on and off', async () => {
    const home = makeHome()
    const s = await start({ home })
    await s.type('/vim')
    s.key(KEY.enter)
    await s.until((t) => /Vim mode on/.test(t) && /build {2}insert/.test(t))
    expect(JSON.parse(readFileSync(join(home, '.localcode', 'config.json'), 'utf8')).ui.vimMode).toBe(true)
    await s.type('/vim')
    s.key(KEY.enter)
    await s.until((t) => /Vim mode off/.test(t) && !/build {2}insert/.test(t))
  }, 30000)

  it('alt+v attaches the image on the clipboard and sends it with the prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'localcode-clip-'))
    const png = join(dir, 'shot.png')
    writeFileSync(png, PNG)
    const model = await fakeModel()
    const home = homeWith({})
    const file = join(home, '.localcode', 'config.json')
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    cfg.llm = { ...cfg.llm, baseURL: model.url, toolMode: 'text' }
    writeFileSync(file, JSON.stringify(cfg))
    const s = await start({ home, env: { LOCALCODE_TEST_CLIPBOARD_IMAGE: png } })
    s.key(ALT_V)
    await s.until((t) => /@clipboard-1\.png/.test(t) && /attached clipboard-1\.png/.test(t))
    s.key(CTRL_V)
    await s.until((t) => /@clipboard-2\.png/.test(t))
    await s.type('what is this')
    s.key(KEY.enter)
    await s.until(() => model.bodies.length > 0, 15000)
    expect(model.bodies[0]).toContain(PNG.toString('base64'))
  }, 30000)

  it('says so when the clipboard holds no image', async () => {
    const s = await start({ env: { LOCALCODE_TEST_CLIPBOARD_IMAGE: join(tmpdir(), 'localcode-no-such-image.png') } })
    s.key(ALT_V)
    await s.until((t) => /There is no image on the clipboard\./.test(t))
    expect(await s.text()).not.toMatch(/@clipboard/)
  }, 30000)
})
