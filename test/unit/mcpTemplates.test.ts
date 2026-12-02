import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdtempSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

// ConfigManager fixes its directory at import time: the home goes first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-mcptpl-'))
const { ConfigManager } = await import('../../src/config/ConfigManager')
const tpl = await import('../../src/mcp/templates')
const { mcp, mcpCommand } = await import('../../src/mcp/manager')
const { mcpAddCommand } = await import('../../src/hooks/mcpAddCommand')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')

const cm = () => ConfigManager.getInstance()
const servers = () => (cm().get().mcpServers ?? {}) as Record<string, any>
const onDisk = () => JSON.parse(readFileSync(cm().getConfigPath(), 'utf8')).mcpServers ?? {}
const cwd = mkdtempSync(join(tmpdir(), 'lc-mcptpl-proj-'))

// No npx in reach: a test that adds the browser never downloads or starts the real package.
const realPath = process.env.PATH
beforeEach(() => {
  process.env.PATH = mkdtempSync(join(tmpdir(), 'lc-empty-path-'))
  cm().set({ mcpServers: {}, mcp: {} } as any)
})
afterEach(async () => {
  process.env.PATH = realPath
  await mcp.stopAll()
})
afterAll(async () => { await mcp.stopAll() })

describe('the browser template', () => {
  it('runs a pinned @playwright/mcp with an in-memory profile, never "latest"', () => {
    const t = tpl.findTemplate('browser')!
    expect(tpl.PLAYWRIGHT_MCP_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
    expect(tpl.templateCommand(t)).toBe(`npx @playwright/mcp@${tpl.PLAYWRIGHT_MCP_VERSION} --isolated`)
    expect(JSON.stringify(t.config)).not.toMatch(/latest|-y\b|--yes/)
    expect(t.license).toBe('Microsoft, Apache-2.0')
    expect(tpl.findTemplate('BROWSER')).toBe(t)
    expect(tpl.findTemplate('nope')).toBeUndefined()
  })

  it('says what it runs, who makes it, what it needs and what the first start does, without dashes', () => {
    const text = tpl.templateLines(tpl.findTemplate('browser')!).join('\n')
    expect(text).toContain(`Runs:     npx @playwright/mcp@${tpl.PLAYWRIGHT_MCP_VERSION} --isolated`)
    expect(text).toMatch(/Apache-2\.0/)
    expect(text).toMatch(/Node\.js 20/)
    expect(text).toMatch(/npx downloads the package the first time/)
    expect(text).toMatch(/asks you first/)
    expect(text).not.toMatch(/[–—]/)
  })

  it('is written to config.json only by addTemplate, once, never over a server of yours', () => {
    expect(tpl.templateViews()[0]).toMatchObject({ id: 'browser', added: false, command: `npx @playwright/mcp@${tpl.PLAYWRIGHT_MCP_VERSION} --isolated` })
    expect(tpl.addTemplate('browser')).toMatchObject({ ok: true })
    expect(onDisk().browser).toEqual({ command: 'npx', args: [`@playwright/mcp@${tpl.PLAYWRIGHT_MCP_VERSION}`, '--isolated'] })
    expect(tpl.templateViews()[0].added).toBe(true)
    expect(tpl.addTemplate('browser')).toEqual({ error: 'You already have an MCP server called browser. /mcp shows it.' })
    cm().set({ mcpServers: { browser: { command: 'mine' } } } as any)
    expect(tpl.addTemplate('browser')).toHaveProperty('error')
    expect(servers().browser).toEqual({ command: 'mine' })
    expect(tpl.addTemplate('../../evil')).toHaveProperty('error')
  })

  it('removes only your own servers, and forgets that one was off', () => {
    cm().set({ mcpServers: { browser: { command: 'npx' }, other: { command: 'x' } }, mcp: { disabled: ['user:browser', 'user:other'] } } as any)
    expect(tpl.removeUserServer('browser')).toEqual({ ok: true })
    expect(Object.keys(servers())).toEqual(['other'])
    expect(cm().get().mcp?.disabled).toEqual(['user:other'])
    expect(tpl.removeUserServer('browser')).toHaveProperty('error')
    expect(tpl.removeUserServer('../x')).toHaveProperty('error')
    expect(tpl.removeUserServer('constructor')).toHaveProperty('error')
  })
})

describe('/mcp add in the terminal', () => {
  const run = async (args: string, answer: boolean) => {
    const out: string[] = []
    const asked: string[] = []
    const handled = await mcpAddCommand(args, {
      cwd,
      say: (title, lines) => out.push(`[${title}]`, ...lines),
      error: (text) => out.push(`error: ${text}`),
      ask: async (q) => { asked.push(q); return answer },
    })
    return { handled, out: out.join('\n'), asked }
  }

  it('shows the exact command and asks; no adds nothing and starts nothing', async () => {
    const r = await run('add browser', false)
    expect(r.handled).toBe(true)
    expect(r.out).toContain(`npx @playwright/mcp@${tpl.PLAYWRIGHT_MCP_VERSION} --isolated`)
    expect(r.asked).toEqual([`Add MCP server browser and start npx @playwright/mcp@${tpl.PLAYWRIGHT_MCP_VERSION} --isolated?`])
    expect(r.out).toContain('Not added. Nothing was installed or started.')
    expect(servers()).toEqual({})
    expect(mcp.list(cwd)).toEqual([])
  })

  it('yes adds it as your server and starts it; without npx it says so instead of failing', async () => {
    const r = await run('add browser', true)
    expect(r.out).toMatch(/Added\. It is starting/)
    expect(servers().browser.command).toBe('npx')
    await mcp.ready(cwd, 5000)
    const view = mcp.list(cwd).find((s) => s.name === 'browser')!
    expect(view).toMatchObject({ scope: 'user', status: 'error', target: `npx @playwright/mcp@${tpl.PLAYWRIGHT_MCP_VERSION} --isolated` })
    expect(view.error).toMatch(/Command not found: npx/)
    // Twice: refused, the first one stays.
    const again = await run('add browser', true)
    expect(again.out).toMatch(/already have an MCP server called browser/)
  })

  it('lists the templates, refuses an unknown one, and remove asks first', async () => {
    expect((await run('add', true)).out).toMatch(/browser\s+Lets the agent open web pages/)
    expect((await run('add nothing', true)).out).toMatch(/No ready-made MCP server called "nothing"/)
    cm().set({ mcpServers: { notes: { command: 'notes' } } } as any)
    const kept = await run('remove notes', false)
    expect(kept.asked).toEqual(['Remove your MCP server notes from config.json?'])
    expect(servers().notes).toBeDefined()
    expect((await run('remove notes', true)).out).toContain('Removed notes.')
    expect(servers().notes).toBeUndefined()
    expect((await run('remove', true)).out).toContain('Usage: /mcp remove <name>')
  })

  it('leaves every other /mcp to the manager, whose list points at /mcp add', async () => {
    expect((await run('', true)).handled).toBe(false)
    expect((await run('on x', true)).handled).toBe(false)
    expect(mcpCommand('', cwd).lines.join('\n')).toMatch(/\/mcp add browser adds a ready-made one/)
  })
})

describe('templates over ACP', () => {
  const pair = () => {
    const toAgent = new PassThrough()
    const fromAgent = new PassThrough()
    const server = startAcpServer(toAgent, fromAgent)
    const client = new RpcPeer(fromAgent, toAgent)
    return { server, client }
  }

  it('lists them with the exact command, and adds one only when the client says it asked', async () => {
    const { server, client } = pair()
    try {
      const list = await client.request<any>('_localcode/mcp/templates', {})
      expect(list.templates).toEqual([expect.objectContaining({
        id: 'browser', command: `npx @playwright/mcp@${tpl.PLAYWRIGHT_MCP_VERSION} --isolated`, license: 'Microsoft, Apache-2.0', added: false,
      })])
      await expect(client.request('_localcode/mcp/add', { cwd, template: 'browser' })).rejects.toMatchObject({ message: /confirmed must be true/ })
      expect(servers()).toEqual({})
      await expect(client.request('_localcode/mcp/add', { cwd, confirmed: true })).rejects.toMatchObject({ message: 'template is required' })
      await expect(client.request('_localcode/mcp/add', { cwd: 'relative', template: 'browser', confirmed: true })).rejects.toMatchObject({ message: 'cwd must be an absolute path' })
      const added = await client.request<any>('_localcode/mcp/add', { cwd, template: 'browser', confirmed: true })
      expect(added.servers.map((s: any) => s.name)).toEqual(['browser'])
      expect((await client.request<any>('_localcode/mcp/templates', {})).templates[0].added).toBe(true)
      await expect(client.request('_localcode/mcp/add', { cwd, template: 'browser', confirmed: true })).rejects.toMatchObject({ message: /already have/ })
      await expect(client.request('_localcode/mcp/add', { cwd, template: 'shell', confirmed: true })).rejects.toMatchObject({ message: /No template called "shell"/ })
    } finally {
      server.shutdown()
    }
  })
})
