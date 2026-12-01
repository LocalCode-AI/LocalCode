import { describe, it, expect } from 'vitest'
import { runShell, killAllChildren, setDetachChildren } from '../../src/agent/tools/shell'

describe('killAllChildren', () => {
  it('stops a long-running command', async () => {
    setDetachChildren(true)
    const out: string[] = []
    const run = runShell(`node -e "console.log(process.pid);setInterval(()=>{},1000)"`, process.cwd(), (c) => out.push(c))
    const start = Date.now()
    while (!/\d+/.test(out.join('')) && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 25))
    const pid = Number(out.join('').match(/\d+/)![0])
    expect(() => process.kill(pid, 0)).not.toThrow()
    killAllChildren()
    await run
    await new Promise((r) => setTimeout(r, 200))
    expect(() => process.kill(pid, 0)).toThrow()
  }, 20000)

  it('an aborted signal stops that command only', async () => {
    const ctl = new AbortController()
    let out = ''
    const run = runShell(`node -e "console.log(process.pid);setInterval(()=>{},1000)"`, process.cwd(), (c) => { out += c }, ctl.signal)
    const start = Date.now()
    while (!/\d+/.test(out) && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 25))
    const pid = Number(out.match(/\d+/)![0])
    ctl.abort()
    const r = await run
    expect(r.success).toBe(false)
    expect(r.error).toBe('Command stopped: the task was cancelled.')
    await new Promise((r) => setTimeout(r, 200))
    expect(() => process.kill(pid, 0)).toThrow()
    // Already aborted: nothing starts.
    expect((await runShell('echo hi', process.cwd(), undefined, ctl.signal)).error).toBe('Command stopped: the task was cancelled.')
  }, 20000)
})
