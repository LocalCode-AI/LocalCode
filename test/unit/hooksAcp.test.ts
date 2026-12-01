import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

// ConfigManager fixes its directory at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-hooks-acp-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { SETTINGS } = await import('../../src/shared/settings')
const { hooksReport } = await import('../../src/hooks-runtime')

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

function setup() {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  servers.push(startAcpServer(toServer, toClient))
  return new RpcPeer(toClient, toServer)
}

function project(hooks: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-hooks-acp-project-'))
  mkdirSync(join(dir, '.localcode'))
  writeFileSync(join(dir, '.localcode', 'settings.json'), JSON.stringify({ hooks }))
  return dir
}

describe('_localcode/hooks/list', () => {
  it('lists the user\'s hooks and the folder\'s, which run only when it is trusted', async () => {
    ConfigManager.getInstance().set({ hooks: { postToolUse: [{ match: 'edit', run: 'npx prettier --write {file}' }] } } as any)
    const dir = project({ preToolUse: [{ match: 'shell', run: 'node guard.js', timeout: 5 }], nope: [] })
    const client = setup()
    const r: any = await client.request('_localcode/hooks/list', { cwd: dir })
    expect(r.hooks).toEqual([
      { event: 'postToolUse', match: 'edit', run: 'npx prettier --write {file}', name: 'prettier', source: 'user', active: true, timeoutS: 30 },
      { event: 'preToolUse', match: 'shell', run: 'node guard.js', name: 'guard', source: 'project', active: false, timeoutS: 5 },
    ])
    expect(r.projectTrusted).toBe(false)
    expect(r.projectFile).toBe(join(dir, '.localcode', 'settings.json'))
    expect(r.userFile).toBe(ConfigManager.getInstance().getConfigPath())
    expect(r.problems.join()).toMatch(/unknown event "nope"/)

    ConfigManager.getInstance().trustPath(dir)
    const trusted: any = await client.request('_localcode/hooks/list', { cwd: dir })
    expect(trusted.hooks.map((h: any) => h.active)).toEqual([true, true])
  })

  it('without a folder lists the user\'s hooks only', async () => {
    const r: any = await setup().request('_localcode/hooks/list', {})
    expect(r.projectFile).toBeNull()
    expect(r.hooks.every((h: any) => h.source === 'user')).toBe(true)
  })

  it('takes an absolute folder only', async () => {
    await expect(setup().request('_localcode/hooks/list', { cwd: '../elsewhere' })).rejects.toMatchObject({ message: /absolute/ })
  })

  it('the settings list has a hooks row under Integrations', async () => {
    ConfigManager.getInstance().set({ hooks: { stop: ['a', 'b'] } } as any)
    const got: any = await setup().request('_localcode/settings/get')
    expect(got.settings.find((s: any) => s.id === 'hooks')).toMatchObject({ group: 'Integrations', kind: 'action', value: '2 hooks' })
    expect(SETTINGS.find((s) => s.id === 'hooks')!.show({ hooks: {} } as any)).toBe('none')
  })
})

describe('/hooks in the terminal', () => {
  it('shows both lists, says why a project\'s hooks do not run, and has no dashes', () => {
    ConfigManager.getInstance().set({ hooks: { postToolUse: [{ match: 'edit', run: 'npx prettier --write {file}' }] } } as any)
    const dir = project({ stop: ['say done'] })
    const text = hooksReport(dir, '~/.localcode/config.json').join('\n')
    expect(text).toMatch(/postToolUse\s+edit\s+npx prettier --write \{file\}/)
    expect(text).toMatch(/not run: the folder is not trusted/)
    expect(text).toMatch(/stop\s+say done/)
    expect(text).not.toMatch(/[–—]/)
  })
})
