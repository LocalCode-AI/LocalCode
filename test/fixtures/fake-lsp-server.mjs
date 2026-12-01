// A language server for tests: answers initialize, hover ("fake hover") and
// shutdown over stdio, and ignores everything else.

let buf = Buffer.alloc(0)

const send = (msg) => {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`)
  process.stdout.write(body)
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  for (;;) {
    const sep = buf.indexOf('\r\n\r\n')
    if (sep === -1) return
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString())?.[1] ?? 0)
    if (buf.length < sep + 4 + len) return
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8'))
    buf = buf.subarray(sep + 4 + len)
    if (msg.id === undefined) continue
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true } } })
    else if (msg.method === 'textDocument/hover') send({ jsonrpc: '2.0', id: msg.id, result: { contents: 'fake hover' } })
    else send({ jsonrpc: '2.0', id: msg.id, result: null })
  }
})
process.stdin.on('end', () => process.exit(0))
