import { describe, it, expect, beforeEach, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'fs'
import { delimiter, join } from 'path'
import { tmpdir } from 'os'

// Programs started with a shell command line are captured, never run: exec
// (a shell) and execFile (argv). spawn stays real for the git tools.
const shellCalls = vi.hoisted(() => [] as string[])
const shellEnvs = vi.hoisted(() => [] as Array<NodeJS.ProcessEnv | undefined>)
const fileCalls = vi.hoisted(() => [] as Array<{ file: string; args: string[] }>)
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>()
  const { promisify } = await import('util')
  const exec: any = (cmd: string, _opts: unknown, cb?: (e: Error | null, out: string, err: string) => void) => {
    shellCalls.push(cmd)
    ;(typeof _opts === 'function' ? _opts : cb)?.(null, '', '')
  }
  exec[promisify.custom] = async (cmd: string, opts?: { env?: NodeJS.ProcessEnv }) => {
    shellCalls.push(cmd)
    shellEnvs.push(opts?.env)
    return { stdout: '', stderr: '' }
  }
  const execFile: any = (file: string, args: string[], _opts: unknown, cb?: (e: Error | null) => void) => {
    fileCalls.push({ file, args })
    ;(typeof _opts === 'function' ? _opts : cb)?.(new Error('not a real browser'))
  }
  execFile[promisify.custom] = async (file: string, args: string[]) => { fileCalls.push({ file, args }); throw new Error('not a real browser') }
  return { ...real, exec, execFile }
})
// A browser is "installed", so web_fetch takes its screenshot path.
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>()
  return { ...real, existsSync: (p: unknown) => /chrome|chromium|msedge|edge/i.test(String(p)) || real.existsSync(p as string) }
})

const { webFetchTool } = await import('../../src/agent/tools/network')
const { executeTool } = await import('../../src/agent/tools')
const { lspCheck } = await import('../../src/lsp/LspRunner')

beforeEach(() => {
  shellCalls.length = 0
  shellEnvs.length = 0
  fileCalls.length = 0
  vi.unstubAllGlobals()
})

const WINDOWS = ['https://x/"&calc&"', 'https://x/%COMSPEC%', 'https://x/a"|whoami>pwned.txt|"']
const POSIX = ['https://x/$(touch${IFS}/tmp/pwn)', 'https://x/`touch${IFS}/tmp/pwn`', 'https://x/a";touch${IFS}/tmp/pwn;"']

describe('web_fetch', () => {
  it('starts the browser without a shell, with the URL as one argument', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<p>page</p>', { headers: { 'content-type': 'text/html' } })))
    for (const url of [...WINDOWS, ...POSIX]) {
      fileCalls.length = 0
      const r = await webFetchTool(url, 'text')
      expect(r.success).toBe(true)
      expect(fileCalls).toHaveLength(1)
      const { args } = fileCalls[0]
      expect(args.at(-1)).toBe(new URL(url).href)
      // Every argument is a flag or that URL: nothing a shell could split.
      expect(args.slice(0, -1).every((a) => a.startsWith('--'))).toBe(true)
      // The page runs in Chrome's sandbox; only root on Linux, where Chrome refuses it, goes without.
      const root = process.platform === 'linux' && process.getuid?.() === 0
      expect(args.includes('--no-sandbox')).toBe(root)
    }
    expect(shellCalls).toEqual([])
  })

  it('rejects what is not a plain http(s) URL', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    for (const url of [
      'https://x/$(touch /tmp/pwn)', 'https://x/a b', 'https://x/\ncalc', 'https://x/\u0007', 'https://x/a\tb',
      'ftp://x/a', 'javascript:alert(1)', 'file:///etc/passwd', 'https://', 'http//x',
    ]) {
      const r = await webFetchTool(url, 'text')
      expect(r.success, url).toBe(false)
    }
    expect(fileCalls).toEqual([])
    expect(shellCalls).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-inject-git-'))
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  execFileSync('git', ['init', '-q'], { cwd: dir, env })
  writeFileSync(join(dir, 'a.txt'), 'a')
  execFileSync('git', ['add', '-A'], { cwd: dir, env })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env })
  return dir
}
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
const pwned = (dir: string) => readdirSync(dir).filter((f) => /pwn/i.test(f))

// Payloads for PowerShell (the shell run_shell uses on Windows), cmd.exe and sh.
const PAYLOADS = [
  '$(New-Item -Path pwned1)', '"; New-Item -Path pwned2; "', 'x" & echo > pwned3 & "', '%COMSPEC%',
  '$(touch pwned4)', '`touch pwned5`', 'x"; touch pwned6; "',
]

describe('git tools', () => {
  beforeEach(() => {
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) vi.stubEnv(k, 't')
    for (const k of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(k, 't@t')
  })

  it('git_commit keeps the message literal', async () => {
    const dir = repo()
    for (const [i, message] of PAYLOADS.entries()) {
      writeFileSync(join(dir, 'a.txt'), String(i))
      const r = await executeTool({ tool: 'git_commit', arguments: { message } }, dir)
      expect(r.success, r.error).toBe(true)
      expect(git(dir, 'log', '-1', '--format=%B').trim()).toBe(message)
    }
    expect(pwned(dir)).toEqual([])
  }, 30000)

  it('git_stash keeps the message literal', async () => {
    const dir = repo()
    for (const [i, message] of PAYLOADS.entries()) {
      writeFileSync(join(dir, 'a.txt'), `change ${i}`)
      const r = await executeTool({ tool: 'git_stash', arguments: { action: 'push', message } }, dir)
      expect(r.success, r.error).toBe(true)
      expect(git(dir, 'stash', 'list', '-1', '--format=%s')).toContain(message)
    }
    expect(pwned(dir)).toEqual([])
  }, 30000)

  it('git_branch takes a valid ref name literally and refuses the rest', async () => {
    const dir = repo()
    const literal = 'a$(touch${IFS}pwned7)'
    const made = await executeTool({ tool: 'git_branch', arguments: { action: 'create', name: literal } }, dir)
    expect(made.success, made.error).toBe(true)
    expect(git(dir, 'branch', '--format=%(refname:short)').split('\n')).toContain(literal)
    for (const action of ['create', 'checkout', 'delete']) {
      for (const name of ['-D', '--force', 'a b', 'x;touch pwned8', 'a..b', 'a~1', 'a^', 'a:b', 'a\\b', 'x/', 'x.lock', '.x', 'a@{1}', '@', 'a\nb']) {
        const r = await executeTool({ tool: 'git_branch', arguments: { action, name } }, dir)
        expect(r.success, `${action} ${JSON.stringify(name)}`).toBe(false)
      }
    }
    expect(pwned(dir)).toEqual([])
  }, 30000)

  it('git_log takes the limit as a number only', async () => {
    const dir = repo()
    for (const limit of ['1; touch pwned9', '$(touch pwned10)', '1 & echo > pwned11', -5, 1e9]) {
      const r = await executeTool({ tool: 'git_log', arguments: { limit } }, dir)
      expect(r.success, r.error).toBe(true)
      expect(r.output).toContain('init')
    }
    expect(pwned(dir)).toEqual([])
  }, 30000)
})

describe('lsp_check', () => {
  it('refuses a path a shell would read as code, and starts nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-inject-lsp-'))
    writeFileSync(join(dir, 'tsconfig.json'), '{}')
    writeFileSync(join(dir, 'composer.json'), '{}')
    for (const path of ['a"&calc&"', '%COMSPEC%', '$(touch pwned)', '`touch pwned`', 'a";touch pwned;"', 'a\nb', 'a!b']) {
      const r = await lspCheck(dir, path, { trusted: true })
      expect(r.error, path).toMatch(/cannot be checked/)
    }
    expect(shellCalls).toEqual([])
    // A plain path still runs the checker.
    await lspCheck(dir, 'src/a.ts', { trusted: true })
    expect(shellCalls.some((c) => c.includes('tsc'))).toBe(true)
  })

  it('skips PHP files whose names a shell would read as code', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-inject-php-'))
    writeFileSync(join(dir, 'composer.json'), '{}')
    writeFileSync(join(dir, 'ok.php'), '<?php')
    writeFileSync(join(dir, '$(touch pwned).php'), '<?php')
    writeFileSync(join(dir, '%COMSPEC%.php'), '<?php')
    await lspCheck(dir, undefined, { trusted: true })
    expect(shellCalls).toHaveLength(1)
    expect(shellCalls[0]).toContain('ok.php')
    expect(existsSync(join(dir, 'pwned'))).toBe(false)
  })
})

describe('lsp_check in a folder you have not trusted', () => {
  const win = process.platform === 'win32'
  /** An empty program called `name` in `dir`, as PATH would find it. */
  const program = (dir: string, name: string) => {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, win ? `${name}.cmd` : name)
    writeFileSync(file, win ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })
    return file
  }

  it('runs none of the project\'s own programs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-untrusted-lsp-'))
    for (const f of ['.eslintrc.json', 'Cargo.toml', 'Gemfile', 'pom.xml', 'build.gradle', 'app.csproj']) writeFileSync(join(dir, f), '')
    writeFileSync(join(dir, 'gradlew'), '', { mode: 0o755 })
    const r = await lspCheck(dir, undefined, { trusted: false })
    expect(shellCalls).toEqual([])
    for (const tool of ['eslint', 'cargo check', 'rubocop', 'mvn compile', 'gradle compile', 'dotnet build']) expect(r.error).toContain(tool)
    expect(r.error).toMatch(/not trusted/)
    // Trusted, the same folder runs them.
    await lspCheck(dir, undefined, { trusted: true })
    expect(shellCalls.some((c) => c.includes('./gradlew'))).toBe(true)
    expect(shellCalls.some((c) => c.includes('bundle exec'))).toBe(true)
  })

  it('type-checks with a tsc installed outside the project, never one inside it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-untrusted-tsc-'))
    writeFileSync(join(dir, 'tsconfig.json'), '{}')
    // Planted: in the project, its node_modules/.bin, and on a PATH that names the project.
    program(dir, 'tsc')
    program(join(dir, 'node_modules', '.bin'), 'tsc')
    const globalTsc = program(mkdtempSync(join(tmpdir(), 'lc-global-bin-')), 'tsc')
    vi.stubEnv('PATH', [dir, join(dir, 'node_modules', '.bin'), '.', join(globalTsc, '..'), process.env.PATH].join(delimiter))
    try {
      await lspCheck(dir, undefined, { trusted: false })
    } finally {
      vi.unstubAllEnvs()
    }
    expect(shellCalls).toHaveLength(1)
    expect(shellCalls[0]).toMatch(/^"[^"]+" --noEmit/)
    expect(shellCalls[0].toLowerCase()).toContain(`"${globalTsc}"`.toLowerCase())
    expect(shellCalls[0]).not.toContain('npx')
    const env = shellEnvs[0]!
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH')!
    const entries = env[pathKey]!.split(delimiter)
    expect(entries).not.toContain(dir)
    expect(entries).not.toContain('.')
    expect(entries).toContain(join(globalTsc, '..'))
    // cmd.exe would otherwise look for "node" in the project folder first.
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe('1')
  })

  it('says so when no checker is installed outside the project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-untrusted-none-'))
    writeFileSync(join(dir, 'tsconfig.json'), '{}')
    program(join(dir, 'node_modules', '.bin'), 'tsc')
    vi.stubEnv('PATH', mkdtempSync(join(tmpdir(), 'lc-empty-bin-')))
    try {
      const r = await lspCheck(dir, undefined, { trusted: false })
      expect(r.error).toMatch(/tsc/)
    } finally {
      vi.unstubAllEnvs()
    }
    expect(shellCalls).toEqual([])
  })
})
