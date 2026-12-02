import { describe, it, expect, afterEach } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager fixes its directory at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-bg-'))
const { BackgroundJobs, jobs, cleanOutput, formatDuration, MAX_RUNNING, BUFFER_CHARS, READ_MAX_CHARS } = await import('../../src/agent/tools/background')
const { executeTool } = await import('../../src/agent/tools')
const { AgentRuntime } = await import('../../src/agent/AgentRuntime')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { describeTool } = await import('../../src/shared/toolText')

const cm = () => ConfigManager.getInstance()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** A command that prints its pid, then `text` every 50 ms, forever. */
const ticker = (text = 'tick') => `node -e "console.log('pid=' + process.pid);setInterval(()=>console.log('${text}'),50)"`
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const pidOf = (s: string) => Number(/pid=(\d+)/.exec(s)?.[1] ?? 0)
async function until(cond: () => boolean, ms = 8000) {
  const start = Date.now()
  while (!cond() && Date.now() - start < ms) await sleep(25)
  return cond()
}

const made: InstanceType<typeof BackgroundJobs>[] = []
const fresh = () => { const j = new BackgroundJobs(); made.push(j); return j }
afterEach(() => { for (const j of made.splice(0)) j.stopAll(); jobs.stopAll() })

describe('background commands', () => {
  it('start, print, are read in parts and stop with their whole tree', async () => {
    const j = fresh()
    const r = await j.start(ticker(), process.cwd(), { owner: 'c1', waitMs: 2000 })
    expect(r.success).toBe(true)
    expect(r.output).toContain('Started in the background as bg1')
    expect(r.output).toContain('shell_output {"id": "bg1"}')
    const pid = pidOf(r.output)
    expect(pid).toBeGreaterThan(0)
    expect(alive(pid)).toBe(true)
    expect(j.list('c1')).toEqual([expect.objectContaining({ id: 'bg1', state: 'running', command: ticker() })])

    await sleep(300)
    const first = j.read('bg1', 'c1')
    expect(first.output).toMatch(/^bg1 is running/)
    expect(first.output).toContain('tick')
    // A second read right away has nothing new it already returned.
    const second = j.read('bg1', 'c1')
    expect(second.output.split('\n').filter((l) => l === 'tick').length).toBeLessThan(first.output.split('\n').filter((l) => l === 'tick').length)

    const stopped = j.stopTool('bg1', 'c1')
    expect(stopped.output).toContain('Stopped bg1')
    expect(await until(() => !alive(pid))).toBe(true)
    expect(j.get('bg1', 'c1')).toEqual(expect.objectContaining({ state: 'stopped' }))
    expect(j.read('bg1', 'c1').output).toMatch(/^bg1 was stopped/)
    // Stopping again says so, without failing.
    expect(j.stopTool('bg1', 'c1').output).toContain('not running any more')
  }, 20000)

  it('report a command that fails at once, with its exit code and output', async () => {
    const j = fresh()
    const r = await j.start(`node -e "console.error('boom');process.exit(3)"`, process.cwd(), { owner: 'c1', waitMs: 4000 })
    expect(r.success).toBe(false)
    // PowerShell reports 1 for any failed command; bash passes the 3 on.
    expect(r.error).toMatch(/^bg1 exited with code [13] right away/)
    expect(r.error).toContain('boom')
    expect(j.runningCount()).toBe(0)
  }, 20000)

  it('run at most five at once; a sixth is refused and names the ones to stop', async () => {
    const j = fresh()
    for (let i = 0; i < MAX_RUNNING; i++) {
      const r = await j.start(ticker(), process.cwd(), { owner: 'c1', waitMs: 0 })
      expect(r.success).toBe(true)
    }
    const sixth = await j.start(ticker(), process.cwd(), { owner: 'c1', waitMs: 0 })
    expect(sixth.success).toBe(false)
    expect(sixth.error).toContain('5 background commands are running already')
    expect(sixth.error).toContain('bg1 (')
    // Another chat is not told about commands that are not its own.
    const other = await j.start(ticker(), process.cwd(), { owner: 'c2', waitMs: 0 })
    expect(other.error).toContain("None of them is this chat's")
    expect(other.error).not.toContain('bg1')
    j.stop('bg2', 'c1')
    expect((await j.start(ticker(), process.cwd(), { owner: 'c1', waitMs: 0 })).success).toBe(true)
  }, 30000)

  it('belong to their chat: another chat can neither read nor stop them', async () => {
    const j = fresh()
    await j.start(ticker(), process.cwd(), { owner: 'c1', waitMs: 0 })
    expect(j.read('bg1', 'c2').success).toBe(false)
    expect(j.read('bg1', 'c2').error).toContain('No background command "bg1" in this chat')
    expect(j.stopTool('bg1', 'c2').success).toBe(false)
    expect(j.get('bg1', 'c1')?.state).toBe('running')
    expect(j.list('c2')).toEqual([])
    expect(j.list(undefined, true)).toHaveLength(1)
  }, 20000)

  it('take no id that is not one of theirs', async () => {
    const j = fresh()
    await j.start(ticker(), process.cwd(), { owner: 'c1', waitMs: 0 })
    for (const bad of ['../bg1', 'bg1; rm -rf /', 'BG1', 'bg01', 'bg', '', 'bg1 ', '__proto__']) {
      if (bad === 'bg1 ') continue // trimmed, so it is bg1
      expect(j.read(bad, 'c1').success).toBe(false)
      expect(j.stop(bad, 'c1')).toBe(false)
    }
  }, 20000)

  it('end with their chat, and all of them with the process', async () => {
    const j = fresh()
    const a = await j.start(ticker('a'), process.cwd(), { owner: 'c1', waitMs: 2000 })
    const b = await j.start(ticker('b'), process.cwd(), { owner: 'c2', waitMs: 2000 })
    const pa = pidOf(a.output), pb = pidOf(b.output)
    expect(j.stopOwner('c1')).toBe(1)
    expect(await until(() => !alive(pa))).toBe(true)
    expect(alive(pb)).toBe(true)
    expect(j.list('c1')).toEqual([])
    j.stopAll()
    expect(await until(() => !alive(pb))).toBe(true)
  }, 20000)

  it('keep only the newest output, and say when some was dropped', async () => {
    const j = fresh()
    // Prints well over the buffer at once, then waits.
    const big = `node -e "process.stdout.write('x'.repeat(${BUFFER_CHARS + 50_000}) + 'END');setInterval(()=>{},1000)"`
    await j.start(big, process.cwd(), { owner: 'c1', waitMs: 0 })
    expect(await until(() => (j.tail('bg1', 'c1') ?? '').endsWith('END'))).toBe(true)
    expect((j.tail('bg1', 'c1', Infinity) ?? '').length).toBeLessThanOrEqual(BUFFER_CHARS)
    const r = j.read('bg1', 'c1')
    expect(r.output).toContain('earlier characters were dropped')
    expect(r.output).toContain('characters skipped, showing the newest')
    expect(r.output.length).toBeLessThan(READ_MAX_CHARS + 500)
    expect(r.output.endsWith('END')).toBe(true)
  }, 20000)

  it('tell who listens when they start and end', async () => {
    const j = fresh()
    const seen: Array<string | undefined> = []
    j.on('changed', (owner: string | undefined) => seen.push(owner))
    await j.start(`node -e "setTimeout(()=>{},200)"`, process.cwd(), { owner: 'c9', waitMs: 0 })
    expect(seen).toEqual(['c9'])
    expect(await until(() => j.get('bg1', 'c9')?.state === 'exited')).toBe(true)
    expect(seen).toEqual(['c9', 'c9'])
    expect(j.get('bg1', 'c9')).toEqual(expect.objectContaining({ exitCode: 0 }))
  }, 20000)
})

describe('cleanOutput', () => {
  it('takes out escape sequences and control characters, keeps line breaks and tabs', () => {
    expect(cleanOutput('\x1b[32mready\x1b[0m in 300ms\r\n\tok\x07\x1b]0;title\x07!')).toBe('ready in 300ms\n\tok!')
    expect(cleanOutput('a\rb')).toBe('a\nb')
  })
})

describe('formatDuration', () => {
  it('reads like a clock', () => {
    expect(formatDuration(3_400)).toBe('3s')
    expect(formatDuration(134_000)).toBe('2m 14s')
    expect(formatDuration(3_900_000)).toBe('1h 05m')
  })
})

describe('the tools', () => {
  it('run_shell with background starts one for the calling chat; shell_output and shell_stop reach only it', async () => {
    const start = await executeTool({ tool: 'run_shell', arguments: { command: ticker(), background: true } }, process.cwd(), undefined, 'chat-a')
    expect(start.success).toBe(true)
    const id = /as (bg\d+)/.exec(start.output)![1]
    expect((await executeTool({ tool: 'shell_output', arguments: { id } }, process.cwd(), undefined, 'chat-b')).success).toBe(false)
    expect((await executeTool({ tool: 'shell_output', arguments: { id } }, process.cwd(), undefined, 'chat-a')).success).toBe(true)
    expect((await executeTool({ tool: 'shell_stop', arguments: { id } }, process.cwd(), undefined, 'chat-a')).output).toContain(`Stopped ${id}`)
  }, 20000)

  it('a stopped task starts none', async () => {
    jobs.stopOwner('chat-a')
    const ctl = new AbortController()
    ctl.abort()
    const r = await executeTool({ tool: 'run_shell', arguments: { command: ticker(), background: true } }, process.cwd(), undefined, 'chat-a', ctl.signal)
    expect(r.success).toBe(false)
    expect(jobs.list('chat-a')).toEqual([])
  })

  it('read as "start", "output" and "stop" in the transcript', () => {
    expect(describeTool('run_shell', { command: 'npm run dev', background: true })).toEqual(['start', 'npm run dev'])
    expect(describeTool('run_shell', { command: 'npm test' })).toEqual(['run', 'npm test'])
    expect(describeTool('shell_output', { id: 'bg1' })).toEqual(['output', 'bg1'])
    expect(describeTool('shell_stop', { id: 'bg1' })).toEqual(['stop', 'bg1'])
  })
})

// ── Approval: a background command is a run_shell call and asks like one ─────

async function fakeServer(turns: unknown[][]) {
  const server = createServer((req, res) => {
    req.on('data', () => undefined)
    req.on('end', () => {
      const chunks = turns.shift() ?? [{ choices: [{ delta: { content: 'DONE: out of script' } }] }]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, close: () => server.close() }
}
const call = (name: string, args: unknown) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]
const finish = [{ choices: [{ delta: { content: 'DONE: ok' } }] }]

async function runOne(dir: string, name: string, args: unknown, opts: { answer?: boolean; delivered?: boolean } = {}) {
  const srv = await fakeServer([call(name, args), finish])
  cm().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' } })
  const agent = new AgentRuntime()
  const asked: Array<{ reason: string; rule?: string; dangerous?: boolean; once?: boolean }> = []
  const results: Array<{ success: boolean; output?: string; error?: string }> = []
  agent.on('confirm_required', (c: { reason: string; rule?: string; dangerous?: boolean; once?: boolean }) => {
    asked.push({ reason: c.reason, rule: c.rule, dangerous: c.dangerous, once: c.once })
    setTimeout(() => agent.confirm(opts.answer ?? true), 5)
  })
  agent.on('tool_result', ({ result }: { result: { success: boolean; output?: string; error?: string } }) => results.push(result))
  const done = new Promise<void>((r) => agent.on('done', () => r()))
  await agent.run('go', dir, [], 'build', [], 'chat-run', { delivered: !!opts.delivered })
  await done
  srv.close()
  return { asked, results }
}
const tempDir = (name: string) => mkdtempSync(join(tmpdir(), `lc-bg-${name}-`))

describe('approval', () => {
  afterEach(() => { cm().set({ permissions: undefined, trustedPaths: [] }) })

  it('asks in a folder that is not trusted, says it runs in the background and offers the same rule as a shell command', async () => {
    const { asked, results } = await runOne(tempDir('ask'), 'run_shell', { command: ticker(), background: true }, { answer: false })
    expect(asked).toEqual([expect.objectContaining({ reason: `Shell, in the background: ${ticker()}` })])
    // The rule is the command itself: an "Always allow" covers it with and without background.
    expect(asked[0].rule).toBeUndefined() // the ticker has shell operators (; and ()), so no rule
    expect(results[0].success).toBe(false)
    expect(jobs.list('chat-run')).toEqual([])
  }, 20000)

  it('offers the same "Always allow" rule as for the command in the foreground', async () => {
    const { asked } = await runOne(tempDir('rule'), 'run_shell', { command: 'node --version', background: true }, { answer: false })
    expect(asked).toEqual([expect.objectContaining({ rule: 'shell(node --version)' })])
  }, 20000)

  it('a deny rule refuses it without asking', async () => {
    cm().set({ permissions: { deny: ['shell(node:*)'] } })
    const { asked, results } = await runOne(tempDir('deny'), 'run_shell', { command: ticker(), background: true })
    expect(asked).toEqual([])
    expect(results[0]).toEqual(expect.objectContaining({ success: false, error: expect.stringContaining('shell(node:*)') }))
    expect(jobs.list('chat-run')).toEqual([])
  }, 20000)

  it('an allow rule for the command starts it without asking', async () => {
    cm().set({ permissions: { allow: ['shell(node --version)'] } })
    const { asked, results } = await runOne(tempDir('allow'), 'run_shell', { command: 'node --version', background: true })
    expect(asked).toEqual([])
    expect(results[0].success).toBe(true)
  }, 20000)

  it('a dangerous command asks even in a trusted folder', async () => {
    const dir = tempDir('danger')
    cm().trustPath(dir)
    const { asked } = await runOne(dir, 'run_shell', { command: 'git push lc-nowhere --force', background: true }, { answer: false })
    expect(asked).toEqual([expect.objectContaining({ dangerous: true })])
  }, 20000)

  it('a turn another agent started asks every time, even in a trusted folder', async () => {
    const dir = tempDir('delivered')
    cm().trustPath(dir)
    const { asked } = await runOne(dir, 'run_shell', { command: 'node --version', background: true }, { delivered: true, answer: false })
    expect(asked).toEqual([expect.objectContaining({ once: true })])
  }, 20000)

  it('reading and stopping ask nothing', async () => {
    const { asked, results } = await runOne(tempDir('read'), 'shell_output', { id: 'bg999' })
    expect(asked).toEqual([])
    expect(results[0].success).toBe(false)
  }, 20000)
})
