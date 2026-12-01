import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { delimiter, join, resolve } from 'path'
import { tmpdir } from 'os'

// ConfigManager and LSP_DIR fix their folder at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-lsptrust-'))

const FAKE_SERVER = resolve(__dirname, '..', 'fixtures', 'fake-lsp-server.mjs')
// Every server LocalCode looks for is the fake one, so a test sees whether it was started.
const finds = vi.hoisted(() => [] as Array<{ name: string; trusted: boolean | undefined }>)
vi.mock('../../src/lsp/installer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/lsp/installer')>()
  return {
    ...real,
    findServer: async (name: string, _workDir?: string, trusted?: boolean) => {
      finds.push({ name, trusted })
      return { command: process.execPath, args: [FAKE_SERVER] }
    },
  }
})

const { LspManager } = await import('../../src/lsp/LspManager')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const installer = await vi.importActual<typeof import('../../src/lsp/installer')>('../../src/lsp/installer')

afterEach(async () => {
  finds.length = 0
  await LspManager.getInstance().shutdownAll()
})

/** A project with one file, `name`; trusted when asked. */
function project(name: string, trusted: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-lsptrust-proj-'))
  writeFileSync(join(dir, name), 'x\n')
  if (trusted) ConfigManager.getInstance().trustPath(dir)
  return dir
}

describe('language servers and folder trust', () => {
  it('starts no rust-analyzer in a folder you have not trusted, and says why', async () => {
    const dir = project('main.rs', false)
    const m = LspManager.getInstance()
    expect(await m.hover('main.rs', 1, 1, dir)).toBeNull()
    expect(m.lastProblem).toMatch(/rust-analyzer/)
    expect(m.lastProblem).toMatch(/not trusted/)
    expect(finds).toEqual([])
  })

  it('starts it in a trusted folder', async () => {
    const dir = project('main.rs', true)
    expect(await LspManager.getInstance().hover('main.rs', 1, 1, dir)).toEqual({ text: 'fake hover', server: 'rust-analyzer' })
    expect(finds).toEqual([{ name: 'rust-analyzer', trusted: true }])
  }, 15000)

  it('looks only for servers that use no project code in a folder you have not trusted', async () => {
    const dir = project('a.ts', false)
    expect(await LspManager.getInstance().hover('a.ts', 1, 1, dir)).toEqual({ text: 'fake hover', server: 'typescript' })
    expect(finds).toEqual([{ name: 'typescript', trusted: false }])
  }, 15000)
})

describe('finding a TypeScript server', () => {
  const win = process.platform === 'win32'
  it('uses one on PATH, with the project\'s own TypeScript, only in a trusted folder', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'lc-lsptrust-bin-'))
    writeFileSync(join(bin, win ? 'typescript-language-server.cmd' : 'typescript-language-server'), '', { mode: 0o755 })
    const dir = mkdtempSync(join(tmpdir(), 'lc-lsptrust-ts-'))
    mkdirSync(join(dir, 'node_modules', 'typescript'), { recursive: true })
    vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter))
    try {
      expect(await installer.findServer('typescript', dir, true)).toMatchObject({ args: [] })
      expect(await installer.findServer('typescript', dir, false)).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('never takes a server from a folder of the project on PATH in a folder you have not trusted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-lsptrust-clangd-'))
    writeFileSync(join(dir, win ? 'clangd.cmd' : 'clangd'), '', { mode: 0o755 })
    vi.stubEnv('PATH', [dir, '.'].join(delimiter))
    try {
      expect(await installer.findServer('clangd', dir, true)).not.toBeNull()
      expect(await installer.findServer('clangd', dir, false)).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
