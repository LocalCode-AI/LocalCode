import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

// ConfigManager fixes its directory at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-hunks-'))
const { AgentRuntime } = await import('../../src/agent/AgentRuntime')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { ChatSession } = await import('../../src/core/ChatSession')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { computeHunks } = await import('../../src/agent/hunks')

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

const BASE = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', ''].join('\n')
const BOTH = BASE.replace('two', 'TWO').replace('nine', 'NINE')

interface Card { diffPreview?: { hunks?: Array<{ oldLines: string[]; newLines: string[] }> } }

/**
 * Runs one tool call on file.txt (holding BASE) and answers its card with
 * `answer`; `meanwhile` changes the file while the card is open.
 */
async function runOne(name: string, args: unknown, answer: [boolean, boolean?, boolean?, number[]?], meanwhile?: (file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'lc-hunks-run-'))
  const file = join(dir, 'file.txt')
  writeFileSync(file, BASE)
  const srv = await fakeServer([call(name, args), finish])
  cm().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' } })
  const agent = new AgentRuntime()
  const cards: Card[] = []
  const results: Array<{ success: boolean; output: string; error?: string }> = []
  agent.on('confirm_required', (c: Card) => {
    cards.push(c)
    meanwhile?.(file)
    setTimeout(() => agent.confirm(...answer), 5)
  })
  agent.on('tool_result', ({ result }: { result: { success: boolean; output: string; error?: string } }) => results.push(result))
  let response = ''
  const done = new Promise<void>((r) => agent.on('done', (d: { response: string }) => { response = d.response; r() }))
  await agent.run('go', dir, [], 'build', [], 'chat1')
  await done
  srv.close()
  return { cards, results, response, bodies: srv.bodies, content: readFileSync(file, 'utf-8') }
}

beforeEach(() => cm().set({ permissions: undefined, trustedPaths: [] }))

describe('a card with several hunks', () => {
  it('shows them, and writes only the accepted ones', async () => {
    const r = await runOne('write_file', { path: 'file.txt', content: BOTH }, [true, false, false, [1]])
    expect(r.cards[0].diffPreview?.hunks?.map((h) => [h.oldLines, h.newLines])).toEqual([[['two'], ['TWO']], [['nine'], ['NINE']]])
    expect(r.content).toBe(BASE.replace('two', 'TWO'))
    expect(r.results[0]).toMatchObject({ success: true, output: expect.stringContaining('Applied 1 of 2 changes') })
    // The model hears which one was rejected, and the task goes on.
    expect(r.bodies[1]).toContain('rejected change 2 at line 9')
    expect(r.response).toBe('ok')
  })

  it('works for edit_file, too', async () => {
    const r = await runOne('edit_file', { path: 'file.txt', old: 'two\nthree\nfour\nfive', new: 'TWO\nthree\nfour\nFIVE' }, [true, false, false, [0]])
    expect(r.cards[0].diffPreview?.hunks).toHaveLength(2)
    expect(r.content).toBe(BASE.replace('five', 'FIVE'))
  })

  it('writes everything when nothing is rejected', async () => {
    const r = await runOne('write_file', { path: 'file.txt', content: BOTH }, [true])
    expect(r.content).toBe(BOTH)
  })

  it('rejecting every hunk denies the call', async () => {
    const r = await runOne('write_file', { path: 'file.txt', content: BOTH }, [true, false, false, [0, 1]])
    expect(r.content).toBe(BASE)
    expect(r.response).toContain('denied')
  })

  it('a hunk list that does not fit denies the call', async () => {
    for (const bad of [[2], [-1], [0.5]]) {
      const r = await runOne('write_file', { path: 'file.txt', content: BOTH }, [true, false, false, bad])
      expect(r.content).toBe(BASE)
    }
  })

  it('one hunk only: no hunks offered, and a reject list denies', async () => {
    const r = await runOne('write_file', { path: 'file.txt', content: BASE.replace('two', 'TWO') }, [true, false, false, [0]])
    expect(r.cards[0].diffPreview?.hunks).toBeUndefined()
    expect(r.content).toBe(BASE)
  })

  it('keeps what the user changed meanwhile when the hunk still fits', async () => {
    const r = await runOne('write_file', { path: 'file.txt', content: BOTH }, [true, false, false, [0]],
      (file) => writeFileSync(file, 'mine\n' + BASE))
    expect(r.content).toBe('mine\n' + BASE.replace('nine', 'NINE'))
  })

  it('writes nothing when the file changed where the hunk goes', async () => {
    const r = await runOne('write_file', { path: 'file.txt', content: BOTH }, [true, false, false, [0]],
      (file) => writeFileSync(file, BASE.replace('eight', 'mine')))
    expect(r.content).toBe(BASE.replace('eight', 'mine'))
    expect(r.results[0]).toMatchObject({ success: false, error: expect.stringContaining('Not written') })
  })
})

// ── Over a ChatSession and ACP ────────────────────────────────────────────────

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

const hunks = computeHunks(BASE, BOTH)
const toolCall = { tool: 'write_file', arguments: { path: 'file.txt', content: BOTH } }
const script = (withHunks = true): FakeScript => ({
  steps: [
    ['confirm_required', {
      toolCall, reason: 'Write file.txt', dangerous: false,
      diffPreview: { filePath: 'file.txt', oldLines: ['two'], newLines: ['TWO'], startLine: 2, contextBefore: [], contextAfter: [], ...(withHunks ? { hunks } : {}) },
    }],
    ['wait'],
    ['tool_call', { toolCall }],
    ['tool_result', { toolCall, result: { success: true, output: 'ok' } }],
  ],
  done: { response: 'ok', aborted: false },
})

async function overAcp(answer: Record<string, unknown>, s: FakeScript = script()) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const made: FakeRuntime[][] = []
  servers.push(startAcpServer(toServer, toClient, {
    createSession: (o) => {
      const fakes = fakeRuntimes(s)
      made.push(fakes.made)
      return new ChatSession({ ...o, createRuntime: fakes.create, persist: false })
    },
  }))
  const client = new RpcPeer(toClient, toServer)
  const updates: any[] = []
  client.onNotification('session/update', (p: any) => updates.push(p.update))
  client.onRequest('session/request_permission', () => answer)
  const sess: any = await client.request('session/new', { cwd: process.cwd() })
  await client.request('session/prompt', { sessionId: sess.sessionId, prompt: [{ type: 'text', text: 'go' }] })
  return { updates, rt: made[0][0] }
}

const allow = { outcome: { outcome: 'selected', optionId: 'allow' } }

describe('hunks over ACP', () => {
  it('the pending tool call carries the hunks', async () => {
    const { updates } = await overAcp(allow)
    const pending = updates.find((u) => u.status === 'pending')
    expect(pending._meta.localcode.hunks).toEqual(hunks)
  })

  it('an answer without rejectHunks allows the whole change (Zed and other clients)', async () => {
    const { rt } = await overAcp(allow)
    expect(rt.confirms).toEqual([[true, false]])
    expect(rt.rejects).toEqual([undefined])
  })

  it('rejectHunks reaches the runtime', async () => {
    const { rt } = await overAcp({ ...allow, _meta: { localcode: { rejectHunks: [1] } } })
    expect(rt.confirms).toEqual([[true, false]])
    expect(rt.rejects).toEqual([[1]])
  })

  it('rejecting every hunk, or one that is not there, denies', async () => {
    for (const bad of [[0, 1], [5], ['1'], 'all']) {
      const { rt } = await overAcp({ ...allow, _meta: { localcode: { rejectHunks: bad } } })
      expect(rt.confirms).toEqual([[false, false]])
    }
  })

  it('a reject list for a change without hunks denies', async () => {
    const { rt } = await overAcp({ ...allow, _meta: { localcode: { rejectHunks: [0] } } }, script(false))
    expect(rt.confirms).toEqual([[false, false]])
  })

  it('an empty list allows the whole change', async () => {
    const { rt } = await overAcp({ ...allow, _meta: { localcode: { rejectHunks: [] } } })
    expect(rt.confirms).toEqual([[true, false]])
    expect(rt.rejects).toEqual([undefined])
  })
})
