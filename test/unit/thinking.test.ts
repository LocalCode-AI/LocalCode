import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-think-'))
const { LLMRouter } = await import('../../src/llm/LLMRouter')
const {
  thinkingChoices, resolveThinking, nextThinking, chatThinking, shownThinking, isThinkingSetting,
} = await import('../../src/llm/thinking')
const { thinkCommand, cycleThinking, thinkingStatus } = await import('../../src/hooks/thinkCommand')
const { builtinStatus, statusPayload } = await import('../../src/shared/statusLine')
const { SETTINGS } = await import('../../src/shared/settings')
import type { LLMConfig } from '../../src/shared/types'
import type { ThinkingSupport } from '../../src/llm/thinking'

// One stand-in for all three kinds of server: Ollama (/api/show, /api/chat), LM Studio
// (/api/v1/models, /v1/chat/completions) and llama.cpp (/props, /v1/chat/completions).
// `routes` decides per test what each path answers; `seen` keeps what went out.
type Handler = (body: string, res: ServerResponse, req: IncomingMessage) => void
let server: Server
let root = ''
let routes: Record<string, Handler> = {}
const seen: Array<{ path: string; body: string; auth?: string }> = []

const json = (data: unknown): Handler => (_b, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
const sse = (chunks: unknown[]): Handler => (_b, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.end('data: [DONE]\n\n')
}
const ndjson = (lines: unknown[]): Handler => (_b, res) => {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
  res.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}
const sentTo = (path: string) => seen.filter((s) => s.path === path).map((s) => JSON.parse(s.body || '{}'))
const asked = (path: string) => seen.filter((s) => s.path === path).length

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0]
      seen.push({ path, body, auth: req.headers.authorization })
      const h = routes[path]
      if (h) h(body, res, req)
      else { res.writeHead(404); res.end('not here') }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))
beforeEach(() => { seen.length = 0; routes = {} })

// The router keeps what it found per model: every test uses a model name of its own.
let n = 0
const fresh = (name: string) => `${name}-${++n}`

const say = async (cfg: LLMConfig) => {
  let tokens = ''
  const r = await LLMRouter.stream([{ role: 'user', content: 'hi' }], cfg, (t) => (tokens += t))
  return { tokens, r }
}

// ── The choices themselves ─────────────────────────────────────────────────────

const support = (options: ThinkingSupport['options']): ThinkingSupport => ({ options, params: (v) => ({ v }) })

describe('thinking choices', () => {
  it('offers auto plus what the model takes, nothing when there is nothing to switch', () => {
    expect(thinkingChoices(support(['on', 'off']))).toEqual(['auto', 'on', 'off'])
    expect(thinkingChoices(support(['high', 'low', 'medium']))).toEqual(['auto', 'low', 'medium', 'high'])
    // A model that always thinks (DeepSeek R1 in LM Studio: ["on"]) has no switch.
    expect(thinkingChoices(support(['on']))).toEqual([])
    expect(thinkingChoices(null)).toEqual([])
  })

  it('asks only for what the model understands', () => {
    const onOff = support(['on', 'off'])
    expect(resolveThinking('auto', onOff)).toBeNull()
    expect(resolveThinking(undefined, onOff)).toBeNull()
    expect(resolveThinking('off', onOff)).toBe('off')
    // A level on an on/off model means on.
    expect(resolveThinking('high', onOff)).toBe('on')
    // gpt-oss can not stop thinking: off asks for nothing rather than something false.
    expect(resolveThinking('off', support(['low', 'medium', 'high']))).toBeNull()
    expect(resolveThinking('on', support(['low', 'medium', 'high']))).toBeNull()
    expect(resolveThinking('off', null)).toBeNull()
  })

  it('cycles, shows what a setting amounts to, and falls back to the default', () => {
    expect(nextThinking('auto', ['auto', 'on', 'off'])).toBe('on')
    expect(nextThinking('off', ['auto', 'on', 'off'])).toBe('auto')
    expect(nextThinking('auto', ['auto', 'on', 'off'], -1)).toBe('off')
    expect(shownThinking('high', support(['on', 'off']))).toBe('on')
    expect(shownThinking('off', support(['low', 'high']))).toBe('auto')
    expect(chatThinking(undefined, 'off')).toBe('off')
    expect(chatThinking('on', 'off')).toBe('on')
    expect(chatThinking(undefined, 'nonsense')).toBe('auto')
    expect(isThinkingSetting('medium')).toBe(true)
    expect(isThinkingSetting('max')).toBe(false)
  })

  it('/think and ctrl+t say what they did, and refuse what the model does not take', () => {
    const onOff = support(['on', 'off'])
    expect(thinkCommand(' off', 'auto', onOff)).toEqual({ kind: 'done', text: 'Thinking off for this chat.', set: 'off' })
    expect(thinkCommand('auto', 'off', onOff)).toMatchObject({ kind: 'done', set: 'auto' })
    expect(thinkCommand('high', 'auto', onOff)).toEqual({ kind: 'error', text: 'This model takes: auto, on, off.' })
    expect(thinkCommand('maybe', 'auto', onOff).kind).toBe('error')
    expect(thinkCommand('', 'off', onOff).text).toContain('Thinking: off.')
    expect(thinkCommand('on', 'auto', null)).toMatchObject({ kind: 'error' })
    expect(thinkCommand('', 'auto', null).text).toContain('can not be told')
    expect(cycleThinking('auto', onOff)).toBe('on')
    expect(cycleThinking('auto', null)).toBeNull()
    for (const t of [thinkCommand('', 'auto', onOff).text, thinkCommand('', 'auto', null).text]) expect(t).not.toMatch(/[—–]/)
  })

  it('the status line shows the setting only for a model that can be told', () => {
    const base = { model: 'qwen3', provider: 'Ollama', mode: 'build', cwd: '/w', projectDir: '/w', branch: '', contextTokens: 0, contextLimit: null, tokensPerSec: null, version: '1', status: 'idle' }
    expect(builtinStatus({ ...base, thinking: thinkingStatus('off', support(['on', 'off'])) }).map((s) => s.text).join('')).toBe('qwen3   thinking off')
    expect(builtinStatus({ ...base, thinking: thinkingStatus('off', null) }).map((s) => s.text).join('')).toBe('qwen3')
    expect((statusPayload({ ...base, thinking: 'on' }) as any).thinking).toBe('on')
  })

  it('the default lives in /settings', () => {
    const def = SETTINGS.find((d) => d.id === 'thinking')!
    expect(def.choices).toEqual(['auto', 'on', 'off', 'low', 'medium', 'high'])
    expect(def.show({ llm: { provider: 'ollama', model: 'm' } } as any)).toBe('auto')
    expect(def.show({ llm: { provider: 'ollama', model: 'm', thinking: 'off' } } as any)).toBe('off')
    expect(def.hint).not.toMatch(/[—–]/)
  })
})

// ── Ollama ─────────────────────────────────────────────────────────────────────

describe('Ollama', () => {
  const cfg = (model: string, thinking?: LLMConfig['thinking']): LLMConfig => ({ provider: 'ollama', model, baseURL: root, ...(thinking ? { thinking } : {}) })

  it('reads thinking.values from /api/show and sends think: false', async () => {
    routes['/api/show'] = json({ capabilities: ['completion', 'thinking'], thinking: { values: [true, false], default: true } })
    routes['/api/chat'] = ndjson([{ message: { content: 'ok' } }, { done: true }])
    const model = fresh('qwen3')
    const s = await LLMRouter.thinkingSupport(cfg(model))
    expect(s?.options).toEqual(['on', 'off'])
    await say(cfg(model, 'off'))
    expect(sentTo('/api/chat')[0].think).toBe(false)
    await say(cfg(model, 'on'))
    expect(sentTo('/api/chat')[1].think).toBe(true)
    // A level on an on/off model is "on".
    await say(cfg(model, 'high'))
    expect(sentTo('/api/chat')[2].think).toBe(true)
  })

  it('sends levels to a model that lists them (gpt-oss), and never off', async () => {
    routes['/api/show'] = json({ capabilities: ['thinking'], thinking: { values: ['low', 'medium', 'high'], default: 'medium' } })
    routes['/api/chat'] = ndjson([{ done: true }])
    const model = fresh('gpt-oss:20b')
    expect((await LLMRouter.thinkingSupport(cfg(model)))?.options).toEqual(['low', 'medium', 'high'])
    await say(cfg(model, 'low'))
    await say(cfg(model, 'off'))
    const [low, off] = sentTo('/api/chat')
    expect(low.think).toBe('low')
    expect('think' in off).toBe(false)
  })

  it('an older Ollama that only names the capability: on and off, levels for gpt-oss', async () => {
    routes['/api/show'] = json({ capabilities: ['completion', 'thinking'] })
    expect((await LLMRouter.thinkingSupport(cfg(fresh('deepseek-r1'))))?.options).toEqual(['on', 'off'])
    expect((await LLMRouter.thinkingSupport(cfg(fresh('gpt-oss'))))?.options).toEqual(['low', 'medium', 'high'])
  })

  it('a model that does not think gets no switch and no field', async () => {
    routes['/api/show'] = json({ capabilities: ['completion', 'tools'] })
    routes['/api/chat'] = ndjson([{ done: true }])
    const model = fresh('llama3')
    expect(await LLMRouter.thinkingSupport(cfg(model))).toBeNull()
    await say(cfg(model, 'off'))
    expect('think' in sentTo('/api/chat')[0]).toBe(false)
    routes['/api/show'] = json({ thinking: { values: [false] } })
    expect(await LLMRouter.thinkingSupport(cfg(fresh('other')))).toBeNull()
  })

  it('auto asks the server nothing and sends nothing', async () => {
    routes['/api/chat'] = ndjson([{ done: true }])
    await say(cfg(fresh('qwen3'), 'auto'))
    await say(cfg(fresh('qwen3')))
    expect(asked('/api/show')).toBe(0)
    for (const body of sentTo('/api/chat')) expect('think' in body).toBe(false)
  })

  it('shows message.thinking inside <think>, before the answer and before a tool call', async () => {
    routes['/api/chat'] = ndjson([
      { message: { thinking: 'Let me ' } },
      { message: { thinking: 'see.' } },
      { message: { content: 'Hi' } },
      { done: true, eval_count: 3 },
    ])
    const { tokens, r } = await say(cfg(fresh('qwen3')))
    expect(tokens).toBe('<think>Let me see.</think>\nHi')
    expect(r.response).toBe(tokens)
    routes['/api/chat'] = ndjson([
      { message: { thinking: 'read it' } },
      { message: { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a' } } }] } },
      { done: true },
    ])
    const call = await say(cfg(fresh('qwen3')))
    expect(call.tokens).toBe('<think>read it</think>\n')
    expect(call.r.toolCalls?.[0].name).toBe('read_file')
  })

  it('a server that did not answer is asked again next time', async () => {
    const down: LLMConfig = { provider: 'ollama', model: fresh('qwen3'), baseURL: 'http://127.0.0.1:9' }
    expect(await LLMRouter.thinkingSupport(down)).toBeNull()
    expect(LLMRouter.knownThinkingSupport(down)).toBeUndefined()
  })
})

// ── LM Studio ──────────────────────────────────────────────────────────────────

describe('LM Studio', () => {
  const cfg = (model: string, thinking?: LLMConfig['thinking']): LLMConfig => ({ provider: 'lmstudio', model, baseURL: `${root}/v1`, ...(thinking ? { thinking } : {}) })
  const models = (key: string, reasoning?: unknown) => json({
    models: [
      { type: 'llm', key: 'other/model', loaded_instances: [] },
      { type: 'llm', key, loaded_instances: [{ id: `${key}:2` }], capabilities: { vision: false, trained_for_tool_use: true, ...(reasoning ? { reasoning } : {}) } },
    ],
  })

  it('reads allowed_options and sends reasoning_effort ("none" for off)', async () => {
    const model = fresh('qwen/qwen3-8b')
    routes['/api/v1/models'] = models(model, { allowed_options: ['off', 'on'], default: 'on' })
    routes['/v1/chat/completions'] = sse([{ choices: [{ delta: { content: 'ok' } }] }])
    expect((await LLMRouter.thinkingSupport(cfg(model)))?.options).toEqual(['on', 'off'])
    await say(cfg(model, 'off'))
    await say(cfg(model, 'on'))
    await say(cfg(model, 'auto'))
    const [off, on, auto] = sentTo('/v1/chat/completions')
    expect(off.reasoning_effort).toBe('none')
    expect(on.reasoning_effort).toBe('high')
    expect('reasoning_effort' in auto).toBe(false)
  })

  it('finds a loaded instance by its id, and passes levels as they are', async () => {
    const model = fresh('openai/gpt-oss-20b')
    routes['/api/v1/models'] = models(model, { allowed_options: ['low', 'medium', 'high'], default: 'medium' })
    routes['/v1/chat/completions'] = sse([])
    expect((await LLMRouter.thinkingSupport(cfg(`${model}:2`)))?.options).toEqual(['low', 'medium', 'high'])
    await say(cfg(`${model}:2`, 'low'))
    expect(sentTo('/v1/chat/completions')[0].reasoning_effort).toBe('low')
  })

  it('no reasoning options, or an LM Studio without the API: no switch, no field', async () => {
    const plain = fresh('llama')
    routes['/api/v1/models'] = models(plain)
    routes['/v1/chat/completions'] = sse([])
    expect(await LLMRouter.thinkingSupport(cfg(plain))).toBeNull()
    await say(cfg(plain, 'off'))
    expect('reasoning_effort' in sentTo('/v1/chat/completions')[0]).toBe(false)
    delete routes['/api/v1/models']
    expect(await LLMRouter.thinkingSupport(cfg(fresh('qwen3')))).toBeNull()
  })
})

// ── OpenAI compatible: llama.cpp shows its template, others do not ─────────────

describe('OpenAI compatible', () => {
  const cfg = (model: string, thinking?: LLMConfig['thinking'], apiKey?: string): LLMConfig => ({ provider: 'openai-compatible', model, baseURL: `${root}/v1`, ...(thinking ? { thinking } : {}), ...(apiKey ? { apiKey } : {}) })
  const QWEN = "{%- if enable_thinking is defined and enable_thinking is false %}<think>\n\n</think>{%- endif %}"
  const GPT_OSS = "{%- if reasoning_effort is defined %}Reasoning: {{ reasoning_effort }}{%- endif %}"

  it('a template that reads enable_thinking: chat_template_kwargs', async () => {
    routes['/props'] = json({ chat_template: QWEN, chat_template_caps: { supports_tools: true } })
    routes['/v1/chat/completions'] = sse([])
    const model = fresh('qwen3')
    expect((await LLMRouter.thinkingSupport(cfg(model)))?.options).toEqual(['on', 'off'])
    await say(cfg(model, 'off'))
    await say(cfg(model, 'on'))
    const [off, on] = sentTo('/v1/chat/completions')
    expect(off.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect('reasoning_effort' in off).toBe(false)
    expect(on.chat_template_kwargs).toEqual({ enable_thinking: true })
  })

  it('a newer llama.cpp that lists the levels: reasoning_effort, "none" for off', async () => {
    routes['/props'] = json({ chat_template: GPT_OSS + '<think>', chat_template_caps: { supports_reasoning_effort: true, reasoning_effort_levels: ['low', 'medium', 'high', 'xhigh'] } })
    routes['/v1/chat/completions'] = sse([])
    const model = fresh('gpt-oss')
    expect((await LLMRouter.thinkingSupport(cfg(model)))?.options).toEqual(['off', 'low', 'medium', 'high'])
    await say(cfg(model, 'high'))
    await say(cfg(model, 'off'))
    const [high, off] = sentTo('/v1/chat/completions')
    expect(high.reasoning_effort).toBe('high')
    expect(off.reasoning_effort).toBe('none')
    expect('chat_template_kwargs' in off).toBe(false)
  })

  it('an older llama.cpp with a gpt-oss template: levels through chat_template_kwargs', async () => {
    routes['/props'] = json({ chat_template: GPT_OSS })
    routes['/v1/chat/completions'] = sse([])
    const model = fresh('gpt-oss')
    expect((await LLMRouter.thinkingSupport(cfg(model)))?.options).toEqual(['low', 'medium', 'high'])
    await say(cfg(model, 'medium'))
    expect(sentTo('/v1/chat/completions')[0].chat_template_kwargs).toEqual({ reasoning_effort: 'medium' })
  })

  it('vLLM, Jan, LocalAI (no /props) and a template that does not think: no switch, nothing sent', async () => {
    routes['/v1/chat/completions'] = sse([])
    const model = fresh('qwen3')
    expect(await LLMRouter.thinkingSupport(cfg(model))).toBeNull()
    await say(cfg(model, 'off'))
    const body = sentTo('/v1/chat/completions')[0]
    expect('chat_template_kwargs' in body || 'reasoning_effort' in body).toBe(false)
    routes['/props'] = json({ chat_template: '{{ messages }}', chat_template_caps: { reasoning_effort_levels: [] } })
    expect(await LLMRouter.thinkingSupport(cfg(fresh('llama')))).toBeNull()
  })

  it('asks /props with the API key, for the model in use', async () => {
    routes['/props'] = json({ chat_template: QWEN })
    const model = fresh('qwen3')
    await LLMRouter.thinkingSupport(cfg(model, undefined, 'sk-test'))
    const hit = seen.find((s) => s.path === '/props')
    expect(hit?.auth).toBe('Bearer sk-test')
  })
})

// ── The agent: a chat's setting reaches the request ────────────────────────────

describe('AgentRuntime', () => {
  it("sends the chat's own setting, else the default from the config", async () => {
    const { AgentRuntime } = await import('../../src/agent/AgentRuntime')
    const { ConfigManager } = await import('../../src/config/ConfigManager')
    const model = fresh('qwen3')
    routes['/api/show'] = json({ capabilities: ['completion', 'thinking'] })
    routes['/api/chat'] = ndjson([{ message: { content: 'DONE: fine' } }, { done: true }])
    ConfigManager.getInstance().setLLM({ provider: 'ollama', baseURL: root, model, toolMode: 'text', thinking: 'on' })
    const dir = mkdtempSync(join(tmpdir(), 'lc-think-run-'))
    const run = async (thinking?: 'off') => {
      const agent = new AgentRuntime()
      const done = new Promise((r) => agent.on('done', r))
      await agent.run('list the files here', dir, [], 'build', [], undefined, thinking ? { thinking } : {})
      await done
    }
    await run('off')
    await run()
    const [own, fallback] = sentTo('/api/chat')
    expect(own.think).toBe(false)
    expect(fallback.think).toBe(true)
  })
})
