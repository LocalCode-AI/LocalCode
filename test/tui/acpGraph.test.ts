// Regression guard: `localcode acp` must not load the TUI. A static import of
// ../app (or ink/react) in src/bin/localcode.tsx would drag it all in again and
// slow the desktop app's agent start. Needs `npm run build` first.

import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { spawn } from 'child_process'
import { ROOT } from './harness'

const ENTRY = join(ROOT, 'dist', 'localcode.js')

// Loader hook: log every specifier the process resolves (the thread running
// hooks reads the log path from the environment).
const HOOKS = String.raw`
import { appendFileSync } from 'node:fs'
export async function resolve(specifier, context, next) {
  const out = await next(specifier, context)
  appendFileSync(process.env.LC_RESOLVE_LOG, specifier + '\n' + out.url + '\n')
  return out
}
`
const REGISTER = (hooksUrl: string) => `
import { register } from 'node:module'
register(${JSON.stringify(hooksUrl)})
`

// --import plus module.register need Node 18.19+ (20.6+ on the 20 line).
const [major, minor] = process.versions.node.split('.').map(Number)
const HOOKS_SUPPORTED = major > 20 || (major === 20 && minor >= 6) || (major === 18 && minor >= 19)

describe.skipIf(!existsSync(ENTRY))('localcode acp module graph', () => {
  it.skipIf(!HOOKS_SUPPORTED)('loads no Ink, React or TUI chunk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'localcode-graph-'))
    const home = join(dir, 'home')
    const log = join(dir, 'resolved.log')
    const hooks = join(dir, 'hooks.mjs')
    const register = join(dir, 'register.mjs')
    writeFileSync(hooks, HOOKS)
    writeFileSync(register, REGISTER(pathToFileURL(hooks).href))
    writeFileSync(log, '')

    const child = spawn(process.execPath, ['--import', pathToFileURL(register).href, ENTRY, 'acp'], {
      env: { ...process.env, LOCALCODE_HOME: home, USERPROFILE: home, HOME: home, LC_RESOLVE_LOG: log },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    const exited = new Promise<number | null>((res) => child.on('exit', (code) => res(code)))

    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n')
      const start = Date.now()
      while (!out.includes('\n') && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 25))
      expect(JSON.parse(out.split('\n')[0]).result.protocolVersion).toBe(1)
      child.stdin.end()
      await exited

      const resolved = readFileSync(log, 'utf8').split('\n').filter(Boolean)
      // Sanity: the hook saw the entry and the lazy ACP chunk, so the log is real.
      expect(resolved.some((l) => /server-[A-Za-z0-9_-]+\.js$/.test(l))).toBe(true)
      const tui = resolved.filter((l) =>
        /^(ink|react|ink-[\w-]+)(\/.*)?$/.test(l) ||
        /[\\/]node_modules[\\/](ink|react)[\\/]/.test(l) ||
        /[\\/]dist[\\/](app|screen|mouse|anim|DiscordPresence)-[A-Za-z0-9_-]+\.js$/.test(l))
      expect([...new Set(tui)]).toEqual([])
    } catch (e) {
      if (err) process.stderr.write(`acp stderr:\n${err}\n`)
      throw e
    } finally {
      child.kill()
      await exited
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)

  it.skipIf(!HOOKS_SUPPORTED)('agents list loads no Ink, React or TUI chunk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'localcode-graph-'))
    const home = join(dir, 'home')
    const log = join(dir, 'resolved.log')
    const hooks = join(dir, 'hooks.mjs')
    const register = join(dir, 'register.mjs')
    writeFileSync(hooks, HOOKS)
    writeFileSync(register, REGISTER(pathToFileURL(hooks).href))
    writeFileSync(log, '')
    try {
      const child = spawn(process.execPath, ['--import', pathToFileURL(register).href, ENTRY, 'agents', 'list'], {
        env: { ...process.env, LOCALCODE_HOME: home, USERPROFILE: home, HOME: home, LC_RESOLVE_LOG: log },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const code = await new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
      // No hub runs in the scratch home: the command ends with exit 1 after the module graph loaded.
      expect(code).toBe(1)
      const resolved = readFileSync(log, 'utf8').split('\n').filter(Boolean)
      expect(resolved.some((l) => /cli-[A-Za-z0-9_-]+\.js$/.test(l))).toBe(true)
      const tui = resolved.filter((l) =>
        /^(ink|react|ink-[\w-]+)(\/.*)?$/.test(l) ||
        /[\\/]node_modules[\\/](ink|react)[\\/]/.test(l) ||
        /[\\/]dist[\\/](app|screen|mouse|anim|DiscordPresence)-[A-Za-z0-9_-]+\.js$/.test(l))
      expect([...new Set(tui)]).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)
})
