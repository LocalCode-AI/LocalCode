// An MCP client: JSON-RPC over a server's stdin/stdout (newline-delimited) or
// over HTTP (Streamable HTTP, and the older HTTP+SSE). It does what LocalCode
// needs from a server: initialize, tools/list (all pages), tools/call, and
// notifications/tools/list_changed.

import type { ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import { isAbsolute, resolve } from 'path'
import { RpcPeer } from '../acp/rpc'
import { findProgram, launch, track, untrack } from '../hub/foreign'
import { killTree } from '../agent/tools/shell'
import { getAppVersion } from '../shared/version'
import { isHttp, type HttpServerConfig, type McpServerConfig, type StdioServerConfig } from './config'

export const PROTOCOL_VERSION = '2025-06-18'
/** Starting a server (npx may download it first). */
export const CONNECT_TIMEOUT_MS = 60_000
const LIST_TIMEOUT_MS = 30_000
const STDERR_KEEP = 2000
/** A stdio server gets this long to exit after its input closes, then its tree is killed. */
const EXIT_GRACE_MS = 1000
const MAX_PAGES = 20

export interface McpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface McpContent {
  type: string
  text?: string
  data?: string
  mimeType?: string
  uri?: string
  name?: string
  resource?: { uri?: string; text?: string; blob?: string; mimeType?: string }
}

export interface McpCallResult {
  content?: McpContent[]
  structuredContent?: unknown
  isError?: boolean
}

export class McpError extends Error {}

/** One message channel to a server. */
interface Transport {
  request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any>
  notify(method: string, params?: unknown): Promise<void>
  /** Called once when the channel is gone for good, with why. */
  onClose(fn: (reason: string) => void): void
  onNotification(fn: (method: string, params: unknown) => void): void
  close(): Promise<void>
  /** The server's last stderr lines (stdio only). */
  stderr(): string
}

const errText = (e: unknown) => String((e as { message?: unknown })?.message ?? e)

function withTimeout<T>(p: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((res, rej) => {
    const timer = setTimeout(() => rej(new McpError(`${what}: no answer within ${Math.round(ms / 1000)} s`)), ms)
    const abort = () => rej(new McpError('Stopped: the task was cancelled.'))
    if (signal?.aborted) abort()
    signal?.addEventListener('abort', abort, { once: true })
    p.then(res, rej).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    })
  })
}

// ── stdio ────────────────────────────────────────────────────────────────────

class StdioTransport implements Transport {
  private peer: RpcPeer
  private err = ''
  private closeFns: Array<(reason: string) => void> = []
  private noteFns: Array<(method: string, params: unknown) => void> = []
  private gone = false
  private stopping = false
  private readonly exited: Promise<void>
  private readonly tracked = { kill: () => killTree(this.child) }

  constructor(private readonly child: ChildProcess) {
    track(this.tracked)
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (d: string) => { this.err = (this.err + d).slice(-STDERR_KEEP) })
    this.peer = new RpcPeer(child.stdout!, child.stdin!)
    // What a server may ask of its client: only ping is answered, the rest is "method not found".
    this.peer.onRequest('ping', () => ({}))
    this.peer.onNotification('notifications/tools/list_changed', (p) => this.noteFns.forEach((f) => f('notifications/tools/list_changed', p)))
    this.exited = new Promise((res) => {
      const done = (reason: string) => {
        untrack(this.tracked)
        this.end(reason)
        res()
      }
      child.once('exit', (code, sig) => done(this.stopping ? 'stopped' : `exited${code !== null ? ` with code ${code}` : sig ? ` (${sig})` : ''}`))
      child.once('error', (e) => done(`could not start: ${errText(e)}`))
    })
  }

  private end(reason: string): void {
    if (this.gone) return
    this.gone = true
    for (const f of this.closeFns) { try { f(reason) } catch { /* ignore */ } }
  }

  request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    if (this.gone) return Promise.reject(new McpError('The server is not running.'))
    const gone = this.exited.then(() => { throw new McpError(`The server stopped: ${this.lastLine() || 'no output'}`) })
    return withTimeout(Promise.race([this.peer.request(method, params).catch((e) => { throw new McpError(errText(e)) }), gone]), timeoutMs, method, signal)
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (!this.gone) this.peer.notify(method, params)
  }

  onClose(fn: (reason: string) => void): void { this.closeFns.push(fn) }
  onNotification(fn: (method: string, params: unknown) => void): void { this.noteFns.push(fn) }
  stderr(): string { return this.err }

  private lastLine(): string {
    return this.err.trim().split(/\r?\n/).slice(-3).join(' ').slice(-400)
  }

  /** Input closed first, as the spec asks; the whole tree goes if it does not leave by itself. */
  async close(): Promise<void> {
    if (this.gone) return
    this.stopping = true
    try { this.child.stdin?.end() } catch { /* ignore */ }
    const timer = setTimeout(() => killTree(this.child), EXIT_GRACE_MS)
    await this.exited
    clearTimeout(timer)
  }
}

function startStdio(c: StdioServerConfig, projectDir: string): Transport {
  const program = findProgram(c.command)
  if (!program) throw new McpError(`Command not found: ${c.command}`)
  const cwd = c.cwd ? (isAbsolute(c.cwd) ? c.cwd : resolve(projectDir, c.cwd)) : projectDir
  // No shell: the arguments reach the program as they are (launch quotes them for .cmd files).
  const child = launch(program, c.args ?? [], cwd, { ...process.env, ...(c.env ?? {}) })
  return new StdioTransport(child)
}

// ── Server-Sent Events ─────────────────────────────────────────────────────────

interface SseEvent { event: string; data: string }

/** The events of a text/event-stream body, as they arrive. */
async function* sseEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let event = ''
  let data: string[] = []
  const stop = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let i: number
      while ((i = buf.search(/\r?\n/)) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(buf[i] === '\r' ? i + 2 : i + 1)
        if (line === '') {
          if (data.length) yield { event: event || 'message', data: data.join('\n') }
          event = ''
          data = []
        } else if (line.startsWith(':')) {
          // comment
        } else {
          const colon = line.indexOf(':')
          const field = colon < 0 ? line : line.slice(0, colon)
          const val = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
          if (field === 'event') event = val
          else if (field === 'data') data.push(val)
        }
      }
    }
    if (data.length) yield { event: event || 'message', data: data.join('\n') }
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

interface Pending { resolve: (v: any) => void; reject: (e: Error) => void }

/** Aborts when either does (AbortSignal.any needs Node 20.3). */
function both(a: AbortSignal, b?: AbortSignal): AbortSignal {
  if (!b) return a
  const ctl = new AbortController()
  const stop = () => ctl.abort()
  if (a.aborted || b.aborted) stop()
  a.addEventListener('abort', stop, { once: true })
  b.addEventListener('abort', stop, { once: true })
  return ctl.signal
}

/** Shared by both HTTP transports: ids, waiting requests, and what the server sends. */
abstract class HttpBase implements Transport {
  protected nextId = 1
  protected pending = new Map<number, Pending>()
  protected closeFns: Array<(reason: string) => void> = []
  protected noteFns: Array<(method: string, params: unknown) => void> = []
  protected gone = false
  protected readonly ctl = new AbortController()

  constructor(protected readonly cfg: HttpServerConfig) {}

  abstract request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any>
  abstract notify(method: string, params?: unknown): Promise<void>
  protected abstract reply(msg: unknown): Promise<void>

  onClose(fn: (reason: string) => void): void { this.closeFns.push(fn) }
  onNotification(fn: (method: string, params: unknown) => void): void { this.noteFns.push(fn) }
  stderr(): string { return '' }

  protected end(reason: string): void {
    if (this.gone) return
    this.gone = true
    this.ctl.abort()
    for (const p of this.pending.values()) p.reject(new McpError(reason))
    this.pending.clear()
    for (const f of this.closeFns) { try { f(reason) } catch { /* ignore */ } }
  }

  /** One message (or a batch) from the server. */
  protected dispatch(msg: any): void {
    if (Array.isArray(msg)) { for (const m of msg) this.dispatch(m); return }
    if (!msg || typeof msg !== 'object') return
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && msg.id !== null) {
        // A request from the server: ping is answered, nothing else is offered.
        void this.reply(msg.method === 'ping'
          ? { jsonrpc: '2.0', id: msg.id, result: {} }
          : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }).catch(() => undefined)
      } else {
        for (const f of this.noteFns) { try { f(msg.method, msg.params) } catch { /* ignore */ } }
      }
      return
    }
    const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined
    if (!p) return
    this.pending.delete(msg.id)
    if (msg.error) p.reject(new McpError(String(msg.error.message ?? 'error')))
    else p.resolve(msg.result)
  }

  protected wait(id: number, timeoutMs: number, method: string, signal?: AbortSignal): Promise<any> {
    const p = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject }))
    return withTimeout(p, timeoutMs, method, signal).finally(() => this.pending.delete(id))
  }

  async close(): Promise<void> { this.end('stopped') }
}

async function httpFailure(res: Response): Promise<McpError> {
  const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200)
  if (res.status === 401 || res.status === 403) {
    return new McpError(`HTTP ${res.status}: the server wants authorization. Add the key in "headers" (sign-in with OAuth is not supported).`)
  }
  return new McpError(`HTTP ${res.status}${body ? `: ${body}` : ''}`)
}

/** Streamable HTTP: every message is a POST; answers come as JSON or as an event stream. */
class StreamableHttp extends HttpBase {
  private sessionId: string | null = null
  private protocol: string | null = null

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.cfg.headers ?? {}),
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...(this.protocol ? { 'mcp-protocol-version': this.protocol } : {}),
      ...extra,
    }
  }

  setProtocol(v: string): void { this.protocol = v }

  private async post(msg: unknown, signal?: AbortSignal): Promise<Response> {
    const res = await fetch(this.cfg.url, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' }),
      body: JSON.stringify(msg),
      signal: both(this.ctl.signal, signal),
    })
    const sid = res.headers.get('mcp-session-id')
    if (sid) this.sessionId = sid
    if (res.status === 404 && this.sessionId) {
      this.end('the server ended the session')
      throw new McpError('The server ended the session.')
    }
    if (!res.ok) throw await httpFailure(res)
    return res
  }

  /** Reads what the server sent back on a POST: one JSON message, or a stream of them. */
  private async take(res: Response): Promise<void> {
    const type = res.headers.get('content-type') ?? ''
    if (res.status === 202 || !res.body) return
    if (type.includes('text/event-stream')) {
      for await (const e of sseEvents(res.body, this.ctl.signal)) {
        if (e.event !== 'message') continue
        try { this.dispatch(JSON.parse(e.data)) } catch { /* not JSON: skipped */ }
      }
      return
    }
    const text = await res.text()
    if (!text.trim()) return
    try { this.dispatch(JSON.parse(text)) } catch { throw new McpError('The server sent something that is not JSON.') }
  }

  async request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    if (this.gone) throw new McpError('Not connected.')
    const id = this.nextId++
    const answer = this.wait(id, timeoutMs, method, signal)
    const sent = (async () => {
      const res = await this.post({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, signal)
      await this.take(res)
      // The stream ended without the answer.
      this.pending.get(id)?.reject(new McpError(`${method}: the server sent no answer`))
    })()
    sent.catch((e) => this.pending.get(id)?.reject(e instanceof Error ? e : new McpError(errText(e))))
    return answer
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (this.gone) return
    const res = await this.post({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
    await res.body?.cancel().catch(() => undefined)
  }

  protected async reply(msg: unknown): Promise<void> {
    const res = await this.post(msg)
    await res.body?.cancel().catch(() => undefined)
  }

  /** The server's own stream for notifications, when it offers one (405 when not). */
  async listen(): Promise<void> {
    try {
      const res = await fetch(this.cfg.url, { method: 'GET', headers: this.headers({ accept: 'text/event-stream' }), signal: this.ctl.signal })
      if (!res.ok || !res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
        await res.body?.cancel().catch(() => undefined)
        return
      }
      for await (const e of sseEvents(res.body, this.ctl.signal)) {
        if (e.event !== 'message') continue
        try { this.dispatch(JSON.parse(e.data)) } catch { /* skipped */ }
      }
    } catch { /* gone or refused: notifications then come only with answers */ }
  }

  async close(): Promise<void> {
    if (this.gone) return
    const sid = this.sessionId
    this.end('stopped')
    if (!sid) return
    // Tell the server the session is over; it may not care.
    await fetch(this.cfg.url, { method: 'DELETE', headers: { ...(this.cfg.headers ?? {}), 'mcp-session-id': sid }, signal: AbortSignal.timeout(2000) })
      .then((r) => r.body?.cancel().catch(() => undefined), () => undefined)
  }
}

/** The older HTTP+SSE transport: one event stream for everything the server says, POSTs to the endpoint it names. */
class LegacySse extends HttpBase {
  private endpoint: string | null = null

  async open(timeoutMs: number): Promise<void> {
    const res = await fetch(this.cfg.url, { method: 'GET', headers: { ...(this.cfg.headers ?? {}), accept: 'text/event-stream' }, signal: this.ctl.signal })
    if (!res.ok) throw await httpFailure(res)
    if (!res.body) throw new McpError('The server sent no event stream.')
    const body = res.body
    let found: (v: void) => void = () => undefined
    const ready = new Promise<void>((r) => { found = r })
    void (async () => {
      try {
        for await (const e of sseEvents(body, this.ctl.signal)) {
          if (e.event === 'endpoint') {
            const url = new URL(e.data.trim(), this.cfg.url)
            if (url.origin !== new URL(this.cfg.url).origin) { this.end('the server named an endpoint on another host'); return }
            this.endpoint = url.href
            found()
          } else if (e.event === 'message') {
            try { this.dispatch(JSON.parse(e.data)) } catch { /* skipped */ }
          }
        }
        this.end('the server closed the event stream')
      } catch (err) {
        this.end(errText(err))
      }
    })()
    await withTimeout(Promise.race([ready, new Promise<void>((_, rej) => this.onClose((r) => rej(new McpError(r))))]), timeoutMs, 'connect')
  }

  private async post(msg: unknown): Promise<void> {
    if (!this.endpoint) throw new McpError('Not connected.')
    const res = await fetch(this.endpoint, {
      method: 'POST', headers: { ...(this.cfg.headers ?? {}), 'content-type': 'application/json' }, body: JSON.stringify(msg), signal: this.ctl.signal,
    })
    if (!res.ok) throw await httpFailure(res)
    await res.body?.cancel().catch(() => undefined)
  }

  async request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    if (this.gone) throw new McpError('Not connected.')
    const id = this.nextId++
    const answer = this.wait(id, timeoutMs, method, signal)
    this.post({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
      .catch((e) => this.pending.get(id)?.reject(e instanceof Error ? e : new McpError(errText(e))))
    return answer
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (!this.gone) await this.post({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
  }

  protected reply(msg: unknown): Promise<void> { return this.post(msg) }
}

// ── The client ───────────────────────────────────────────────────────────────

/**
 * A connected server. Events: 'close' (reason) once the connection is gone,
 * 'tools_changed' when the server says its tools changed.
 */
export class McpClient extends EventEmitter {
  serverName = ''
  instructions = ''

  private constructor(private readonly t: Transport) {
    super()
    t.onClose((reason) => this.emit('close', reason))
    t.onNotification((method) => { if (method === 'notifications/tools/list_changed') this.emit('tools_changed') })
  }

  /** Starts or reaches the server and runs the handshake; `projectDir` is where a stdio server runs. */
  static async connect(config: McpServerConfig, projectDir: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<McpClient> {
    let t: Transport
    if (isHttp(config)) {
      if (!/^https?:\/\//i.test(config.url)) throw new McpError('The url must start with http:// or https://')
      if (config.type === 'sse') {
        const sse = new LegacySse(config)
        t = sse
        try { await sse.open(timeoutMs) } catch (e) { await sse.close(); throw e }
      } else t = new StreamableHttp(config)
    } else {
      t = startStdio(config, projectDir)
    }
    const client = new McpClient(t)
    try {
      const init = await t.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'localcode', title: 'LocalCode', version: getAppVersion() },
      }, timeoutMs)
      if (!init || typeof init !== 'object') throw new McpError('The server answered initialize with nothing.')
      const version = typeof init.protocolVersion === 'string' ? init.protocolVersion : PROTOCOL_VERSION
      if (t instanceof StreamableHttp) t.setProtocol(version)
      client.serverName = String(init.serverInfo?.name ?? '')
      client.instructions = typeof init.instructions === 'string' ? init.instructions : ''
      await t.notify('notifications/initialized')
      if (t instanceof StreamableHttp) void t.listen()
      return client
    } catch (e) {
      const err = t.stderr().trim()
      await t.close()
      const msg = errText(e)
      throw new McpError(err && !msg.includes('stopped:') ? `${msg}. ${err.split(/\r?\n/).slice(-2).join(' ').slice(-300)}` : msg)
    }
  }

  /** Every tool, over all pages. */
  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.t.request('tools/list', cursor ? { cursor } : {}, LIST_TIMEOUT_MS)
      for (const x of Array.isArray(r?.tools) ? r.tools : []) {
        if (x && typeof x.name === 'string' && x.name) {
          tools.push({ name: x.name, description: typeof x.description === 'string' ? x.description : '', inputSchema: x.inputSchema && typeof x.inputSchema === 'object' ? x.inputSchema : undefined })
        }
      }
      cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : undefined
      if (!cursor) break
    }
    return tools
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<McpCallResult> {
    const r = await this.t.request('tools/call', { name, arguments: args }, timeoutMs, signal)
    return r && typeof r === 'object' ? r : {}
  }

  stderr(): string { return this.t.stderr() }

  close(): Promise<void> { return this.t.close() }
}

// ── Results ──────────────────────────────────────────────────────────────────

/** Tool output kept for the model. */
export const MAX_RESULT_CHARS = 20_000

/** Control characters other than line breaks and tabs: a server's text may not drive the terminal. */
const CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

export function cleanText(s: string): string {
  return s.replace(CONTROL, '')
}

/** A tools/call result as text for the model. */
export function resultText(r: McpCallResult): string {
  const parts: string[] = []
  for (const c of Array.isArray(r.content) ? r.content : []) {
    if (!c || typeof c !== 'object') continue
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text)
    else if (c.type === 'image' || c.type === 'audio') parts.push(`[${c.type}${c.mimeType ? ` ${c.mimeType}` : ''}, ${Math.round(((c.data?.length ?? 0) * 3) / 4)} bytes]`)
    else if (c.type === 'resource' && c.resource) parts.push(typeof c.resource.text === 'string' ? c.resource.text : `[resource ${c.resource.uri ?? ''}]`)
    else if (c.type === 'resource_link') parts.push(`[link ${c.name ? `${c.name} ` : ''}${c.uri ?? ''}]`)
  }
  if (!parts.length && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent, null, 2))
  let text = cleanText(parts.join('\n'))
  if (text.length > MAX_RESULT_CHARS) text = `${text.slice(0, MAX_RESULT_CHARS)}\n… (${text.length - MAX_RESULT_CHARS} more characters cut)`
  return text
}
