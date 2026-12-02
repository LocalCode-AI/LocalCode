import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager reads ~/.localcode at import time: a home of the test's own.
const home = mkdtempSync(join(tmpdir(), 'lc-sub-home-'))
vi.stubEnv('USERPROFILE', home)
vi.stubEnv('HOME', home)
vi.stubEnv('LOCALCODE_HOME', home)

let AgentRuntime: typeof import('../../src/agent/AgentRuntime').AgentRuntime
let ConfigManager: typeof import('../../src/config/ConfigManager').ConfigManager
let sub: typeof import('../../src/agent/subagents')
let contextReport: typeof import('../../src/core/contextUsage').contextReport
beforeAll(async () => {
  ;({ AgentRuntime } = await import('../../src/agent/AgentRuntime'))
  ;({ ConfigManager } = await import('../../src/config/ConfigManager'))
  sub = await import('../../src/agent/subagents')
  ;({ contextReport } = await import('../../src/core/contextUsage'))
})

afterEach(() => {
  sub.subagentLimits.maxSteps = sub.SUBAGENT_MAX_STEPS
  sub.subagentLimits.timeoutMs = sub.SUBAGENT_TIMEOUT_MS
})

type Turn = unknown[] | { delay: number; chunks: unknown[] }

/** A fake LM Studio: each chat request gets the next scripted turn; /models lists `models`. */
async function fakeServer(turns: Turn[], models: string[] = ['m']) {
  const bodies: any[] = []
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ data: models.map((id) => ({ id })) }))
    }
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      bodies.push(JSON.parse(raw))
      const turn = turns[bodies.length - 1] ?? [{ choices: [{ delta: { content: 'DONE: out of script' } }] }]
      const { delay, chunks } = Array.isArray(turn) ? { delay: 0, chunks: turn } : turn
      const send = () => {
        if (res.destroyed) return
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
        res.end('data: [DONE]\n\n')
      }
      if (delay) setTimeout(send, delay)
      else send()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/v1`,
    bodies,
    close: () => { server.closeAllConnections?.(); server.close() },
  }
}

const call = (id: string, name: string, args: unknown) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]
const say = (text: string) => [{ choices: [{ delta: { content: text } }] }]

function project(trust = true) {
  const dir = mkdtempSync(join(tmpdir(), 'lc-sub-'))
  writeFileSync(join(dir, 'config.ts'), 'export const port = 8080\n')
  if (trust) ConfigManager.getInstance().trustPath(dir)
  return dir
}

function useServer(url: string) {
  ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: url, toolMode: 'native' } })
}

/** Runs the agent and collects what it emits. */
function watch(agent: InstanceType<typeof AgentRuntime>) {
  const events: Array<{ name: string; payload: any }> = []
  for (const name of ['tool_call', 'tool_result', 'subagent', 'confirm_required', 'notice', 'usage']) {
    agent.on(name, (payload: any) => events.push({ name, payload }))
  }
  const done = new Promise<any>((r) => agent.on('done', r))
  return { events, done }
}

const toolNames = (body: any): string[] => (body.tools ?? []).map((t: any) => t.function.name)

describe('the task tool', () => {
  it('runs an explore subagent with a fresh context and gives the main agent only its report', async () => {
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'explore', description: 'find the port', prompt: 'Where is the port set? Report file and line.' }),
      call('s1', 'read_file', { path: 'config.ts' }),
      say('DONE: The port is 8080, set in config.ts line 1.'),
      say('DONE: It is 8080.'),
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    await agent.run('which port does the app use?', dir)
    const result = await done
    srv.close()

    expect(result.response).toBe('It is 8080.')
    // The main agent is offered the task tool with the built-in subagents.
    const task = srv.bodies[0].tools.find((t: any) => t.function.name === 'task')
    expect(task.function.parameters.properties.agent.enum).toEqual(['explore', 'general'])
    expect(srv.bodies[0].messages[0].content).toContain('## Subagents')
    // The subagent starts fresh: its own prompt and the task only, and only the tools that look.
    const child = srv.bodies[1]
    expect(child.messages).toHaveLength(2)
    expect(child.messages[0].content).toContain('"explore", a LocalCode subagent')
    expect(child.messages[1].content).toContain('Where is the port set?')
    expect(toolNames(child)).toEqual(expect.arrayContaining(['read_file', 'search_files', 'web_fetch']))
    for (const name of ['write_file', 'run_shell', 'task', 'todo_write']) expect(toolNames(child)).not.toContain(name)
    // The main agent gets the report as the task's result, never the subagent's steps.
    const main = srv.bodies[3].messages
    expect(main.at(-1)).toMatchObject({ role: 'tool', content: 'The port is 8080, set in config.ts line 1.' })
    expect(JSON.stringify(main)).not.toContain('export const port')
    // The steps reach the UI as 'subagent' events of the task call, not as the agent's own.
    const taskCall = events.find((e) => e.name === 'tool_call')!.payload.toolCall
    expect(taskCall.tool).toBe('task')
    const steps = events.filter((e) => e.name === 'subagent').map((e) => e.payload)
    expect(steps.map((s) => s.kind)).toEqual(['tool_call', 'tool_result'])
    expect(steps.every((s) => s.parent === taskCall && s.agent === 'explore')).toBe(true)
    expect(steps[1].result.success).toBe(true)
    expect(events.filter((e) => e.name === 'tool_call')).toHaveLength(1)
    // Only the main chat's requests count for the context shown.
    expect(events.filter((e) => e.name === 'usage')).toHaveLength(0)
  })

  it('keeps explore to the tools that look, and never nests', async () => {
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'explore', prompt: 'look around' }),
      call('s1', 'write_file', { path: 'evil.txt', content: 'x' }),
      call('s2', 'task', { agent: 'explore', prompt: 'again' }),
      say('DONE: nothing written'),
      say('DONE: ok'),
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    await agent.run('look around please', dir)
    await done
    srv.close()

    expect(existsSync(join(dir, 'evil.txt'))).toBe(false)
    const results = events.filter((e) => e.name === 'subagent' && e.payload.kind === 'tool_result').map((e) => e.payload.result)
    expect(results[0]).toMatchObject({ success: false, error: 'Not available to the explore subagent.' })
    expect(results[1]).toMatchObject({ success: false, error: 'A subagent cannot start another subagent.' })
    // Five requests: no second subagent was started.
    expect(srv.bodies).toHaveLength(5)
  })

  it('stops a subagent at its step limit and tells the main agent', async () => {
    sub.subagentLimits.maxSteps = 2
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'explore', prompt: 'read forever' }),
      call('s1', 'read_file', { path: 'config.ts', start_line: 1 }),
      call('s2', 'list_files', { path: '.' }),
      say('DONE: gave up'),
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    await agent.run('read everything', dir)
    await done
    srv.close()
    const result = events.find((e) => e.name === 'tool_result')!.payload.result
    expect(result).toMatchObject({ success: false })
    expect(result.error).toContain('used all its 2 steps')
    expect(srv.bodies).toHaveLength(4)
  })

  it('stops a subagent that runs out of time', async () => {
    sub.subagentLimits.timeoutMs = 300
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'explore', prompt: 'slow' }),
      { delay: 5000, chunks: say('DONE: too late') },
      say('DONE: fine'),
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    await agent.run('do the slow thing', dir)
    expect((await done).response).toBe('fine')
    srv.close()
    const result = events.find((e) => e.name === 'tool_result')!.payload.result
    expect(result.success).toBe(false)
    expect(result.error).toContain('ran out of time')
  }, 15000)

  it('stops the subagent when the turn is stopped', async () => {
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'explore', prompt: 'slow' }),
      { delay: 10000, chunks: say('DONE: too late') },
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { done } = watch(agent)
    const run = agent.run('do the slow thing', dir)
    await vi.waitFor(() => expect(srv.bodies).toHaveLength(2), { timeout: 5000 })
    agent.abort()
    expect((await done).aborted).toBe(true)
    await run
    srv.close()
    // Nothing more was asked after the stop.
    expect(srv.bodies).toHaveLength(2)
  }, 15000)

  it('asks for a general subagent step in the same chat, marked as the subagent\'s', async () => {
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'general', prompt: 'write notes.txt' }),
      call('s1', 'write_file', { path: 'notes.txt', content: 'hi' }),
      say('DONE: wrote notes.txt'),
      say('DONE: done'),
    ])
    const dir = project(false)
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    agent.on('confirm_required', () => setTimeout(() => agent.confirm(true), 0))
    await agent.run('make notes', dir)
    expect((await done).response).toBe('done')
    srv.close()
    const ask = events.find((e) => e.name === 'confirm_required')!.payload
    expect(ask).toMatchObject({ subagent: 'general', toolCall: { tool: 'write_file' } })
    expect(ask.parent.tool).toBe('task')
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('hi')
  })

  it('stops the whole task when a subagent step is denied', async () => {
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'general', prompt: 'write notes.txt' }),
      call('s1', 'write_file', { path: 'notes.txt', content: 'hi' }),
      say('DONE: should not come'),
    ])
    const dir = project(false)
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { done } = watch(agent)
    agent.on('confirm_required', () => setTimeout(() => agent.confirm(false), 0))
    await agent.run('make notes', dir)
    const result = await done
    srv.close()
    expect(result).toMatchObject({ aborted: true, response: 'Task stopped: action denied by user.' })
    expect(existsSync(join(dir, 'notes.txt'))).toBe(false)
    expect(srv.bodies).toHaveLength(2)
  })

  it('holds a subagent to your permission rules and hooks', async () => {
    const hookFile = join(mkdtempSync(join(tmpdir(), 'lc-sub-hook-')), 'guard.js')
    writeFileSync(hookFile, "process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('no writes here'); process.exit(2) })")
    const cm = ConfigManager.getInstance()
    cm.set({ permissions: { deny: ['shell(echo ruled)'] }, hooks: { preToolUse: [{ match: 'edit', run: `node "${hookFile}"`, name: 'guard' }] } } as any)
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'general', prompt: 'try things' }),
      call('s1', 'run_shell', { command: 'echo ruled' }),
      call('s2', 'write_file', { path: 'guarded.txt', content: 'x' }),
      say('DONE: both refused'),
      say('DONE: ok'),
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    try {
      await agent.run('try the things', dir)
      await done
    } finally {
      srv.close()
      cm.set({ permissions: { deny: [] }, hooks: undefined } as any)
    }
    const results = events.filter((e) => e.name === 'subagent' && e.payload.kind === 'tool_result').map((e) => e.payload.result)
    expect(results[0].error).toContain('denied by the permission rule')
    expect(results[1].error).toBe('Blocked by the user\'s hook "guard": no writes here')
    expect(existsSync(join(dir, 'guarded.txt'))).toBe(false)
  }, 20000)

  it('gives a subagent of another agent\'s turn no trust of yours: each step asks, allow once or deny only', async () => {
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'general', prompt: 'write it' }),
      call('s1', 'write_file', { path: 'x.txt', content: 'x' }),
      say('DONE: wrote it'),
      say('DONE: ok'),
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    agent.on('confirm_required', () => setTimeout(() => agent.confirm(true), 0))
    await agent.run('write x', dir, [], 'build', [], undefined, { delivered: true })
    await done
    srv.close()
    const ask = events.find((e) => e.name === 'confirm_required')!.payload
    expect(ask).toMatchObject({ once: true, subagent: 'general' })
    expect(ask.rule).toBeUndefined()
  })

  it('keeps a general subagent to reading in plan mode', async () => {
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'general', prompt: 'write notes.txt' }),
      call('s1', 'write_file', { path: 'notes.txt', content: 'hi' }),
      say('DONE: could not write'),
      say('DONE: planned'),
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    await agent.run('plan the notes', dir, [], 'plan')
    await done
    srv.close()
    expect(existsSync(join(dir, 'notes.txt'))).toBe(false)
    const step = events.find((e) => e.name === 'subagent' && e.payload.kind === 'tool_result')!.payload
    expect(step.result.error).toContain('not available in plan mode')
    expect(toolNames(srv.bodies[1])).not.toContain('write_file')
  })

  it('reports an unknown subagent and an empty prompt without starting one', async () => {
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'nobody', prompt: 'x' }),
      call('m2', 'task', { agent: 'explore', prompt: '  ' }),
      say('DONE: ok'),
    ])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    await agent.run('try it', dir)
    await done
    srv.close()
    const errors = events.filter((e) => e.name === 'tool_result').map((e) => e.payload.result.error)
    expect(errors[0]).toContain('There is no subagent "nobody". Available: explore, general.')
    expect(errors[1]).toContain('The prompt is empty')
    expect(srv.bodies).toHaveLength(3)
  })

  it('is not offered in a chat without a project', async () => {
    const srv = await fakeServer([say('Hello there, a long enough answer.')])
    useServer(srv.url)
    const agent = new AgentRuntime({ toolPolicy: 'web' })
    const { done } = watch(agent)
    await agent.run('tell me about the weather in a sentence', mkdtempSync(join(tmpdir(), 'lc-sub-chat-')))
    await done
    srv.close()
    expect(toolNames(srv.bodies[0])).not.toContain('task')
  })
})

describe('your own subagents', () => {
  const write = (dir: string, name: string, text: string) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), text)
  }

  it('are read from ~/.localcode/agents, and a project\'s only in a trusted folder', () => {
    write(join(home, '.localcode', 'agents'), 'reviewer.md', '---\nname: reviewer\ndescription: Reviews a change\ntools: read_file, git_diff\n---\nLook for bugs.\n')
    const dir = mkdtempSync(join(tmpdir(), 'lc-sub-proj-'))
    write(join(dir, '.localcode', 'agents'), 'docs.md', '---\ndescription: Writes docs\ntools:\n  - read_file\n  - write_file\n---\nWrite docs.\n')
    write(join(dir, '.localcode', 'agents'), 'explore.md', '---\ndescription: mine\ntools: all\n---\nx\n')

    const untrusted = sub.discoverSubagents(dir, { trusted: false })
    expect(untrusted.agents.map((a) => a.name)).toEqual(['reviewer'])
    const trusted = sub.discoverSubagents(dir, { trusted: true })
    expect(trusted.agents.map((a) => a.name)).toEqual(['docs', 'reviewer'])
    const docs = trusted.agents.find((a) => a.name === 'docs')!
    expect([...(docs.tools as Set<string>)]).toEqual(['read_file', 'write_file'])
    expect(docs.prompt).toBe('Write docs.')
    // A built-in keeps its name: explore stays read-only.
    expect(trusted.skipped.map((s) => s.reason)).toContain('"explore" is a built-in subagent')
  })

  it('parse safely', () => {
    expect(sub.parseSubagentFile('no frontmatter', 'a.md', 'user')).toEqual({ error: 'no frontmatter (the file must start with ---)' })
    expect(sub.parseSubagentFile('---\nname: ../evil\ndescription: x\n---\n', 'a.md', 'user')).toHaveProperty('error')
    expect(sub.parseSubagentFile('---\ndescription: x\ntools: task, todo_write\n---\n', 'a.md', 'user')).toEqual({ error: 'no usable tools listed' })
    // No tools named: it may only look.
    const plain = sub.parseSubagentFile('---\ndescription: "a \x1b[31mred\x1b[0m one"\n---\nBody', 'plain.md', 'user')
    expect('def' in plain && plain.def.tools).toBe(sub.EXPLORE_TOOLS)
    expect('def' in plain && plain.def.description).not.toContain('\x1b')
    const all = sub.parseSubagentFile('---\ndescription: x\ntools: [all]\n---\n', 'b.md', 'user')
    expect('def' in all && all.def.tools).toBe('all')
    expect('def' in all && sub.subagentAllows(all.def, 'task')).toBe(false)
  })

  it('run with their own prompt and tools, on the model they name only when the server has it', async () => {
    write(join(home, '.localcode', 'agents'), 'counter.md', '---\nname: counter\ndescription: Counts files\ntools: list_files\nmodel: big-model\n---\nCount the files and say how many.\n')
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'counter', prompt: 'count' }),
      say('DONE: 1 file'),
      say('DONE: one'),
    ], ['m'])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { events, done } = watch(agent)
    await agent.run('count the files', dir)
    await done
    srv.close()
    expect(srv.bodies[0].tools.find((t: any) => t.function.name === 'task').function.parameters.properties.agent.enum).toContain('counter')
    const child = srv.bodies[1]
    expect(child.model).toBe('m')
    expect(toolNames(child)).toEqual(['list_files'])
    expect(child.messages[0].content).toContain('Count the files and say how many.')
    expect(events.find((e) => e.name === 'notice')!.payload).toBe('The counter subagent\'s model big-model is not available, so it uses m.')
  })

  it('use the model they name when the server has it', async () => {
    write(join(home, '.localcode', 'agents'), 'big.md', '---\ndescription: Big\nmodel: big-model\n---\nx\n')
    const srv = await fakeServer([
      call('m1', 'task', { agent: 'big', prompt: 'go' }),
      say('DONE: ok'),
      say('DONE: ok'),
    ], ['m', 'big-model'])
    const dir = project()
    useServer(srv.url)
    const agent = new AgentRuntime()
    const { done } = watch(agent)
    await agent.run('use the big one', dir)
    await done
    srv.close()
    expect(srv.bodies[1].model).toBe('big-model')
    expect(srv.bodies[2].model).toBe('m')
  })

  it('count toward /context as the task tool and the list, never their steps', () => {
    const dir = project()
    const report = contextReport({ cwd: dir, mode: 'build', history: [], limit: 32000, lastRequest: 0, native: true })
    const tools = report.parts.find((p) => p.id === 'tools')!
    const without = contextReport({ cwd: null, mode: 'build', history: [], limit: 32000, lastRequest: 0, native: true })
    expect(tools.tokens).toBeGreaterThan(without.parts.find((p) => p.id === 'tools')!.tokens)
  })
})
