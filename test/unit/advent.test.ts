import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execFileSync } from 'child_process'

// ConfigManager fixes its directory at import time: the home goes first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-advent-'))
const { ConfigManager } = await import('../../src/config/ConfigManager')
const advent = await import('../../src/acp/advent')

const cm = () => ConfigManager.getInstance()

beforeEach(() => {
  cm().set({ permissions: { allow: [], ask: [], deny: [] }, mcpServers: {}, hooks: {}, threads: {} } as any)
})

describe('advent gifts', () => {
  it('adds the safe rules next to yours and never twice', async () => {
    cm().set({ permissions: { allow: ['shell(make)'], ask: [], deny: ['read(.env)'] } } as any)
    const first = await advent.installGift('permissions-safe', {})
    expect(first.done).toMatch(/Added 13 permission rules/)
    const p = cm().get().permissions!
    expect(p.allow).toContain('shell(make)')
    expect(p.allow).toContain('shell(npm test)')
    expect(p.deny).toContain('shell(git push:*)')
    expect(p.deny!.filter((r) => r === 'read(.env)')).toHaveLength(1)
    const again = await advent.installGift('permissions-safe', {})
    expect(again.done).toMatch(/already/)
  })

  it('adds the format hook once and keeps the hooks you have', async () => {
    cm().set({ hooks: { stop: [{ run: 'echo done' }], postToolUse: [{ match: 'shell', run: 'x' }] } } as any)
    await advent.installGift('hook-format', {})
    const hooks = (cm().get() as any).hooks
    expect(hooks.stop).toEqual([{ run: 'echo done' }])
    expect(hooks.postToolUse).toEqual([{ match: 'shell', run: 'x' }, advent.FORMAT_HOOK])
    expect((await advent.installGift('hook-format', {})).done).toMatch(/already/)
    expect((cm().get() as any).hooks.postToolUse).toHaveLength(2)
  })

  it('never replaces an MCP server of yours', async () => {
    await advent.installGift('mcp-github', {})
    expect((cm().get().mcpServers as any).github.url).toBe(advent.GITHUB_SERVER.url)
    await expect(advent.installGift('mcp-github', {})).rejects.toMatchObject({ message: /already have an MCP server called github/ })
  })

  it('adds a SQLite file read only, and only a file that is there', async () => {
    await expect(advent.installGift('mcp-sqlite', { dbPath: 'relative.db' })).rejects.toMatchObject({ message: /Pick the database/ })
    await expect(advent.installGift('mcp-sqlite', { dbPath: join(tmpdir(), 'lc-no-such.db') })).rejects.toMatchObject({ message: /not there/ })
    const db = join(mkdtempSync(join(tmpdir(), 'lc-db-')), 'app.db')
    writeFileSync(db, '')
    await advent.installGift('mcp-sqlite', { dbPath: db })
    expect((cm().get().mcpServers as any).sqlite.args).toEqual(['mcp-server-sqlite', '--db-path', db])
    expect(cm().get().permissions!.deny).toEqual(expect.arrayContaining(['mcp__sqlite__write_query', 'mcp__sqlite__create_table']))
  })

  it('sets two threads at once', async () => {
    await advent.installGift('threads-two', {})
    expect(cm().get().threads?.parallel).toBe(2)
  })

  it('creates the coding model through Ollama, only from a model name', async () => {
    cm().setLLM({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/' })
    await expect(advent.installGift('ollama-coder', { from: 'x; rm -rf /' })).rejects.toMatchObject({ message: /Pick the model/ })
    let sent: any = null
    const fake = (async (url: string, init: any) => { sent = { url, body: JSON.parse(init.body) }; return new Response('{}', { status: 200 }) }) as any
    const r = await advent.installGift('ollama-coder', { from: 'qwen2.5-coder:7b' }, fake)
    expect(r.done).toMatch(/localcode-coder is ready/)
    expect(sent.url).toBe('http://127.0.0.1:11434/api/create')
    expect(sent.body).toEqual({ model: 'localcode-coder', from: 'qwen2.5-coder:7b', parameters: advent.CODER_PARAMETERS, stream: false })
    const refuse = (async () => new Response(JSON.stringify({ error: 'model not found' }), { status: 404 })) as any
    await expect(advent.installGift('ollama-coder', { from: 'nope' }, refuse)).rejects.toMatchObject({ message: 'Ollama said: model not found' })
    cm().setLLM({ provider: 'lmstudio' })
    await expect(advent.installGift('ollama-coder', { from: 'a' }, fake)).rejects.toMatchObject({ message: /needs Ollama/ })
  })
})

describe('your year in code', () => {
  it('counts each commit once, only of that year, with its lines', () => {
    const into = { perDay: new Map<string, number>(), added: 0, removed: 0, files: 0 }
    const seen = new Set<string>()
    const log = [
      '@aaaaaaa1 2026-03-02', ' 2 files changed, 10 insertions(+), 3 deletions(-)', '',
      '@aaaaaaa2 2026-03-03', ' 1 file changed, 1 insertion(+)', '',
      '@aaaaaaa3 2025-12-31', ' 1 file changed, 99 insertions(+)', '',
      '@aaaaaaa4 2026-03-03',
    ].join('\n')
    expect(advent.readLog(log, 2026, seen, into)).toBe(3)
    // The same commits again (a worktree of the same repository) count nothing.
    expect(advent.readLog(log, 2026, seen, into)).toBe(0)
    expect(into).toMatchObject({ added: 11, removed: 3, files: 3 })
    const v = advent.summarise(2026, into.perDay, into, ['app'])
    expect(v).toMatchObject({ commits: 3, days: 2, streak: 2, month: 2, weekday: 2, perDay: { '2026-03-02': 1, '2026-03-03': 2 } })
  })

  it('reads a real repository and skips folders that are not one', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'lc-year-'))
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_DATE: '2026-05-04T10:00:00', GIT_COMMITTER_DATE: '2026-05-04T10:00:00' } })
    git('init', '-q')
    git('config', 'user.email', 'me@example.com')
    git('config', 'user.name', 'Me')
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
    git('add', '.')
    git('commit', '-qm', 'first')
    const v = await advent.yearInCode([repo, repo, 'not/absolute', join(tmpdir(), 'lc-gone-folder')], 2026)
    expect(v).toMatchObject({ commits: 1, days: 1, added: 2, files: 1, projects: [expect.any(String)] })
    expect((await advent.yearInCode([repo], 2025)).commits).toBe(0)
  })
})
