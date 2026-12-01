// The host side of the agent hub: one LocalCode process listens on the hub
// address and keeps the registry of every agent on this computer. Each
// connection owns the agents it registered; prompts are handed to the owner as
// `agent.deliver` requests, and the owner reports each one's end with
// `agent.complete`.

import { randomBytes, randomInt } from 'crypto'
import { linkSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'fs'
import * as net from 'net'
import * as path from 'path'
import { PassThrough } from 'stream'
import { RPC, RpcPeer } from '../acp/rpc'
import { AGENT_KINDS, AGENT_STATES, HUB_ERROR, HUMAN_SENDER, HubError, MAX_HOPS, SENDER_MAX, cleanSender, type AgentInfo, type AgentState, type HubEvent } from './types'

interface Conn {
  peer: RpcPeer
  agents: Set<string>
  subscribed: boolean
  end: () => void
}

interface Waiter<T> { resolve: (r: T) => void; reject: (e: HubError) => void; timer: NodeJS.Timeout }

/** A delivered prompt whose turn has not ended yet. */
interface Pending {
  id: string
  entry: Entry
  /** Who sent it, for the one-pending-per-sender limit: a registered agent's id, else the name. */
  sender: string
  hops: number
  /** The prompter waiting for this delivery's answer, if it asked to wait. */
  waiter?: Waiter<string>
}

interface Entry {
  info: AgentInfo
  owner: Conn
  answer: string | null
  /** `agent.wait` callers, answered at the agent's next `done`. */
  doneWaiters: Set<Waiter<ReadResult>>
  /** Deliveries not completed yet, by delivery id; at most one per sender. */
  pending: Map<string, Pending>
}

interface ReadResult { answer: string | null; state: AgentState }

const ID_RE = /^a_[0-9a-z]{6}$/
/** How often a POSIX host checks that the socket path is still its own. */
const WATCH_MS = 1000

const badParams = (message: string) => new HubError(RPC.INVALID_PARAMS, message)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isTimeout = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

export { HUMAN_SENDER, cleanSender }

/** Longest folder an agent shows. */
const CWD_MAX = 200
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g
/** At most `max` characters, never half of one. */
const cap = (s: string, max: number) => Array.from(s).slice(0, max).join('')

/** An agent's name as one line for lists and permission cards: like a sender's, quotes kept. */
const cleanName = (name: string) => cap(name.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim(), SENDER_MAX).trim()
/** An agent's folder as one line; only the control characters change, so a real path stays as it is. */
const cleanCwd = (cwd: string) => cap(cwd.replace(CONTROL, ' '), CWD_MAX)

/** Longest socket path in bytes (sun_path less its trailing NUL). */
const SUN_PATH_MAX = process.platform === 'darwin' ? 103 : 107
/** A host's private listen name, linked to the hub address and then removed. */
const PRIVATE_RE = /^hub-[0-9a-f]{8}$/

function inode(p: string): bigint | undefined {
  try { return statSync(p, { bigint: true }).ino } catch { return undefined }
}

function listenOn(p: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(p, () => { server.off('error', reject); resolve(server) })
  })
}

/**
 * Best effort: removes private names that a host crashing between listen and link
 * left behind. One that still answers belongs to a host starting right now.
 */
function sweep(dir: string): void {
  let names: string[]
  try { names = readdirSync(dir).filter((n) => PRIVATE_RE.test(n)) } catch { return }
  for (const name of names) {
    const p = path.join(dir, name)
    const socket = net.connect(p)
    socket.once('connect', () => socket.destroy())
    socket.once('error', (e: any) => {
      if (e?.code === 'ECONNREFUSED') { try { unlinkSync(p) } catch { /* gone already */ } }
    })
  }
}

export class Hub {
  /** How long an owner gets to accept a delivery. Tests shorten it. */
  static deliverTimeoutMs = 10_000
  /** Hard-links the private socket to the hub address. Tests replace it to force the fallback. */
  static linkFile: (existing: string, target: string) => void = linkSync

  private agents = new Map<string, Entry>()
  private conns = new Set<Conn>()
  private deliveries = new Map<string, Pending>()
  private closed = false
  private watch: NodeJS.Timeout | undefined

  /**
   * `direct`: listening on `address` itself (Windows, or the POSIX fallback), so
   * closing the server makes libuv unlink `address`.
   */
  private constructor(private server: net.Server, private address: string, private ino?: bigint, private direct = true) {
    server.on('connection', (socket) => {
      if (this.closed) socket.destroy()
      else this.attach(socket, socket, () => socket.destroy())
    })
    // Errors after listening (a client resetting) must not crash the host.
    server.on('error', () => {})
    if (ino !== undefined) {
      // Another process that took the path (a stale-socket race) is the hub now:
      // step down, so this hub's clients elect again and join it.
      this.watch = setInterval(() => { if (inode(address) !== ino) void this.close() }, WATCH_MS)
      this.watch.unref()
    }
  }

  /**
   * Listens on `address`; rejects with the listen error (EADDRINUSE: someone else hosts).
   * On POSIX the server listens on a private path that is then hard-linked to `address`.
   * libuv unlinks the listen path on close, and this way that is never `address`,
   * which may belong to the next host by then. The link also fails atomically when
   * `address` exists. Where a link is not possible (no hard links, or the private
   * path is too long for a socket), it listens on `address` directly.
   */
  static async listen(address: string): Promise<Hub> {
    if (process.platform === 'win32') return new Hub(await listenOn(address), address)
    const dir = path.dirname(address)
    mkdirSync(dir, { recursive: true })
    const own = path.join(dir, `hub-${randomBytes(4).toString('hex')}`)
    if (Buffer.byteLength(own) > SUN_PATH_MAX) return Hub.listenDirect(address)
    const server = await listenOn(own)
    const ino = inode(own)
    try {
      Hub.linkFile(own, address)
    } catch (e: any) {
      await new Promise<void>((r) => server.close(() => r()))
      try { unlinkSync(own) } catch { /* libuv removed it */ }
      if (e?.code === 'EEXIST') throw Object.assign(new Error(`${address} is in use`), { code: 'EADDRINUSE' })
      return Hub.listenDirect(address)
    }
    try { unlinkSync(own) } catch { /* only a leftover name */ }
    sweep(dir)
    return new Hub(server, address, ino, false)
  }

  private static async listenDirect(address: string): Promise<Hub> {
    const server = await listenOn(address)
    sweep(path.dirname(address))
    return new Hub(server, address, inode(address))
  }

  /** An in-memory connection for the hosting process's own client. */
  connectLocal(): { input: PassThrough; output: PassThrough } {
    const toHub = new PassThrough()
    const toClient = new PassThrough()
    this.attach(toHub, toClient, () => { toHub.end(); toClient.end() })
    return { input: toClient, output: toHub }
  }

  /** Stops listening and drops every connection, so the others take over. */
  close(): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.closed = true
    clearInterval(this.watch)
    const ours = this.ino !== undefined && inode(this.address) === this.ino
    if (this.direct && this.ino !== undefined && !ours) {
      // Closing would make libuv unlink `address`, which is the next host's socket
      // now. Keep the listener, unreachable and not holding the process, instead.
      this.server.unref()
      for (const c of [...this.conns]) c.end()
      return Promise.resolve()
    }
    // Only our own socket file goes: the path may already belong to the next host.
    // (Listening directly, libuv removes it on close.)
    if (!this.direct && ours) {
      try { unlinkSync(this.address) } catch { /* already gone */ }
    }
    return new Promise((resolve) => {
      this.server.close(() => resolve())
      for (const c of [...this.conns]) c.end()
    })
  }

  private attach(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, end: () => void): void {
    const peer = new RpcPeer(input, output)
    const conn: Conn = { peer, agents: new Set(), subscribed: false, end }
    this.conns.add(conn)
    peer.onClose(() => {
      this.conns.delete(conn)
      for (const id of [...conn.agents]) this.remove(id)
      end()
    })

    peer.onRequest('agent.register', (p) => this.register(conn, p))
    peer.onRequest('agent.update', (p) => {
      const e = this.owned(conn, p?.id)
      if (p.name !== undefined) {
        if (!isStr(p.name)) throw badParams('name must be a string')
        e.info.name = cleanName(p.name)
      }
      if (p.state !== undefined) {
        if (!AGENT_STATES.includes(p.state)) throw badParams(`Unknown state: ${String(p.state)}`)
        e.info.state = p.state
      }
      e.info.updatedAt = Date.now()
      this.emit({ type: 'agent_updated', agent: { ...e.info } })
      if (p.state === 'done') this.finished(e)
      return null
    })
    peer.onRequest('agent.answer', (p) => {
      const e = this.owned(conn, p?.id)
      if (!isStr(p.text)) throw badParams('text must be a string')
      e.answer = p.text
      return null
    })
    peer.onRequest('agent.complete', (p) => this.complete(conn, p))
    peer.onRequest('agent.unregister', (p) => {
      this.owned(conn, p?.id)
      this.remove(p.id)
      return null
    })
    peer.onRequest('agent.list', () => [...this.agents.values()].map((e) => ({ ...e.info })))
    peer.onRequest('agent.prompt', (p) => this.prompt(conn, p))
    peer.onRequest('agent.read', (p) => {
      const e = this.entry(p?.target)
      return { answer: e.answer, state: e.info.state }
    })
    peer.onRequest('agent.wait', (p) => {
      const e = this.entry(p?.target)
      if (!isTimeout(p.timeoutMs)) throw badParams('timeoutMs must be a number')
      // Already finished: nothing to wait for.
      if (e.info.state === 'done') return { answer: e.answer, state: e.info.state }
      return this.nextDone(e, p.timeoutMs)
    })
    peer.onRequest('events.subscribe', () => { conn.subscribed = true; return null })
  }

  private register(conn: Conn, p: any): { id: string } {
    if (!isStr(p?.name) || !isStr(p.cwd)) throw badParams('name and cwd must be strings')
    if (!AGENT_KINDS.includes(p.kind)) throw badParams(`Unknown kind: ${String(p.kind)}`)
    if (!AGENT_STATES.includes(p.state)) throw badParams(`Unknown state: ${String(p.state)}`)
    // A client re-registering after a takeover asks for its old id back.
    const id = isStr(p.id) && ID_RE.test(p.id) && !this.agents.has(p.id) ? p.id : this.newId()
    const info: AgentInfo = {
      id, name: cleanName(p.name), kind: p.kind, cwd: cleanCwd(p.cwd), state: p.state,
      pid: typeof p.pid === 'number' ? p.pid : 0,
      updatedAt: Date.now(),
    }
    this.agents.set(id, { info, owner: conn, answer: null, doneWaiters: new Set(), pending: new Map() })
    conn.agents.add(id)
    this.emit({ type: 'agent_added', agent: { ...info } })
    return { id }
  }

  private async prompt(conn: Conn, p: any): Promise<{ answer?: string }> {
    const e = this.entry(p?.target)
    if (!isStr(p.text) || !isStr(p.from)) throw badParams('text and from must be strings')
    const from = cleanSender(p.from)
    if (!from) throw badParams('from must name the sender')
    // "you" is how a chat shows the person at this computer: only a send that says it is theirs (the app's) may use it.
    if (from.toLowerCase() === HUMAN_SENDER && p.human !== true) {
      throw badParams('"you" is kept for the person at this computer. Pick another sender name.')
    }
    let hops = p.hops === undefined ? 0 : p.hops
    if (!Number.isInteger(hops) || hops < 0) throw badParams('hops must be a whole number')
    // A foreign agent answers through `localcode agents send`, which knows no hops:
    // what it sends while running a delivery is one forward further than that delivery.
    // A sender only borrowing the name can only raise the count, never lower it.
    for (const a of this.agents.values()) {
      if (a.info.kind !== 'foreign' || cleanSender(a.info.name) !== from) continue
      for (const d of a.pending.values()) hops = Math.max(hops, d.hops + 1)
    }
    if (p.wait !== undefined && !isTimeout(p.wait?.timeoutMs)) throw badParams('wait.timeoutMs must be a number')
    if (hops >= MAX_HOPS) throw new HubError(HUB_ERROR.REFUSED, 'Too many agent hops.')
    // A chat or agent registered on this connection is known by its id: a new name
    // makes it no new sender, and a namesake elsewhere is not the same one. Anyone
    // else (`localcode agents send`) is known by name.
    const sender = isStr(p.fromId) && conn.agents.has(p.fromId) ? `id:${p.fromId}` : `name:${from}`
    for (const d of e.pending.values()) {
      if (d.sender === sender) throw new HubError(HUB_ERROR.BUSY, `${e.info.name} is still on your last message.`)
    }
    const d: Pending = { id: this.newDeliveryId(), entry: e, sender, hops }
    e.pending.set(d.id, d)
    this.deliveries.set(d.id, d)
    // Waiting starts before the delivery: a quick turn may complete before the owner's reply arrives.
    const answer = p.wait ? this.answerOf(d, p.wait.timeoutMs) : undefined
    try {
      await this.deliver(e, { deliveryId: d.id, agentId: e.info.id, text: p.text, from, hops })
    } catch (err: any) {
      this.settle(d)
      if (this.agents.get(e.info.id) !== e) throw new HubError(HUB_ERROR.NOT_FOUND, `${e.info.name} left.`)
      throw typeof err?.code === 'number' ? new HubError(err.code, String(err.message), err.data) : err
    }
    return answer ? { answer: await answer } : {}
  }

  /** Hands a delivery to the owner; an owner that does not take it in time refuses it. */
  private deliver(e: Entry, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new HubError(HUB_ERROR.REFUSED, `${e.info.name} did not take the message.`)),
        Hub.deliverTimeoutMs,
      )
      timer.unref()
      e.owner.peer.request('agent.deliver', params).then(
        (r) => { clearTimeout(timer); resolve(r) },
        (err) => { clearTimeout(timer); reject(err) },
      )
    })
  }

  private complete(conn: Conn, p: any): null {
    if (!isStr(p?.deliveryId)) throw badParams('deliveryId must be a string')
    const failed = p.error !== undefined
    if (failed ? !isStr(p.error) : !isStr(p.answer)) throw badParams('answer or error must be a string')
    const d = this.deliveries.get(p.deliveryId)
    // Refused, timed out or from before a takeover: nobody waits for it any more.
    if (!d) return null
    if (d.entry.owner !== conn) throw badParams(`Delivery ${p.deliveryId} belongs to another connection`)
    const w = this.settle(d)
    if (failed) w?.reject(new HubError(HUB_ERROR.REFUSED, p.error))
    else w?.resolve(p.answer)
    return null
  }

  /** Waits for one delivery's answer; the sender stays busy after a timeout until the turn completes. */
  private answerOf(d: Pending, timeoutMs: number): Promise<string> {
    const promise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        d.waiter = undefined
        reject(new HubError(HUB_ERROR.TIMEOUT, `No answer from ${d.entry.info.name} in time.`))
      }, timeoutMs)
      timer.unref()
      d.waiter = { resolve, reject, timer }
    })
    // A dropped wait (the delivery was refused) must not surface as an unhandled rejection.
    promise.catch(() => {})
    return promise
  }

  /** Frees the sender's slot; returns the waiter, if any, for the caller to answer. */
  private settle(d: Pending): Waiter<string> | undefined {
    this.deliveries.delete(d.id)
    d.entry.pending.delete(d.id)
    const w = d.waiter
    d.waiter = undefined
    if (w) clearTimeout(w.timer)
    return w
  }

  private nextDone(e: Entry, timeoutMs: number): Promise<ReadResult> {
    return new Promise<ReadResult>((resolve, reject) => {
      const waiter: Waiter<ReadResult> = {
        resolve, reject,
        timer: setTimeout(() => {
          e.doneWaiters.delete(waiter)
          reject(new HubError(HUB_ERROR.TIMEOUT, `No answer from ${e.info.name} in time.`))
        }, timeoutMs),
      }
      waiter.timer.unref()
      e.doneWaiters.add(waiter)
    })
  }

  private finished(e: Entry): void {
    const waiters = [...e.doneWaiters]
    e.doneWaiters.clear()
    for (const w of waiters) { clearTimeout(w.timer); w.resolve({ answer: e.answer, state: 'done' }) }
  }

  private remove(id: string): void {
    const e = this.agents.get(id)
    if (!e) return
    this.agents.delete(id)
    e.owner.agents.delete(id)
    const left = () => new HubError(HUB_ERROR.NOT_FOUND, `${e.info.name} left.`)
    for (const d of [...e.pending.values()]) this.settle(d)?.reject(left())
    for (const w of e.doneWaiters) { clearTimeout(w.timer); w.reject(left()) }
    e.doneWaiters.clear()
    this.emit({ type: 'agent_removed', agent: { ...e.info } })
  }

  private entry(id: unknown): Entry {
    const e = isStr(id) ? this.agents.get(id) : undefined
    if (!e) throw new HubError(HUB_ERROR.NOT_FOUND, `Agent not found: ${String(id)}`)
    return e
  }

  private owned(conn: Conn, id: unknown): Entry {
    const e = this.entry(id)
    if (e.owner !== conn) throw badParams(`Agent ${String(id)} belongs to another connection`)
    return e
  }

  private emit(event: HubEvent): void {
    for (const c of this.conns) if (c.subscribed) c.peer.notify('events.event', event)
  }

  private newId(): string {
    for (;;) {
      const id = 'a_' + randomInt(36 ** 6).toString(36).padStart(6, '0')
      if (!this.agents.has(id)) return id
    }
  }

  /** Random, so a delivery id from before a takeover never matches one on the new hub. */
  private newDeliveryId(): string { return 'd_' + randomBytes(8).toString('hex') }
}
