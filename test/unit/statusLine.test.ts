import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  statusLineConfig,
  withStatusLine,
  statusPayload,
  builtinStatus,
  cleanStatusOutput,
  runStatusCommand,
  StatusInfo,
  STATUS_TIMEOUT_DEFAULT,
} from '../../src/shared/statusLine'
import type { AppConfig } from '../../src/shared/types'

const cfg = (statusLine: unknown) => ({ statusLine } as unknown as AppConfig)

const info: StatusInfo = {
  model: 'qwen3.5-9b',
  provider: 'LM Studio',
  mode: 'build',
  cwd: '/work/app',
  projectDir: '/work/app',
  branch: 'main',
  contextTokens: 4200,
  contextLimit: 10000,
  tokensPerSec: 38.4,
  version: '1.2.3',
  status: 'idle',
}

describe('statusLineConfig', () => {
  it('is on with the built-in line when nothing is set', () => {
    expect(statusLineConfig(cfg(undefined))).toEqual({ enabled: true, timeoutMs: STATUS_TIMEOUT_DEFAULT })
  })

  it('reads off, a command and a timeout kept in range', () => {
    expect(statusLineConfig(cfg(false)).enabled).toBe(false)
    expect(statusLineConfig(cfg({ enabled: false })).enabled).toBe(false)
    expect(statusLineConfig(cfg({ type: 'command', command: '  ~/s.sh ' }))).toEqual({ enabled: true, command: '~/s.sh', timeoutMs: STATUS_TIMEOUT_DEFAULT })
    expect(statusLineConfig(cfg({ command: 'x', timeoutMs: 5 })).timeoutMs).toBe(100)
    expect(statusLineConfig(cfg({ command: 'x', timeoutMs: 999999 })).timeoutMs).toBe(10000)
    expect(statusLineConfig(cfg({ command: '   ' })).command).toBeUndefined()
  })

  it('a change from /settings keeps the rest', () => {
    expect(withStatusLine(cfg({ command: 'a', timeoutMs: 500 }), { enabled: false })).toEqual({ command: 'a', timeoutMs: 500, enabled: false })
    expect(withStatusLine(cfg(undefined), { command: 'b' })).toEqual({ command: 'b', type: 'command' })
    expect(withStatusLine(cfg({ command: 'a', type: 'command' }), { command: '' })).toEqual({})
    expect(withStatusLine(cfg(false), { command: 'c' })).toEqual({ command: 'c', type: 'command', enabled: false })
  })
})

describe('status line content', () => {
  it('describes the session as JSON', () => {
    const p = statusPayload(info) as any
    expect(p.model.id).toBe('qwen3.5-9b')
    expect(p.workspace.current_dir).toBe('/work/app')
    expect(p.git.branch).toBe('main')
    expect(p.context).toEqual({ used_tokens: 4200, limit: 10000, percent: 42 })
    expect(p.tokens_per_second).toBe(38.4)
  })

  it('built in: model, branch, context and speed', () => {
    const text = builtinStatus(info).map((s) => s.text).join('')
    expect(text).toBe('qwen3.5-9b   main   context 42%   38 tok/s')
    const bare = builtinStatus({ ...info, branch: '', contextLimit: null, tokensPerSec: null }).map((s) => s.text).join('')
    expect(bare).toBe('qwen3.5-9b')
  })

  it('a nearly full context is marked', () => {
    const seg = builtinStatus({ ...info, contextTokens: 9600 }).find((s) => s.text === '96%')
    expect(seg?.tone).toBe('error')
    expect(builtinStatus({ ...info, contextTokens: 8100 }).find((s) => s.text === '81%')?.tone).toBe('warn')
  })

  it('keeps the first line and its colours, drops other control sequences', () => {
    expect(cleanStatusOutput('\n  first\nsecond\n')).toBe('  first')
    expect(cleanStatusOutput('\x1b[32mgreen\x1b[0m')).toBe('\x1b[32mgreen\x1b[0m\x1b[0m')
    // A title change, a cursor move, a clear screen and a bell are gone.
    expect(cleanStatusOutput('\x1b]0;pwned\x07a\x1b[2Jb\x1b[10;10Hc\x07d')).toBe('abcd')
    expect(cleanStatusOutput('\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\')).toBe('link')
    expect(cleanStatusOutput('a\tb')).toBe('a b')
    expect(cleanStatusOutput('x'.repeat(900)).length).toBe(500)
  })
})

describe('runStatusCommand', () => {
  const dir = mkdtempSync(join(tmpdir(), 'localcode-status-'))
  const script = (name: string, body: string) => {
    const file = join(dir, name)
    writeFileSync(file, body)
    return `node "${file}"`
  }

  it('hands the session to the command and shows its first line', async () => {
    const cmd = script('ok.js', `
      let s = ''
      process.stdin.on('data', (d) => (s += d))
      process.stdin.on('end', () => {
        const j = JSON.parse(s)
        console.log(j.model.id + ' @ ' + j.git.branch)
        console.log('second line')
      })`)
    expect(await runStatusCommand(cmd, statusPayload(info), { cwd: dir, timeoutMs: 5000 })).toBe('qwen3.5-9b @ main')
  }, 15000)

  it('a command that hangs is stopped and shows nothing', async () => {
    const cmd = script('slow.js', 'setTimeout(() => console.log("late"), 20000)')
    const t0 = Date.now()
    expect(await runStatusCommand(cmd, statusPayload(info), { cwd: dir, timeoutMs: 300 })).toBeNull()
    expect(Date.now() - t0).toBeLessThan(3000)
  }, 15000)

  it('a failing or missing command shows nothing', async () => {
    const cmd = script('fail.js', 'process.exit(3)')
    expect(await runStatusCommand(cmd, statusPayload(info), { cwd: dir, timeoutMs: 5000 })).toBeNull()
    expect(await runStatusCommand('localcode-no-such-program-xyz', statusPayload(info), { cwd: dir, timeoutMs: 5000 })).toBeNull()
  }, 15000)

  it('the JSON on stdin is data: quotes and $() in it are never run', async () => {
    const marker = join(dir, 'ran')
    const cmd = script('echo.js', `
      let s = ''
      process.stdin.on('data', (d) => (s += d))
      process.stdin.on('end', () => console.log(JSON.parse(s).model.id))`)
    const evil = { ...info, model: `"; echo hi > "${marker}" & $(touch ${marker})` }
    const out = await runStatusCommand(cmd, statusPayload(evil), { cwd: dir, timeoutMs: 5000 })
    expect(out).toBe(evil.model)
    expect(existsSync(marker)).toBe(false)
  }, 15000)
})
