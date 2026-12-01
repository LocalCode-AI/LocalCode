// A fake MCP server on stdio for the tests. Tools:
//   echo {text}      -> the text back
//   fail             -> isError result
//   slow {ms}        -> answers after ms
//   crash            -> exits with code 3, printing FAKE_SECRET to stderr
//   grow             -> adds a tool "extra" and sends notifications/tools/list_changed
//   noisy            -> text with terminal escape codes
// Flags: --fail-init (exits before answering), --tools N (N more tools t0..tN-1),
// --pidfile FILE (writes its pid), --crash-on-start (exits right after initialize).

import { writeFileSync } from 'fs'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }

if (value('--pidfile')) writeFileSync(value('--pidfile'), String(process.pid))
if (flag('--fail-init')) {
  process.stderr.write('fake: cannot start, missing config\n')
  process.exit(2)
}

let extra = false
const more = Number(value('--tools') ?? 0)

function tools() {
  const list = [
    { name: 'echo', description: 'Echo the text back', inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'fail', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
    { name: 'slow', description: 'Answers late', inputSchema: { type: 'object', properties: { ms: { type: 'number' } } } },
    { name: 'crash', description: 'Exits', inputSchema: { type: 'object' } },
    { name: 'grow', description: 'Adds a tool' },
    { name: 'noisy', description: 'Prints escape codes\u001b[31m', inputSchema: { type: 'object', properties: {} } },
  ]
  for (let i = 0; i < more; i++) list.push({ name: `t${i}`, description: `Tool ${i}`, inputSchema: { type: 'object', properties: {} } })
  if (extra) list.push({ name: 'extra', description: 'Added later', inputSchema: { type: 'object', properties: {} } })
  return list
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (line) handle(JSON.parse(line))
  }
})
process.stdin.on('end', () => process.exit(0))

function handle(msg) {
  if (msg.method === 'initialize') {
    reply(msg.id, { protocolVersion: msg.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '1.0.0' } })
    if (flag('--crash-on-start')) setTimeout(() => { process.stderr.write(`fake crashed, key ${process.env.FAKE_SECRET ?? ''}\n`); process.exit(4) }, 30)
    return
  }
  if (msg.method === 'notifications/initialized') return
  if (msg.method === 'tools/list') {
    // Two pages: the first tool alone, then the rest.
    const all = tools()
    if (!msg.params?.cursor) return reply(msg.id, { tools: all.slice(0, 1), nextCursor: 'p2' })
    return reply(msg.id, { tools: all.slice(1) })
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: a = {} } = msg.params
    if (name === 'echo') return reply(msg.id, { content: [{ type: 'text', text: `echo: ${a.text}` }] })
    if (name === 'fail') return reply(msg.id, { content: [{ type: 'text', text: 'it broke' }], isError: true })
    if (name === 'slow') return setTimeout(() => reply(msg.id, { content: [{ type: 'text', text: 'late' }] }), Number(a.ms ?? 1000))
    if (name === 'crash') {
      process.stderr.write(`fake crashed, key ${process.env.FAKE_SECRET ?? ''}\n`)
      process.exit(3)
    }
    if (name === 'grow') {
      extra = true
      reply(msg.id, { content: [{ type: 'text', text: 'grown' }] })
      send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
      return
    }
    if (name === 'noisy') return reply(msg.id, { content: [{ type: 'text', text: '\u001b[31mred\u001b[0m and \u0007bell' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] })
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${name}` } })
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
}
