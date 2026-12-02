export interface RpcError { code: number; message: string; data?: unknown }

export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
}

/** Longest message line taken (an image attachment is a long line). */
const MAX_LINE = 32 * 1024 * 1024

interface Pending { resolve: (v: any) => void; reject: (e: RpcError) => void }

/** Newline-delimited JSON-RPC 2.0 peer; both sides can request and notify. */
export class RpcPeer {
  private nextId = 1
  private buffer = ''
  /** Skipping the rest of a line that went over the size limit. */
  private dropping = false
  private readonly maxLine: number
  private closed = false
  private outputDead = false
  private pending = new Map<number, Pending>()
  private requestHandlers = new Map<string, (params: any) => unknown | Promise<unknown>>()
  private notificationHandlers = new Map<string, (params: any) => void>()
  private closeHandlers: Array<() => void> = []
  /** Bumped by each `newClientOn` request: the line now talks to a new client (a reloaded page). */
  private gen = 0
  private readonly newClientOn: string | undefined

  /**
   * `newClientOn`: the method a client starts with (ACP's initialize). Its arrival means whoever
   * sent the earlier requests is gone, so their answers are dropped instead of reaching the new
   * client under ids it may reuse.
   */
  constructor(input: NodeJS.ReadableStream, private output: NodeJS.WritableStream, opts: { maxLine?: number; newClientOn?: string } = {}) {
    this.maxLine = opts.maxLine ?? MAX_LINE
    this.newClientOn = opts.newClientOn
    input.setEncoding('utf8')
    input.on('data', (chunk: string) => this.onData(chunk))
    // Flush a final line that lacks a trailing newline before closing.
    input.on('end', () => this.handleEnd())
    input.on('close', () => this.handleEnd())
    input.on('error', () => this.handleDead())
    output.on('error', () => this.handleDead())
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed) return Promise.reject({ code: RPC.INTERNAL, message: 'connection closed' } as RpcError)
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
    })
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
  }

  onRequest(method: string, handler: (params: any) => unknown | Promise<unknown>): void {
    this.requestHandlers.set(method, handler)
  }

  onNotification(method: string, handler: (params: any) => void): void {
    this.notificationHandlers.set(method, handler)
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler)
  }

  /** How many times a new client started on this line (see `newClientOn`). */
  get generation(): number {
    return this.gen
  }

  private send(msg: unknown): void {
    if (this.outputDead) return
    try { this.output.write(JSON.stringify(msg) + '\n') } catch { /* output gone; close handling follows */ }
  }

  private onData(chunk: string): void {
    if (this.dropping) {
      // The rest of a line that was too long, up to its end.
      const end = chunk.indexOf('\n')
      if (end < 0) return
      this.dropping = false
      chunk = chunk.slice(end + 1)
    }
    // Only the new chunk can hold the next line break: a long line arriving in
    // many chunks is not searched again from its start each time.
    let from = this.buffer.length
    this.buffer += chunk
    let start = 0
    let i: number
    while ((i = this.buffer.indexOf('\n', from)) >= 0) {
      if (i - start > this.maxLine) this.tooLarge()
      else {
        const line = this.buffer.slice(start, i).trim()
        if (line) this.handleLine(line)
      }
      start = from = i + 1
    }
    if (start) this.buffer = this.buffer.slice(start)
    if (this.buffer.length > this.maxLine) {
      // Drop it now rather than hold on to it until it ends.
      this.buffer = ''
      this.dropping = true
      this.tooLarge()
    }
  }

  /** A line too long to be a message we take. */
  private tooLarge(): void {
    this.send({ jsonrpc: '2.0', id: null, error: { code: RPC.PARSE_ERROR, message: 'Message too large' } })
  }

  private handleLine(line: string): void {
    let msg: any
    try { msg = JSON.parse(line) } catch {
      this.send({ jsonrpc: '2.0', id: null, error: { code: RPC.PARSE_ERROR, message: 'Parse error' } })
      return
    }
    if (Array.isArray(msg) || msg === null || typeof msg !== 'object') {
      this.send({ jsonrpc: '2.0', id: null, error: { code: RPC.INVALID_REQUEST, message: 'Invalid Request' } })
      return
    }
    if (typeof msg.method === 'string') {
      if (msg.id === undefined || msg.id === null) this.handleNotification(msg.method, msg.params)
      else void this.handleRequest(msg.id, msg.method, msg.params)
      return
    }
    if ('result' in msg || 'error' in msg) {
      // Never answer a response, whatever its id, or two peers would ping-pong errors.
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error) p.reject(msg.error as RpcError)
      else p.resolve(msg.result)
      return
    }
    this.send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: RPC.INVALID_REQUEST, message: 'Invalid Request' } })
  }

  private handleNotification(method: string, params: unknown): void {
    // Notifications have no reply channel, so handler failures are only logged.
    const log = (e: unknown) => { try { process.stderr.write(`rpc notification handler failed (${method}): ${e instanceof Error ? e.message : String(e)}\n`) } catch { /* ignore */ } }
    try {
      Promise.resolve(this.notificationHandlers.get(method)?.(params)).catch(log)
    } catch (e) { log(e) }
  }

  private async handleRequest(id: unknown, method: string, params: unknown): Promise<void> {
    if (method === this.newClientOn) this.gen++
    const gen = this.gen
    const handler = this.requestHandlers.get(method)
    if (!handler) {
      this.send({ jsonrpc: '2.0', id, error: { code: RPC.METHOD_NOT_FOUND, message: `Method not found: ${method}` } })
      return
    }
    try {
      const result = await handler(params)
      // Asked by a client that has since gone (the page reloaded): its id may be in use again.
      if (gen !== this.gen) return
      this.send({ jsonrpc: '2.0', id, result: result === undefined ? null : result })
    } catch (e: any) {
      if (gen !== this.gen) return
      const error: RpcError = typeof e?.code === 'number' && typeof e?.message === 'string'
        ? { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) }
        : { code: RPC.INTERNAL, message: e instanceof Error ? e.message : String(e?.message ?? e) }
      this.send({ jsonrpc: '2.0', id, error })
    }
  }

  private handleEnd(): void {
    if (this.closed) return
    const rest = this.buffer.trim()
    this.buffer = ''
    if (rest) this.handleLine(rest)
    this.handleClose()
  }

  private handleDead(): void {
    this.outputDead = true
    this.handleClose()
  }

  // Input is gone: fail our outgoing requests. Replies for handlers still running
  // keep flowing until the output itself dies.
  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const p of pending) p.reject({ code: RPC.INTERNAL, message: 'connection closed' })
    for (const h of this.closeHandlers) { try { h() } catch { /* ignore */ } }
  }
}
