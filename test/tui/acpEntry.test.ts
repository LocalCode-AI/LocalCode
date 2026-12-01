// `localcode acp` end to end: the built binary speaks ACP on stdio and keeps
// stdout clean. Needs `npm run build` first (`npm run test:tui` does that).

import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawn } from 'child_process'
import { ROOT } from './harness'

const ENTRY = join(ROOT, 'dist', 'localcode.js')

describe.skipIf(!existsSync(ENTRY))('localcode acp', () => {
  it.each([[['acp']], [['acp', '--help']], [['acp', '-v']]])('%j answers initialize with clean JSON lines and exits 0 when stdin closes', async (argv) => {
    const home = mkdtempSync(join(tmpdir(), 'localcode-acp-'))
    const child = spawn(process.execPath, [ENTRY, ...argv], {
      env: { ...process.env, LOCALCODE_HOME: home, USERPROFILE: home, HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const exited = new Promise<number | null>((res) => child.on('exit', (code) => res(code)))

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n')
    const start = Date.now()
    while (!out.includes('\n') && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 25))

    const lines = out.split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
    const msg = JSON.parse(lines[0])
    expect(msg.id).toBe(1)
    expect(msg.result.protocolVersion).toBe(1)

    child.stdin.end()
    const timeout = new Promise<'timeout'>((res) => setTimeout(() => res('timeout'), 3000))
    expect(await Promise.race([exited, timeout])).toBe(0)
    for (const line of out.split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow()
  }, 20000)
})
