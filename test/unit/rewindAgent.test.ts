import { describe, it, expect } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager fixes its directory at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-rewind-agent-'))
const { AgentRuntime } = await import('../../src/agent/AgentRuntime')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { fileHistory } = await import('../../src/agent/fileHistory')
const { newChatId } = await import('../../src/core/chatStore')

/** A fake LM Studio answering each request with the next scripted turn. */
async function fakeServer(turns: unknown[][]) {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const chunks = turns.shift() ?? [{ choices: [{ delta: { content: 'DONE: out of script' } }] }]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => server.close() }
}

const call = (name: string, args: unknown) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]
const finish = [{ choices: [{ delta: { content: 'DONE: ok' } }] }]

describe('rewind with the real agent', () => {
  it('takes what a file tool left when the tool is done, so a later edit of yours is named', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-rewind-agent-dir-'))
    const file = join(dir, 'notes.txt')
    writeFileSync(file, 'before\n')
    const srv = await fakeServer([call('write_file', { path: 'notes.txt', content: 'agent\n' }), finish])
    ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'native' } })
    const owner = newChatId()
    const start = fileHistory.nextSeq(owner)!
    const agent = new AgentRuntime()
    agent.on('confirm_required', () => setTimeout(() => agent.confirm(true), 5))
    const done = new Promise<void>((r) => agent.on('done', () => r()))
    await agent.run('write it', dir, [], 'build', [], owner)
    await done
    srv.close()
    expect(readFileSync(file, 'utf8')).toBe('agent\n')

    // Untouched since: nothing to warn about.
    expect(fileHistory.plan(owner, start).files).toEqual([{ path: file, action: 'restore', changed: false }])
    // Your own edit after the agent's is named before going back.
    writeFileSync(file, 'mine\n')
    expect(fileHistory.plan(owner, start).files).toEqual([{ path: file, action: 'restore', changed: true }])
    expect(fileHistory.restore(owner, start)).toEqual([{ path: file, outcome: 'kept' }])
    expect(readFileSync(file, 'utf8')).toBe('mine\n')
  })
})
