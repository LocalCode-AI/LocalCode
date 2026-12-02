// The desktop app's preview: local addresses found in a background command's
// output, and project files shown through the agent's own little file server
// (src/acp/preview.ts). Fake model, own LOCALCODE_HOME, temp folders only.
import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs'
import { request as httpRequest } from 'http'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes } from './fakeRuntime'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-preview-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { BackgroundJobs, findLocalUrls, MAX_URLS } = await import('../../src/agent/tools/background')
const { safeParts, inside, PAGE_POLICY, PreviewFiles } = await import('../../src/acp/preview')

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 8000) {
  const start = Date.now()
  while (!cond() && Date.now() - start < ms) await sleep(25)
  return cond()
}

/** A plain GET (or another method) with the Host header as given; never follows anything. */
function get(url: string, opts: { method?: string; host?: string } = {}): Promise<{ status: number; headers: Record<string, any>; body: string }> {
  const u = new URL(url)
  return new Promise((done, fail) => {
    const req = httpRequest({
      host: u.hostname, port: u.port, path: u.pathname + u.search, method: opts.method ?? 'GET',
      headers: opts.host ? { host: opts.host } : {},
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', fail)
    req.end()
  })
}

describe('local addresses in a command\'s output', () => {
  it('finds what dev servers print, in order and once', () => {
    const vite = '\n  VITE v6.4.6  ready in 312 ms\n\n  ➜  Local:   http://localhost:5173/\n  ➜  Network: use --host to expose\n'
    expect(findLocalUrls(vite)).toEqual(['http://localhost:5173/'])
    expect(findLocalUrls('- Local:        http://localhost:3000\n- Local:        http://localhost:3000')).toEqual(['http://localhost:3000/'])
    expect(findLocalUrls('Serving on http://127.0.0.1:8000/docs, and http://[::1]:8080.')).toEqual(['http://127.0.0.1:8000/docs', 'http://[::1]:8080/'])
    expect(findLocalUrls('https://localhost:8443/app')).toEqual(['https://localhost:8443/app'])
  })

  it('reads a server listening everywhere as localhost', () => {
    expect(findLocalUrls('Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)')).toEqual(['http://localhost:8000/'])
    expect(findLocalUrls('listening on http://[::]:4000/')).toEqual(['http://localhost:4000/'])
  })

  it('takes no address of another computer, however it is dressed up', () => {
    expect(findLocalUrls('see https://example.com and http://192.168.1.5:3000')).toEqual([])
    expect(findLocalUrls('http://localhost.evil.com/ http://localhostx:80 http://127.0.0.1.nip.io:80')).toEqual([])
    expect(findLocalUrls('http://localhost:99999/ http://localhost:0/')).toEqual([])
  })

  it('leaves out an address that may still go on, until it does', () => {
    expect(findLocalUrls('Local: http://localhost:51', false)).toEqual([])
    expect(findLocalUrls('Local: http://localhost:5173/\n', false)).toEqual(['http://localhost:5173/'])
  })

  it('puts them on the command as it prints them, also when one comes in two pieces, and says so', async () => {
    const j = new BackgroundJobs()
    const changes: unknown[] = []
    j.on('changed', (o) => changes.push(o))
    try {
      const script = "process.stdout.write('Local: http://local');setTimeout(()=>{process.stdout.write('host:5173/\\nready\\n')},150);setInterval(()=>{},1000)"
      await j.start(`node -e "${script}"`, process.cwd(), { owner: 'c1', waitMs: 0 })
      const id = j.list('c1')[0].id
      expect(await until(() => (j.get(id, 'c1')?.urls?.length ?? 0) > 0)).toBe(true)
      expect(j.get(id, 'c1')?.urls).toEqual(['http://localhost:5173/'])
      // Started, then an address: two changes.
      expect(changes.length).toBeGreaterThanOrEqual(2)
    } finally { j.stopAll() }
  }, 15000)

  it('keeps at most a few, and a command without any has none', async () => {
    const j = new BackgroundJobs()
    try {
      const lines = Array.from({ length: 8 }, (_, i) => `http://localhost:${3000 + i}/`).join('\\n')
      await j.start(`node -e "console.log('${lines}');setInterval(()=>{},1000)"`, process.cwd(), { owner: 'c1', waitMs: 0 })
      await j.start(`node -e "console.log('no address here');setInterval(()=>{},1000)"`, process.cwd(), { owner: 'c1', waitMs: 0 })
      const [a, b] = j.list('c1')
      expect(await until(() => (j.get(a.id, 'c1')?.urls?.length ?? 0) === MAX_URLS)).toBe(true)
      expect(j.get(a.id, 'c1')?.urls?.[0]).toBe('http://localhost:3000/')
      await until(() => (j.tail(b.id, 'c1') ?? '').includes('no address'))
      expect(j.get(b.id, 'c1')).not.toHaveProperty('urls')
    } finally { j.stopAll() }
  }, 15000)
})

describe('the preview file server\'s rules', () => {
  it('takes only plain names below the secret', () => {
    expect(safeParts('index.html')).toEqual(['index.html'])
    expect(safeParts('a%20b/c.html')).toEqual(['a b', 'c.html'])
    for (const bad of ['', '../x.html', 'a/../../x', '.env', 'docs/.git/config', 'a//b', 'a%2Fb', '..%2Fx', '%2e%2e/x', 'C:%5Cx', 'a%5Cb', 'file:x', 'a%00b', '%E0%A4%A']) {
      expect(safeParts(bad), bad).toBeNull()
    }
  })

  it('knows what lies inside a folder', () => {
    const root = join(tmpdir(), 'root')
    expect(inside(root, join(root, 'a', 'b'))).toBe(true)
    expect(inside(root, join(tmpdir(), 'rootx'))).toBe(false)
    expect(inside(root, join(root, '..', 'other'))).toBe(false)
  })

  it('lets a page load only from its own folder', () => {
    expect(PAGE_POLICY).toContain("default-src 'self' data: blob:")
    expect(PAGE_POLICY).toContain("connect-src 'self'")
    expect(PAGE_POLICY).toContain("form-action 'none'")
    expect(PAGE_POLICY).not.toMatch(/https?:|\*/)
  })
})

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

/** A project with a page, its style, Markdown, secrets and a folder next to it. */
function project() {
  const base = mkdtempSync(join(tmpdir(), 'lc-preview-dir-'))
  const dir = join(base, 'site')
  mkdirSync(join(dir, 'sub'), { recursive: true })
  mkdirSync(join(dir, '.git'))
  writeFileSync(join(dir, 'index.html'), '<!doctype html><link rel="stylesheet" href="style.css"><h1>Hello</h1>')
  writeFileSync(join(dir, 'style.css'), 'h1 { color: teal }')
  writeFileSync(join(dir, 'sub', 'page.html'), '<p>sub</p>')
  writeFileSync(join(dir, 'README.md'), '# Notes\n\nSome *text*.')
  writeFileSync(join(dir, 'big.md'), 'x'.repeat(1024 * 1024 + 1))
  writeFileSync(join(dir, 'app.ts'), 'export {}')
  writeFileSync(join(dir, '.env'), 'SECRET=1')
  writeFileSync(join(dir, '.git', 'config'), '[core]')
  writeFileSync(join(base, 'outside.html'), '<p>outside</p>')
  return { base, dir }
}

function setup() {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => new ChatSession({ ...o, compactor: null, createRuntime: fakeRuntimes().create }),
  })
  servers.push(server)
  const page = () => new RpcPeer(toClient, toServer)
  return { server, page }
}

async function chatIn(client: InstanceType<typeof RpcPeer>, cwd: string): Promise<string> {
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
  const s: any = await client.request('session/new', { cwd, mcpServers: [] })
  return s.sessionId
}

describe('_localcode/preview/serve', () => {
  it('shows a page of the chat\'s folder with its relative files, on this computer only', async () => {
    const { dir } = project()
    const { page } = setup()
    const client = page()
    const id = await chatIn(client, dir)
    const r: any = await client.request('_localcode/preview/serve', { sessionId: id, path: join(dir, 'index.html') })
    expect(r).toEqual({ kind: 'page', name: 'index.html', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/index\.html$/) })

    const html = await get(r.url)
    expect(html.status).toBe(200)
    expect(html.body).toContain('<h1>Hello</h1>')
    expect(html.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(html.headers['content-security-policy']).toBe(PAGE_POLICY)
    expect(html.headers['x-content-type-options']).toBe('nosniff')
    expect(html.headers['cache-control']).toBe('no-store')
    const css = await get(r.url.replace('index.html', 'style.css'))
    expect(css.status).toBe(200)
    expect(css.body).toContain('teal')
    // A relative path works too, and the same folder keeps its address.
    const sub: any = await client.request('_localcode/preview/serve', { sessionId: id, path: 'sub/page.html' })
    expect(sub.url).toBe(r.url.replace('index.html', 'sub/page.html'))
    expect((await get(sub.url)).body).toBe('<p>sub</p>')
    expect((await get(r.url, { method: 'HEAD' })).status).toBe(200)
  })

  it('hands out nothing else: no secrets, no dot folders, no way out, no listings, no other methods or hosts', async () => {
    const { dir } = project()
    const { page } = setup()
    const client = page()
    const id = await chatIn(client, dir)
    const r: any = await client.request('_localcode/preview/serve', { sessionId: id, path: 'index.html' })
    const at = (p: string) => r.url.replace('index.html', p)
    for (const p of ['.env', '.git/config', '%2egit/config', '../outside.html', '..%2foutside.html', '%2e%2e/outside.html', 'sub/', '', 'sub', 'app.ts', 'nothing.html']) {
      const res = await get(at(p))
      expect(res.status, p).toBe(404)
      expect(res.body, p).not.toContain('SECRET')
    }
    // Another secret, or none, finds nothing.
    expect((await get(r.url.replace(/\/[0-9a-f]{32}\//, `/${'0'.repeat(32)}/`))).status).toBe(404)
    expect((await get(new URL(r.url).origin + '/')).status).toBe(404)
    expect((await get(r.url, { method: 'POST' })).status).toBe(405)
    expect((await get(r.url, { method: 'PUT' })).status).toBe(405)
    // A name pointed at this computer from elsewhere (DNS rebinding) is turned away.
    const port = new URL(r.url).port
    expect((await get(r.url, { host: `evil.example:${port}` })).status).toBe(403)
    expect((await get(r.url, { host: `localhost:${port}` })).status).toBe(200)
  })

  it('follows no link out of the folder, nor into a dot folder', async (ctx) => {
    const { base, dir } = project()
    const made: string[] = []
    // Windows makes file links only with the right to; a folder junction always works.
    try { symlinkSync(join(base, 'outside.html'), join(dir, 'link.html'), 'file'); made.push('file') } catch { /* no right */ }
    try { symlinkSync(join(dir, '.git'), join(dir, 'gitlink'), 'junction'); made.push('folder') } catch { /* none */ }
    if (!made.length) ctx.skip()
    const { page } = setup()
    const client = page()
    const id = await chatIn(client, dir)
    const r: any = await client.request('_localcode/preview/serve', { sessionId: id, path: 'index.html' })
    if (made.includes('file')) {
      await expect(client.request('_localcode/preview/serve', { sessionId: id, path: 'link.html' })).rejects.toMatchObject({ code: -32002 })
      expect((await get(r.url.replace('index.html', 'link.html'))).status).toBe(404)
    }
    if (made.includes('folder')) {
      writeFileSync(join(dir, '.git', 'page.html'), '<p>inside .git</p>')
      await expect(client.request('_localcode/preview/serve', { sessionId: id, path: 'gitlink/page.html' })).rejects.toMatchObject({ code: -32002 })
      const res = await get(r.url.replace('index.html', 'gitlink/page.html'))
      expect(res.status).toBe(404)
      expect(res.body).not.toContain('inside .git')
    }
  })

  it('gives Markdown to the app to draw, up to a size', async () => {
    const { dir } = project()
    const { page } = setup()
    const client = page()
    const id = await chatIn(client, dir)
    expect(await client.request('_localcode/preview/serve', { sessionId: id, path: 'README.md' })).toEqual({ kind: 'markdown', name: 'README.md', text: '# Notes\n\nSome *text*.' })
    await expect(client.request('_localcode/preview/serve', { sessionId: id, path: 'big.md' })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('over 1 MB') })
  })

  it('refuses files outside the folder, other kinds of file, and asks without a chat or a path', async () => {
    const { base, dir } = project()
    const { page } = setup()
    const client = page()
    const id = await chatIn(client, dir)
    await expect(client.request('_localcode/preview/serve', { sessionId: id, path: join(base, 'outside.html') })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/preview/serve', { sessionId: id, path: '../outside.html' })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/preview/serve', { sessionId: id, path: '.env' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/preview/serve', { sessionId: id, path: '.git/config' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/preview/serve', { sessionId: id, path: 'app.ts' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/preview/serve', { sessionId: id, path: 'gone.html' })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/preview/serve', { sessionId: id, path: 'sub' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/preview/serve', { sessionId: id })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/preview/serve', { path: 'index.html' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/preview/serve', { sessionId: 'no-such-chat', path: 'index.html' })).rejects.toMatchObject({ code: -32002 })
  })

  it('keeps the same address over a reload of the page, and ends with the agent', async () => {
    const { dir } = project()
    const { page, server } = setup()
    const old = page()
    const id = await chatIn(old, dir)
    const before: any = await old.request('_localcode/preview/serve', { sessionId: id, path: 'index.html' })
    // The desktop app reloads: a new client, a new initialize, the same agent.
    const fresh = page()
    await fresh.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    expect((await get(before.url)).status).toBe(200)
    const after: any = await fresh.request('_localcode/preview/serve', { sessionId: id, path: 'index.html' })
    expect(after.url).toBe(before.url)

    server.shutdown()
    await expect(get(before.url)).rejects.toThrow()
  })

  it('starts its server once, even when asked twice at the same time', async () => {
    const { dir } = project()
    const files = new PreviewFiles()
    try {
      const [a, b] = await Promise.all([files.urlFor(dir, join(dir, 'index.html')), files.urlFor(dir, join(dir, 'style.css'))])
      expect(new URL(a).port).toBe(new URL(b).port)
      expect(files.running).toBe(true)
    } finally { files.stop() }
    expect(files.running).toBe(false)
  })
})
