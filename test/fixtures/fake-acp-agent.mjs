// A tiny ACP agent for tests, plain NDJSON JSON-RPC over stdio. It answers
// initialize and session/new, streams two agent_message_chunks per prompt, and
// on a prompt containing "needs-permission" asks the client first and reports
// the outcome in its answer. "whoami" answers with its folder and hub name;
// "die" streams a chunk and exits in the middle of the prompt.
// FAKE_ACP_PID_FILE: where to write its pid. FAKE_ACP_STUBBORN=1: it ignores the
// end of its input (only a kill ends it), like an adapter whose CLI lingers.
// FAKE_ACP_LOAD=1: it can load a session (it replays one chunk, "replayed").
// "mcpservers" answers with the MCP servers session/new gave it, as JSON.
// "slow" answers after 400 ms, or "stopped" when it is cancelled first.
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

if (process.env.FAKE_ACP_PID_FILE) writeFileSync(process.env.FAKE_ACP_PID_FILE, String(process.pid))

let nextId = 1
const waiting = new Map()
let cwd = ''
let mcpServers = []
let cancel = () => {}
const canLoad = process.env.FAKE_ACP_LOAD === '1'
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const request = (method, params) => new Promise((resolve) => {
  const id = nextId++
  waiting.set(id, resolve)
  send({ id, method, params })
})
const chunk = (sessionId, text) => send({
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
})

async function prompt(p) {
  const text = (p.prompt ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  if (text.includes('needs-permission')) {
    send({
      method: 'session/update',
      params: { sessionId: p.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'Edit README.md', kind: 'edit', status: 'pending' } },
    })
    const r = await request('session/request_permission', {
      sessionId: p.sessionId,
      toolCall: { toolCallId: 'call_1' },
      options: [
        { optionId: 'yes-always', name: 'Always Allow', kind: 'allow_always' },
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const o = r.result?.outcome
    chunk(p.sessionId, 'permission: ')
    chunk(p.sessionId, o?.outcome === 'selected' ? o.optionId : 'cancelled')
    return { stopReason: 'end_turn' }
  }
  if (text.includes('die')) {
    chunk(p.sessionId, 'about to go')
    setTimeout(() => process.exit(3), 50)
    return new Promise(() => {})
  }
  if (text.includes('mcpservers')) {
    chunk(p.sessionId, JSON.stringify(mcpServers))
    return { stopReason: 'end_turn' }
  }
  if (text.includes('whoami')) {
    chunk(p.sessionId, cwd + '|')
    chunk(p.sessionId, process.env.LOCALCODE_AGENT_NAME ?? '')
    return { stopReason: 'end_turn' }
  }
  if (text.includes('slow')) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { chunk(p.sessionId, 'slow done'); resolve({ stopReason: 'end_turn' }) }, 400)
      cancel = () => { clearTimeout(t); resolve({ stopReason: 'cancelled' }) }
    })
  }
  chunk(p.sessionId, 'Got: ')
  chunk(p.sessionId, text)
  return { stopReason: 'end_turn' }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === undefined) {
    const resolve = waiting.get(msg.id)
    waiting.delete(msg.id)
    resolve?.(msg)
    return
  }
  switch (msg.method) {
    case 'initialize':
      return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: canLoad }, authMethods: [] } })
    case 'session/load':
      if (!canLoad) return send({ id: msg.id, error: { code: -32601, message: 'Method not found: session/load' } })
      cwd = msg.params.cwd
      chunk(msg.params.sessionId, 'replayed')
      return send({ id: msg.id, result: null })
    case 'session/cancel':
      return cancel()
    case 'session/new':
      cwd = msg.params.cwd
      mcpServers = msg.params.mcpServers ?? []
      return send({ id: msg.id, result: { sessionId: 'fake-session' } })
    case 'session/prompt':
      return send({ id: msg.id, result: await prompt(msg.params) })
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } })
  }
})
if (process.env.FAKE_ACP_STUBBORN === '1') setInterval(() => {}, 1000)
else rl.on('close', () => process.exit(0))
