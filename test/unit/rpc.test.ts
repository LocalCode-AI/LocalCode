import { describe, it, expect } from 'vitest'
import { PassThrough } from 'stream'
import { RpcPeer } from '../../src/acp/rpc'

function pair() {
  const aToB = new PassThrough()
  const bToA = new PassThrough()
  return { a: new RpcPeer(bToA, aToB), b: new RpcPeer(aToB, bToA), aToB, bToA }
}

function nextLine(s: PassThrough): Promise<any> {
  return new Promise(resolve => {
    let buf = ''
    const on = (c: Buffer) => {
      buf += c.toString()
      const i = buf.indexOf('\n')
      if (i >= 0) { s.off('data', on); resolve(JSON.parse(buf.slice(0, i))) }
    }
    s.on('data', on)
  })
}

function lone() {
  const raw = new PassThrough()
  const out = new PassThrough()
  return { raw, out, peer: new RpcPeer(raw, out) }
}

describe('RpcPeer', () => {
  it('request round trip', async () => {
    const { a, b } = pair()
    b.onRequest('add', (p: any) => p.a + p.b)
    expect(await a.request('add', { a: 1, b: 2 })).toBe(3)
  })

  it('notification', async () => {
    const { a, b } = pair()
    const got = new Promise(r => b.onNotification('ping', r))
    a.notify('ping', { x: 1 })
    expect(await got).toEqual({ x: 1 })
  })

  it('split lines', async () => {
    const { raw, out, peer } = lone()
    peer.onRequest('add', (p: any) => p.a + p.b)
    const line = nextLine(out)
    raw.write('{"jsonrpc":"2.0","id":1,"me')
    raw.write('thod":"add","params":{"a":1,"b":1}}\n')
    const msg = await line
    expect(msg.id).toBe(1)
    expect(msg.result).toBe(2)
  })

  it('parse error, still answers next request', async () => {
    const { raw, out, peer } = lone()
    peer.onRequest('add', (p: any) => p.a + p.b)
    const l1 = nextLine(out)
    raw.write('{oops\n')
    expect((await l1).error.code).toBe(-32700)
    const l2 = nextLine(out)
    raw.write('{"jsonrpc":"2.0","id":2,"method":"add","params":{"a":2,"b":2}}\n')
    expect((await l2).result).toBe(4)
  })

  it('unknown method', async () => {
    const { a } = pair()
    await expect(a.request('nope')).rejects.toMatchObject({ code: -32601 })
  })

  it('handler error', async () => {
    const { a, b } = pair()
    b.onRequest('x', () => { throw { code: -32002, message: 'no session' } })
    await expect(a.request('x')).rejects.toMatchObject({ code: -32002, message: 'no session' })
  })

  it('batch is answered invalid request with null id', async () => {
    const { raw, out } = lone()
    const l = nextLine(out)
    raw.write('[]\n')
    const m = await l
    expect(m.id).toBeNull()
    expect(m.error.code).toBe(-32600)
  })

  it('rejects pending and fires onClose when input ends', async () => {
    const { a, b, aToB, bToA } = pair()
    b.onRequest('never', () => new Promise(() => {}))
    let closed = false
    a.onClose(() => { closed = true })
    const p = a.request('never')
    aToB.resume()
    bToA.end()
    await expect(p).rejects.toMatchObject({ code: -32603, message: 'connection closed' })
    expect(closed).toBe(true)
  })

  it('ignores responses with unknown id', async () => {
    const { raw, out } = lone()
    raw.write('{"jsonrpc":"2.0","id":99,"result":1}\n')
    await new Promise(r => setTimeout(r, 10))
    expect(out.read()).toBeNull()
  })

  it('does not ping-pong errors between two peers', async () => {
    const { a, aToB, bToA } = pair()
    const seen: string[] = []
    bToA.on('data', c => seen.push(String(c)))
    aToB.on('data', c => seen.push(String(c)))
    ;(a as any).onData('{oops\n')
    await new Promise(r => setTimeout(r, 30))
    expect(seen.length).toBe(1)
  })

  it('answers a final line without trailing newline', async () => {
    const { raw, out, peer } = lone()
    peer.onRequest('add', (p: any) => p.a + p.b)
    const l = nextLine(out)
    raw.write('{"jsonrpc":"2.0","id":5,"method":"add","params":{"a":1,"b":4}}')
    raw.end()
    expect((await l).result).toBe(5)
  })

  it('delivers in-flight replies after input end', async () => {
    const { raw, out, peer } = lone()
    peer.onRequest('slow', async () => { await new Promise(r => setTimeout(r, 20)); return 'ok' })
    const l = nextLine(out)
    raw.end('{"jsonrpc":"2.0","id":1,"method":"slow"}\n')
    expect((await l).result).toBe('ok')
  })

  it('does not crash on a rejecting async notification handler', async () => {
    const { raw, peer } = lone()
    const write = process.stderr.write.bind(process.stderr)
    let logged = ''
    process.stderr.write = ((c: any) => { logged += String(c); return true }) as any
    try {
      peer.onNotification('boom', async () => { throw new Error('bad') })
      raw.write('{"jsonrpc":"2.0","method":"boom"}\n')
      await new Promise(r => setTimeout(r, 20))
    } finally { process.stderr.write = write }
    expect(logged).toContain('bad')
  })

  it('drops a line over the size limit and goes on', async () => {
    const raw = new PassThrough()
    const out = new PassThrough()
    const peer = new RpcPeer(raw, out, { maxLine: 100 })
    peer.onRequest('add', (p: any) => p.a + p.b)
    const replies: any[] = []
    out.on('data', (c) => { for (const l of String(c).split('\n').filter(Boolean)) replies.push(JSON.parse(l)) })
    // In pieces: dropped once it outgrows the limit, its rest skipped up to its end.
    raw.write('{"jsonrpc":"2.0","id":1,"method":"add","params":{"pad":"')
    raw.write('x'.repeat(80))
    raw.write('x'.repeat(80))
    raw.write('"}}\n{"jsonrpc":"2.0","id":2,"method":"add","params":{"a":1,"b":1}}\n')
    // Whole in one chunk.
    raw.write(`{"pad":"${'y'.repeat(200)}"}\n{"jsonrpc":"2.0","id":3,"method":"add","params":{"a":2,"b":2}}\n`)
    await new Promise((r) => setTimeout(r, 20))
    // Replies to requests go out after their handler, so only the set is fixed.
    const tooLarge = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Message too large' } }
    expect(replies).toHaveLength(4)
    expect(replies).toEqual(expect.arrayContaining([
      tooLarge, { jsonrpc: '2.0', id: 2, result: 2 }, { jsonrpc: '2.0', id: 3, result: 4 },
    ]))
    expect(replies.filter((r) => r.id === null)).toEqual([tooLarge, tooLarge])
  })

  it('finds line breaks in a line that comes in many pieces', async () => {
    const { raw, out, peer } = lone()
    peer.onRequest('echo', (p: any) => p.s.length)
    const l = nextLine(out)
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'echo', params: { s: 'z'.repeat(50_000) } })
    for (let i = 0; i < line.length; i += 1000) raw.write(line.slice(i, i + 1000))
    raw.write('\n')
    expect((await l).result).toBe(50_000)
  })

  it('treats output errors as close', async () => {
    const { a, aToB } = pair()
    let closed = false
    a.onClose(() => { closed = true })
    aToB.emit('error', new Error('EPIPE'))
    expect(closed).toBe(true)
  })
})
