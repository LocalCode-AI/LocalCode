import { describe, it, expect, beforeEach } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager fixes its directory at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-rules-agent-'))
const { AgentRuntime } = await import('../../src/agent/AgentRuntime')
const { ConfigManager } = await import('../../src/config/ConfigManager')

const cm = () => ConfigManager.getInstance()

/** A fake LM Studio answering each request with the next scripted turn; it keeps what it was sent. */
async function fakeServer(turns: unknown[][]) {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      bodies.push(body)
      const chunks = turns.shift() ?? [{ choices: [{ delta: { content: 'DONE: out of script' } }] }]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, bodies, close: () => server.close() }
}

const call = (name: string, args: unknown) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]
const finish = [{ choices: [{ delta: { content: 'DONE: ok' } }] }]

interface Asked { reason: string; once?: boolean; rule?: string; dangerous?: boolean }
type Answer = [approved: boolean, trust?: boolean, rule?: boolean]

/** Runs one tool call in `dir` and answers each card with `answer`. */
async function runOne(dir: string, name: string, args: unknown, opts: { delivered?: boolean; answer?: Answer } = {}) {
  const srv = await fakeServer([call(name, args), finish])
  cm().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' } })
  const agent = new AgentRuntime()
  const asked: Asked[] = []
  const results: Array<{ success: boolean; error?: string }> = []
  const answer = opts.answer ?? [true]
  agent.on('confirm_required', (c: Asked) => {
    asked.push({ reason: c.reason, once: c.once, rule: c.rule, dangerous: c.dangerous })
    setTimeout(() => agent.confirm(...answer), 5)
  })
  agent.on('tool_result', ({ result }: { result: { success: boolean; error?: string } }) => results.push(result))
  let response = ''
  const done = new Promise<void>((r) => agent.on('done', (d: { response: string }) => { response = d.response; r() }))
  await agent.run('go', dir, [], 'build', [], 'chat1', { delivered: !!opts.delivered })
  await done
  srv.close()
  return { asked, results, response, bodies: srv.bodies }
}

const tempDir = (name: string) => mkdtempSync(join(tmpdir(), `lc-rules-agent-${name}-`))

beforeEach(() => {
  cm().set({ permissions: undefined, trustedPaths: [] })
})

describe('allow rules', () => {
  it('run a command without asking in a folder that is not trusted', async () => {
    cm().set({ permissions: { allow: ['shell(echo ruled)'] } })
    const { asked, results } = await runOne(tempDir('allow'), 'run_shell', { command: 'echo ruled' })
    expect(asked).toEqual([])
    expect(results).toEqual([expect.objectContaining({ success: true })])
  })

  it('a chained command still asks', async () => {
    cm().set({ permissions: { allow: ['shell(echo ruled:*)'] } })
    const { asked } = await runOne(tempDir('chain'), 'run_shell', { command: 'echo ruled && echo more' })
    expect(asked).toHaveLength(1)
  })

  it('count for nothing in a turn another agent started', async () => {
    cm().set({ permissions: { allow: ['shell(echo ruled)'] } })
    const { asked } = await runOne(tempDir('delivered'), 'run_shell', { command: 'echo ruled' }, { delivered: true })
    expect(asked).toEqual([expect.objectContaining({ once: true })])
  })

  it('a dangerous command asks under a wide rule, and runs under one that names it', async () => {
    const dir = tempDir('danger')
    // Dangerous to CommandGuard, harmless here: the folder is no git repository.
    const command = 'git push lc-rules-nowhere --force'
    cm().set({ permissions: { allow: ['shell'] } })
    const wide = await runOne(dir, 'run_shell', { command }, { answer: [false] })
    expect(wide.asked).toEqual([expect.objectContaining({ dangerous: true })])
    cm().set({ permissions: { allow: [`shell(${command})`] } })
    const named = await runOne(dir, 'run_shell', { command })
    expect(named.asked).toEqual([])
  })
})

describe('deny rules', () => {
  it('refuse without asking, and the model hears why and goes on', async () => {
    const dir = tempDir('deny')
    cm().trustPath(dir)
    cm().set({ permissions: { deny: ['edit(secret/**)'] } })
    const { asked, results, response, bodies } = await runOne(dir, 'write_file', { path: 'secret/key.txt', content: 'x' })
    expect(asked).toEqual([])
    expect(results).toEqual([expect.objectContaining({ success: false, error: expect.stringContaining('edit(secret/**)') })])
    expect(existsSync(join(dir, 'secret', 'key.txt'))).toBe(false)
    // The task went on to the model's next answer.
    expect(response).toBe('ok')
    expect(bodies[1]).toContain('permission rule')
  })

  it('apply in a turn another agent started, too', async () => {
    cm().set({ permissions: { deny: ['shell(echo nope:*)'] } })
    const { asked, results } = await runOne(tempDir('deny-delivered'), 'run_shell', { command: 'echo nope' }, { delivered: true })
    expect(asked).toEqual([])
    expect(results[0]).toMatchObject({ success: false })
  })

  it('cover read-only tools', async () => {
    const dir = tempDir('deny-read')
    writeFileSync(join(dir, '.env'), 'SECRET=1')
    cm().set({ permissions: { deny: ['read(.env)'] } })
    const { results } = await runOne(dir, 'read_file', { path: '.env' })
    expect(results[0]).toMatchObject({ success: false })
    expect(JSON.stringify(results)).not.toContain('SECRET')
  })
})

describe('ask rules', () => {
  it('ask in a trusted folder, with allow once or deny only', async () => {
    const dir = tempDir('ask')
    cm().trustPath(dir)
    cm().set({ permissions: { ask: ['shell(echo careful:*)'] } })
    const { asked } = await runOne(dir, 'run_shell', { command: 'echo careful now' })
    expect(asked).toEqual([expect.objectContaining({ once: true, rule: undefined })])
  })

  it('make a read-only tool ask', async () => {
    const dir = tempDir('ask-read')
    writeFileSync(join(dir, 'a.txt'), 'hi')
    cm().set({ permissions: { ask: ['read'] } })
    const { asked } = await runOne(dir, 'read_file', { path: 'a.txt' })
    expect(asked).toHaveLength(1)
  })
})

describe('project rules', () => {
  const project = (rules: unknown) => {
    const dir = tempDir('project')
    mkdirSync(join(dir, '.localcode'))
    writeFileSync(join(dir, '.localcode', 'settings.json'), JSON.stringify({ permissions: rules }))
    return dir
  }

  it('do nothing in a folder that is not trusted', async () => {
    const dir = project({ allow: ['shell(echo project)'] })
    const { asked } = await runOne(dir, 'run_shell', { command: 'echo project' }, { answer: [false] })
    expect(asked).toHaveLength(1)
  })

  it('deny in a trusted folder', async () => {
    const dir = project({ deny: ['shell(echo project)'] })
    cm().trustPath(dir)
    const { asked, results } = await runOne(dir, 'run_shell', { command: 'echo project' })
    expect(asked).toEqual([])
    expect(results[0]).toMatchObject({ success: false, error: expect.stringContaining('project') })
  })
})

describe('"Always allow" on the card', () => {
  it('offers the command as a rule and stores it as the user\'s', async () => {
    const dir = tempDir('always')
    const first = await runOne(dir, 'run_shell', { command: 'echo always' }, { answer: [true, false, true] })
    expect(first.asked).toEqual([expect.objectContaining({ rule: 'shell(echo always)' })])
    expect(cm().get().permissions?.allow).toEqual(['shell(echo always)'])
    expect(cm().isTrusted(dir)).toBe(false)
    const again = await runOne(dir, 'run_shell', { command: 'echo always' })
    expect(again.asked).toEqual([])
  })

  it('is not offered, and not stored, in a turn another agent started', async () => {
    const { asked } = await runOne(tempDir('always-delivered'), 'run_shell', { command: 'echo always' }, { delivered: true, answer: [true, false, true] })
    expect(asked).toEqual([expect.objectContaining({ once: true, rule: undefined })])
    expect(cm().get().permissions?.allow ?? []).toEqual([])
  })

  it('is not offered for a dangerous command', async () => {
    const { asked } = await runOne(tempDir('always-danger'), 'run_shell', { command: 'git push lc-rules-nowhere --force' }, { answer: [false] })
    expect(asked).toEqual([expect.objectContaining({ dangerous: true, rule: undefined })])
  })
})
