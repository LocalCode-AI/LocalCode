import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes } from './fakeRuntime'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-bg-acp-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { jobs } = await import('../../src/agent/tools/background')
const { jobsCommand, jobStatus, backgroundLabel } = await import('../../src/hooks/jobsCommand')
const { BackgroundJobs } = await import('../../src/agent/tools/background')
const { footerHints } = await import('../../src/shared/keymap')

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown(); jobs.stopAll() })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ticker = `node -e "console.log('ready');setInterval(()=>console.log('tick'),50)"`
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(cond: () => boolean, ms = 8000) {
  const start = Date.now()
  while (!cond() && Date.now() - start < ms) await sleep(25)
  return cond()
}

function setup() {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => new ChatSession({ ...o, compactor: null, createRuntime: fakeRuntimes().create }),
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const changed: Array<{ sessionId: string; jobs: any[] }> = []
  client.onNotification('_localcode/jobs/changed', (p: any) => changed.push(p))
  return { client, changed, server }
}

async function newChat(client: InstanceType<typeof RpcPeer>) {
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
  const s: any = await client.request('session/new', { cwd: mkdtempSync(join(tmpdir(), 'lc-bg-acp-dir-')), mcpServers: [] })
  return s.sessionId as string
}

describe('ACP background commands', () => {
  it('list a chat\'s commands, tell when they change, show the newest output and stop them', async () => {
    const { client, changed } = setup()
    const id = await newChat(client)
    expect(await client.request('_localcode/jobs/list', { sessionId: id })).toEqual([])

    await jobs.start(ticker, process.cwd(), { owner: id, waitMs: 0 })
    expect(await until(() => changed.length > 0)).toBe(true)
    expect(changed[0]).toEqual({ sessionId: id, jobs: [expect.objectContaining({ id: expect.stringMatching(/^bg\d+$/), state: 'running', command: ticker })] })
    const jobId = changed[0].jobs[0].id

    const list: any = await client.request('_localcode/jobs/list', { sessionId: id })
    expect(list).toEqual([expect.objectContaining({ id: jobId, state: 'running', startedAt: expect.any(Number) })])

    expect(await until(() => (jobs.tail(jobId, id) ?? '').includes('tick'))).toBe(true)
    const out: any = await client.request('_localcode/jobs/output', { sessionId: id, id: jobId })
    expect(out.job.id).toBe(jobId)
    expect(out.output).toContain('ready')

    const stopped: any = await client.request('_localcode/jobs/stop', { sessionId: id, id: jobId })
    expect(stopped).toEqual(expect.objectContaining({ id: jobId, state: 'stopped' }))
    expect(await until(() => changed.some((c) => c.jobs[0]?.state === 'stopped'))).toBe(true)
  }, 20000)

  it('give a chat nothing of another chat\'s commands', async () => {
    const { client, changed } = setup()
    const id = await newChat(client)
    const other: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await jobs.start(ticker, process.cwd(), { owner: id, waitMs: 0 })
    const jobId = jobs.list(id)[0].id
    expect(await client.request('_localcode/jobs/list', { sessionId: other.sessionId })).toEqual([])
    await expect(client.request('_localcode/jobs/output', { sessionId: other.sessionId, id: jobId })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/jobs/stop', { sessionId: other.sessionId, id: jobId })).rejects.toMatchObject({ code: -32002 })
    expect(jobs.get(jobId, id)?.state).toBe('running')
    expect(changed.every((c) => c.sessionId === id)).toBe(true)
    // A command of no open chat is nobody's news.
    await jobs.start(ticker, process.cwd(), { owner: 'not-a-chat', waitMs: 0 })
    await sleep(100)
    expect(changed.some((c) => c.sessionId === 'not-a-chat')).toBe(false)
    jobs.stopOwner('not-a-chat')
  }, 20000)

  it('refuse requests without a session or an id', async () => {
    const { client } = setup()
    await newChat(client)
    await expect(client.request('_localcode/jobs/list', {})).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/jobs/output', { sessionId: 's' })).rejects.toMatchObject({ code: -32602 })
    await expect(client.request('_localcode/jobs/stop', { sessionId: 's', id: '../bg1' })).rejects.toMatchObject({ code: -32002 })
  })

  it('end with the chat when it is deleted, and all with the agent', async () => {
    const { client, server } = setup()
    const id = await newChat(client)
    await jobs.start(`node -e "console.log('pid=' + process.pid);setInterval(()=>{},1000)"`, process.cwd(), { owner: id, waitMs: 0 })
    const jobId = jobs.list(id)[0].id
    expect(await until(() => /pid=\d+/.test(jobs.tail(jobId, id) ?? ''))).toBe(true)
    const pid = Number(/pid=(\d+)/.exec(jobs.tail(jobId, id)!)![1])
    await client.request('_localcode/chats/delete', { id })
    expect(jobs.list(id)).toEqual([])
    expect(await until(() => !alive(pid))).toBe(true)

    const id2: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await jobs.start(`node -e "console.log('pid=' + process.pid);setInterval(()=>{},1000)"`, process.cwd(), { owner: id2.sessionId, waitMs: 0 })
    const j2 = jobs.list(id2.sessionId)[0].id
    expect(await until(() => /pid=\d+/.test(jobs.tail(j2, id2.sessionId) ?? ''))).toBe(true)
    const pid2 = Number(/pid=(\d+)/.exec(jobs.tail(j2, id2.sessionId)!)![1])
    server.shutdown()
    expect(await until(() => !alive(pid2))).toBe(true)
  }, 30000)
})

describe('/jobs in the terminal', () => {
  const j = new BackgroundJobs()
  afterEach(() => j.stopAll())

  it('says when nothing runs', () => {
    const r = jobsCommand('', new BackgroundJobs())
    expect(r).toEqual(expect.objectContaining({ kind: 'info', lines: expect.arrayContaining(['Nothing runs in the background.']) }))
  })

  it('lists, shows output of and stops a command', async () => {
    await j.start(ticker, process.cwd(), { owner: 'tui', waitMs: 0 })
    expect(await until(() => (j.tail('bg1', 'tui') ?? '').includes('tick'))).toBe(true)
    const list = jobsCommand('', j)
    expect(list.kind).toBe('info')
    const lines = (list as { lines: string[] }).lines
    expect(lines[0]).toBe('**1 running**')
    expect(lines.some((l) => /● bg1\s+running \d+s\s+node -e/.test(l))).toBe(true)

    const out = jobsCommand(' bg1', j)
    expect(out).toEqual(expect.objectContaining({ kind: 'info', title: 'bg1' }))
    expect((out as { lines: string[] }).lines).toEqual(expect.arrayContaining(['  ready', '  /jobs stop bg1    Stop it']))

    expect(jobsCommand('stop bg1', j)).toEqual({ kind: 'done', text: `Stopped bg1: ${ticker}` })
    expect(jobsCommand('stop bg1', j)).toEqual(expect.objectContaining({ kind: 'done', text: expect.stringContaining('is not running (stopped after') }))
    expect(jobsCommand('stop all', j)).toEqual({ kind: 'done', text: 'Nothing runs in the background.' })
    expect(jobsCommand('stop bg7', j)).toEqual(expect.objectContaining({ kind: 'error', text: expect.stringContaining('No background command "bg7". There are: bg1.') }))
    expect(jobsCommand('stop', j).kind).toBe('error')
  }, 20000)

  it('stops all at once', async () => {
    const k = new BackgroundJobs()
    await k.start(ticker, process.cwd(), { owner: 'a', waitMs: 0 })
    await k.start(ticker, process.cwd(), { owner: 'b', waitMs: 0 })
    expect(jobsCommand('stop all', k)).toEqual({ kind: 'done', text: 'Stopped 2 background commands.' })
    expect(k.runningCount()).toBe(0)
  }, 20000)

  it('words the state of a command', () => {
    const base = { id: 'bg1', command: 'x', cwd: '.', startedAt: 0 }
    expect(jobStatus({ ...base, state: 'running' }, 134_000)).toBe('running 2m 14s')
    expect(jobStatus({ ...base, state: 'exited', exitCode: 1, endedAt: 12_000 })).toBe('exited 1 after 12s')
    expect(jobStatus({ ...base, state: 'stopped', endedAt: 3_000 })).toBe('stopped after 3s')
    expect(backgroundLabel(0)).toBe('')
    expect(backgroundLabel(2)).toBe('2 in background')
  })

  it('the footer names what runs in the background, idle and working', () => {
    const ctx = { uiMode: 'chat' as const, agentMode: 'build' as const, hasSuggestion: false, hasToolResults: false }
    expect(footerHints({ ...ctx, isRunning: false, background: 2 })[0]).toEqual({ keys: '/jobs', label: '2 in background' })
    expect(footerHints({ ...ctx, isRunning: true, background: 1 })).toContainEqual({ keys: '/jobs', label: '1 in background' })
    expect(footerHints({ ...ctx, isRunning: false, background: 0 }).some((h) => h.keys === '/jobs')).toBe(false)
  })
})
