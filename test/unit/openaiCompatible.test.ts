import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { OpenAICompatibleProvider, apiKeyOf } from '../../src/llm/providers/OpenAICompatibleProvider'
import { LLMRouter, providerLabel, unreachableHelp, DEFAULT_URLS } from '../../src/llm/LLMRouter'
import { SETTINGS, nextChoice } from '../../src/shared/settings'
import type { AppConfig, LLMConfig } from '../../src/shared/types'

// A stand-in for llama.cpp's server, vLLM, Jan or LocalAI: /v1/models and a streaming
// /v1/chat/completions. `route` decides per test what a request gets.
type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void
let server: Server
let base = ''
let route: Handler
const seen: Array<{ url: string; auth?: string; body: string }> = []

const sse = (res: ServerResponse, chunks: unknown[]) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.end('data: [DONE]\n\n')
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      seen.push({ url: req.url ?? '', auth: req.headers.authorization, body })
      route(req, body, res)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const savedKey = process.env.LOCALCODE_API_KEY
beforeEach(() => {
  seen.length = 0
  delete process.env.LOCALCODE_API_KEY
  route = (_req, _body, res) => { res.writeHead(404); res.end() }
})
afterEach(() => {
  if (savedKey === undefined) delete process.env.LOCALCODE_API_KEY
  else process.env.LOCALCODE_API_KEY = savedKey
})

const cfg = (over: Partial<LLMConfig> = {}): LLMConfig => ({ provider: 'openai-compatible', model: 'qwen', baseURL: base, ...over })
const provider = new OpenAICompatibleProvider()

describe('OpenAI compatible server: chat', () => {
  it('streams the answer and reads native tool calls, as with LM Studio', async () => {
    route = (req, _body, res) => {
      if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end() }
      sse(res, [
        { choices: [{ delta: { content: 'Hel' } }] },
        { choices: [{ delta: { content: 'lo' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { total_tokens: 42, completion_tokens: 7 } },
      ])
    }
    let tokens = ''
    const r = await provider.stream([{ role: 'user', content: 'hi' }], cfg(), (t) => (tokens += t), undefined, [
      { name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } },
    ])
    expect(tokens).toBe('Hello')
    expect(r.response).toBe('Hello')
    expect(r.toolCalls).toEqual([{ id: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' }])
    expect(r.totalTokens).toBe(42)
    const sent = JSON.parse(seen[0].body)
    expect(sent.model).toBe('qwen')
    expect(sent.tools[0].function.name).toBe('read_file')
  })

  it('sends no Authorization header without a key', async () => {
    route = (_req, _body, res) => sse(res, [{ choices: [{ delta: { content: 'ok' } }] }])
    await provider.stream([{ role: 'user', content: 'hi' }], cfg(), () => {})
    expect(seen[0].auth).toBeUndefined()
  })

  it('sends the key from the config as a bearer token', async () => {
    route = (_req, _body, res) => sse(res, [{ choices: [{ delta: { content: 'ok' } }] }])
    await provider.stream([{ role: 'user', content: 'hi' }], cfg({ apiKey: 'from-config' }), () => {})
    expect(seen[0].auth).toBe('Bearer from-config')
  })

  it('takes LOCALCODE_API_KEY over the config', async () => {
    process.env.LOCALCODE_API_KEY = 'from-env'
    route = (_req, _body, res) => sse(res, [{ choices: [{ delta: { content: 'ok' } }] }])
    await provider.stream([{ role: 'user', content: 'hi' }], cfg({ apiKey: 'from-config' }), () => {})
    expect(seen[0].auth).toBe('Bearer from-env')
    expect(apiKeyOf({ apiKey: 'x' })).toBe('from-env')
  })

  it('a refused key says what to set, and never shows the key', async () => {
    route = (_req, _body, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Incorrect API key provided: sk-secret-123' }))
    }
    const err = await provider.stream([{ role: 'user', content: 'hi' }], cfg({ apiKey: 'sk-secret-123' }), () => {}).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(String(err)).toMatch(/API key/)
    expect(String(err)).toMatch(/LOCALCODE_API_KEY/)
    expect(String(err)).not.toContain('sk-secret-123')
  })

  it('other server errors keep their text, with the key taken out', async () => {
    route = (_req, _body, res) => { res.writeHead(500); res.end('boom with key k-777 inside') }
    const err = await provider.stream([{ role: 'user', content: 'hi' }], cfg({ apiKey: 'k-777' }), () => {}).catch((e) => e)
    expect(String(err)).toContain('OpenAI compatible server error 500')
    expect(String(err)).not.toContain('k-777')
  })

  it('a server that rejects tools lets the caller fall back to text mode', async () => {
    route = (_req, _body, res) => { res.writeHead(400); res.end('tools param requires --jinja flag') }
    const err = await provider
      .stream([{ role: 'user', content: 'hi' }], cfg(), () => {}, undefined, [{ name: 'x', description: 'x', parameters: {} }])
      .catch((e) => e)
    expect(err.name).toBe('ToolsNotSupportedError')
  })
})

describe('OpenAI compatible server: models and health', () => {
  it('lists the models from /v1/models, with the key', async () => {
    route = (req, _body, res) => {
      if (req.url !== '/v1/models') { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'llama-3.1-8b' }, { id: 'qwen2.5-coder' }] }))
    }
    expect(await provider.listModels(base, 'k')).toEqual(['llama-3.1-8b', 'qwen2.5-coder'])
    expect(seen[0].auth).toBe('Bearer k')
    expect(await provider.checkHealth(base, 'k')).toBe(true)
  })

  it('a server that is not there is not healthy and has no models', async () => {
    const gone = 'http://127.0.0.1:1/v1'
    expect(await provider.checkHealth(gone)).toBe(false)
    expect(await provider.listModels(gone)).toEqual([])
  })

  it('a refused key is not healthy', async () => {
    route = (_req, _body, res) => { res.writeHead(401); res.end() }
    expect(await provider.checkHealth(base)).toBe(false)
  })

  it('reads the context window from vLLM\'s max_model_len', async () => {
    route = (req, _body, res) => {
      if (req.url !== '/v1/models') { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'other', max_model_len: 1 }, { id: 'qwen', max_model_len: 32768 }] }))
    }
    expect(await provider.contextLength('qwen', base)).toBe(32768)
  })

  it('reads the context window from llama.cpp\'s /props', async () => {
    route = (req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'qwen', meta: { n_ctx_train: 131072 } }] }))
      if (req.url === '/props') return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 8192 } }))
      res.end('{}')
    }
    expect(await provider.contextLength('qwen', base)).toBe(8192)
  })

  it('no window anywhere is null, not a guess', async () => {
    route = (_req, _body, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"data":[{"id":"qwen"}]}') }
    expect(await provider.contextLength('qwen', base)).toBeNull()
  })

  it('leaves the tool check to the test call', async () => {
    expect(await provider.supportsTools()).toBe(true)
  })
})

describe('LLMRouter with an OpenAI compatible server', () => {
  it('streams through the new provider', async () => {
    route = (_req, _body, res) => sse(res, [{ choices: [{ delta: { content: 'routed' } }] }])
    const r = await LLMRouter.stream([{ role: 'user', content: 'hi' }], cfg(), () => {})
    expect(r.response).toBe('routed')
  })

  it('lists models and checks health for every provider in one place', async () => {
    route = (_req, _body, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"data":[{"id":"m1"}]}') }
    expect(await LLMRouter.listModels(cfg({ apiKey: 'k' }))).toEqual(['m1'])
    expect(seen[0].auth).toBe('Bearer k')
    expect(await LLMRouter.checkHealth(cfg())).toBe(true)
  })

  it('names the providers for people', () => {
    expect(providerLabel('openai-compatible')).toBe('OpenAI compatible')
    expect(providerLabel('lmstudio')).toBe('LM Studio')
    expect(providerLabel('ollama')).toBe('Ollama')
    expect(providerLabel('something')).toBe('something')
    expect(DEFAULT_URLS['openai-compatible']).toBe('http://localhost:8080/v1')
  })

  it('says how to reach an unreachable server, without the key', () => {
    const text = unreachableHelp({ provider: 'openai-compatible', model: 'qwen', baseURL: 'http://localhost:8080/v1', apiKey: 'sk-x' })
    expect(text).toMatch(/not reachable/)
    expect(text).toContain('http://localhost:8080/v1')
    expect(text).toMatch(/llama\.cpp/)
    expect(text).not.toContain('sk-x')
    expect(text).not.toMatch(/[\u2013\u2014]/)
  })
})

describe('the server setting', () => {
  const def = SETTINGS.find((s) => s.id === 'provider')!
  const conf = (llm: Partial<LLMConfig>) => ({ llm: { provider: 'lmstudio', model: 'm', ...llm } }) as AppConfig

  it('offers the OpenAI compatible server as a third choice', () => {
    expect(def.choices).toEqual(['lmstudio', 'ollama', 'openai-compatible'])
    expect(def.show(conf({ provider: 'openai-compatible' }))).toBe('OpenAI compatible')
    expect(def.hint).toMatch(/llama\.cpp/)
    expect(def.hint).not.toMatch(/[\u2013\u2014]/)
    expect(nextChoice(def, 'ollama')).toBe('openai-compatible')
  })

  it('switching to it moves a default address to port 8080, a hand-set one stays', () => {
    let stored: Partial<LLMConfig> = {}
    const cm = (llm: Partial<LLMConfig>) => ({ get: () => conf(llm), setLLM: (u: Partial<LLMConfig>) => (stored = u) }) as never
    def.set!(cm({ provider: 'lmstudio', baseURL: 'http://localhost:1234/v1' }), 'openai-compatible')
    expect(stored).toEqual({ provider: 'openai-compatible', baseURL: 'http://localhost:8080/v1' })
    def.set!(cm({ provider: 'lmstudio', baseURL: 'http://gpu-box:9000/v1' }), 'openai-compatible')
    expect(stored).toEqual({ provider: 'openai-compatible' })
  })

  it('never shows an API key among the settings', () => {
    const c = conf({ provider: 'openai-compatible', apiKey: 'sk-hidden' })
    for (const s of SETTINGS) {
      expect(s.show(c)).not.toContain('sk-hidden')
      expect(String(s.raw?.(c) ?? '')).not.toContain('sk-hidden')
    }
  })
})
