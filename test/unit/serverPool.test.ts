import { describe, it, expect } from 'vitest'
import { poolServers, ServerPool, unreachable } from '../../src/llm/pool'
import { parseServers } from '../../src/shared/settings'

const A = 'http://desk:11434', B = 'http://mac-mini.local:11434'

describe('several model servers', () => {
  it('lists the main address first and each server once', () => {
    expect(poolServers({ baseURL: `${A}/`, servers: [B, 'http://DESK:11434', 'ftp://x', ''] }, 'http://localhost:11434')).toEqual([A, B])
    expect(poolServers({ servers: [B] }, 'http://localhost:11434')).toEqual(['http://localhost:11434', B])
  })

  it('sends a request to a server with the model, the least busy first, and leaves out one that is away', async () => {
    const models: Record<string, string[] | null> = { [A]: ['qwen:7b'], [B]: ['qwen:7b', 'big:32b'] }
    const pool = new ServerPool(async (u) => { const m = models[u]; if (!m) throw new Error('down'); return m })
    expect(await pool.order([A, B], 'big:32b')).toEqual([B, A])
    expect(await pool.order([A, B], 'qwen:7b')).toEqual([A, B])
    const done = pool.take(A)
    expect(await pool.order([A, B], 'qwen:7b')).toEqual([B, A])
    done()
    done()
    expect(pool.busyAt(A)).toBe(0)
    pool.away(A)
    expect(await pool.order([A, B], 'qwen:7b')).toEqual([B, A])
    expect(pool.guess([A, B], 'big:32b')).toBe(B)
  })

  it('counts a server that does not answer in time as away', async () => {
    let now = 0
    const pool = new ServerPool(async (u) => (u === A ? new Promise<string[]>(() => {}) : ['m']), () => now)
    expect(await pool.order([A, B], 'm')).toEqual([B, A])
    expect(pool.state(A)).toEqual({ ok: false, models: [] })
    now += 61_000
  }, 10_000)

  it('tells a server that is not there from one that refused the request', () => {
    expect(unreachable(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toBe(true)
    expect(unreachable({ message: 'x', cause: { code: 'ENOTFOUND' } })).toBe(true)
    expect(unreachable(new Error('model "x" not found'))).toBe(false)
  })

  it('reads the more servers setting, and says what is wrong with one', () => {
    expect(parseServers(`${B}/, http://10.0.0.5:11434 ${B}`)).toEqual([B, 'http://10.0.0.5:11434'])
    expect(parseServers('  ')).toBeUndefined()
    expect(() => parseServers('mac-mini')).toThrow(/not an address/)
    expect(() => parseServers('file:///etc')).toThrow(/not an http address/)
  })
})

describe('the router with several servers', () => {
  it('answers from the other server when one is off, and lists the models of both', async () => {
    const { LLMRouter } = await import('../../src/llm/LLMRouter')
    const real = globalThis.fetch
    const asked: string[] = []
    globalThis.fetch = (async (input: any) => {
      const url = String(input)
      asked.push(url)
      if (url.startsWith('http://off:1')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'm:7b' }, { name: 'other' }] }), { status: 200 })
      if (url.endsWith('/api/chat')) {
        const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ message: { content: 'hi' }, done: true }) + '\n')); c.close() } })
        return new Response(body, { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as any
    try {
      const config = { provider: 'ollama' as const, model: 'm:7b', baseURL: 'http://off:1', servers: ['http://on:2'] }
      let text = ''
      const r = await LLMRouter.stream([{ role: 'user', content: 'x' }], config, (t) => { text += t })
      expect(text).toBe('hi')
      expect(r.response).toBe('hi')
      expect(asked.some((u) => u === 'http://on:2/api/chat')).toBe(true)
      expect(asked.some((u) => u === 'http://off:1/api/chat')).toBe(false)
      expect((await LLMRouter.listModels(config)).sort()).toEqual(['m:7b', 'other'])
      expect(await LLMRouter.checkHealth(config)).toBe(true)
    } finally {
      globalThis.fetch = real
    }
  })
})
