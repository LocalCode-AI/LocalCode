// A LocalCode process's link to the agent hub. `connect()` joins the running hub
// or, when nobody listens, hosts it in this process. When the host goes away,
// every client waits a random moment and connects again (one of them becomes the
// new host), then registers its agents again.

import { EventEmitter } from 'events'
import { unlinkSync } from 'fs'
import * as net from 'net'
import { RpcPeer } from '../acp/rpc'
import { hubAddress } from './address'
import { Hub } from './hub'
import { HUB_ERROR, HubError, type AgentInfo, type AgentState, type Completion, type Delivery, type HubEvent } from './types'

export type { HubEvent } from './types'

/** The owner's answer to a delivery: queued or running, or an error to pass back. */
export type DeliverReply = (r: { accepted: true } | { code: number; message: string }) => void

type Registration = Omit<AgentInfo, 'id' | 'updatedAt' | 'pid'>
interface ReadResult { answer: string | null; state: AgentState }

interface Link { peer: RpcPeer; hub?: Hub; socket?: net.Socket }
interface Mine { reg: Registration; answer: string | null }
interface Gate { promise: Promise<RpcPeer>; resolve: (p: RpcPeer) => void; reject: (e: Error) => void }

const TAKEOVER_MIN_MS = 50
const TAKEOVER_MAX_MS = 400
const RETRY_MAX_MS = 5000
/** Connect and listen attempts per election before giving up. */
const ELECTION_ROUNDS = 10

const NOBODY = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'])

function tryConnect(address: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(address)
    socket.once('error', reject)
    socket.once('connect', () => { socket.off('error', reject); resolve(socket) })
  })
}

/** Joins the hub at `address`, or hosts it there when nobody listens and `host` is set. */
async function elect(address: string, host: boolean): Promise<{ socket?: net.Socket; hub?: Hub }> {
  for (let round = 0; round < ELECTION_ROUNDS; round++) {
    try {
      return { socket: await tryConnect(address) }
    } catch (e: any) {
      if (!NOBODY.has(e?.code)) throw e
      if (!host) throw new HubError('NO_HUB', 'No agent hub is running.')
      // POSIX: a socket file nobody listens on was left by a crash. Another survivor
      // may have just replaced it with a live one, so look once more before removing it.
      if (process.platform !== 'win32' && e.code !== 'ENOENT') {
        try {
          return { socket: await tryConnect(address) }
        } catch (again: any) {
          if (!NOBODY.has(again?.code)) throw again
          if (again.code !== 'ENOENT') { try { unlinkSync(address) } catch { /* gone already */ } }
        }
      }
    }
    try {
      return { hub: await Hub.listen(address) }
    } catch (e: any) {
      // Someone else won the election: connect to them.
      if (e?.code !== 'EADDRINUSE') throw e
    }
  }
  throw new HubError('NO_HUB', 'Could not reach or start the agent hub.')
}

const toError = (e: any): Error =>
  e instanceof Error ? e : new HubError(e?.code ?? 'HUB_ERROR', String(e?.message ?? e), e?.data)

function newGate(): Gate {
  let resolve!: (p: RpcPeer) => void
  let reject!: (e: Error) => void
  const promise = new Promise<RpcPeer>((res, rej) => { resolve = res; reject = rej })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

export class HubClient extends EventEmitter {
  private link: Link | undefined
  /** Set while the link is down; calls wait on it until a new hub answers. */
  private gate: Gate | undefined
  /** Set while a `host: false` client finds no hub: calls fail at once instead of waiting. */
  private noHub: Error | undefined
  private closing = false
  private retryTimer: NodeJS.Timeout | undefined
  private retryDelay = TAKEOVER_MAX_MS
  private subscribed = false
  /** The agents a subscriber knows of, kept to report the ones a takeover lost. */
  private known = new Map<string, AgentInfo>()
  /** This client's agents by their current id, kept to register them again after a takeover. */
  private mine = new Map<string, Mine>()
  /** Old id to current id for agents whose id changed in a takeover. */
  private alias = new Map<string, string>()

  private constructor(private readonly address: string, private readonly host: boolean) { super() }

  /** Connects to the hub, or hosts it when nobody listens (unless `host: false`, which rejects with code 'NO_HUB'). */
  static async connect(opts: { host?: boolean } = {}): Promise<HubClient> {
    // The address is fixed now so a takeover finds the same hub even if LOCALCODE_HOME changes later.
    const client = new HubClient(hubAddress(), opts.host !== false)
    client.attach(await elect(client.address, client.host))
    return client
  }

  get hosting(): boolean { return !!this.link?.hub }

  async register(a: Registration): Promise<string> {
    const reg: Registration = { name: a.name, kind: a.kind, cwd: a.cwd, state: a.state }
    const { id } = await this.call<{ id: string }>('agent.register', () => ({ ...reg, pid: process.pid }))
    this.mine.set(id, { reg, answer: null })
    return id
  }

  async update(id: string, patch: Partial<Pick<AgentInfo, 'state' | 'name'>>): Promise<void> {
    const m = this.mine.get(this.current(id))
    // Kept first, so a takeover in between registers the latest state.
    if (m) {
      if (patch.state !== undefined) m.reg.state = patch.state
      if (patch.name !== undefined) m.reg.name = patch.name
    }
    await this.call('agent.update', () => ({ id: this.current(id), ...patch }))
  }

  /** The agent's last answer, for agent.read. */
  async answer(id: string, text: string): Promise<void> {
    const m = this.mine.get(this.current(id))
    if (m) m.answer = text
    await this.call('agent.answer', () => ({ id: this.current(id), text }))
  }

  /** Reports the end of the turn that ran a delivery: releases its sender and answers its wait. */
  async complete(deliveryId: string, r: Completion): Promise<void> {
    await this.call('agent.complete', () => ('error' in r ? { deliveryId, error: r.error } : { deliveryId, answer: r.answer }))
  }

  async unregister(id: string): Promise<void> {
    const wasMine = this.mine.delete(this.current(id))
    try {
      await this.call('agent.unregister', () => ({ id: this.current(id) }))
    } catch (e: any) {
      // A takeover in between already left it out of the new hub.
      if (!(wasMine && e?.code === HUB_ERROR.NOT_FOUND)) throw e
    }
  }

  list(): Promise<AgentInfo[]> { return this.call('agent.list') }

  /**
   * `human`: the person at this computer sends it, the only sender that may be called "you".
   * `fromId`: the sending agent, when it is one of this client's: the hub then counts its
   * one pending message by that id instead of by `from`.
   */
  async prompt(target: string, text: string, opts: { from: string; fromId?: string; hops?: number; waitMs?: number; human?: boolean }): Promise<{ answer?: string }> {
    return this.call('agent.prompt', () => ({
      target: this.current(target), text, from: opts.from, hops: opts.hops ?? 0, ...(opts.human ? { human: true } : {}),
      ...(opts.fromId !== undefined ? { fromId: this.current(opts.fromId) } : {}),
      ...(opts.waitMs !== undefined ? { wait: { timeoutMs: opts.waitMs } } : {}),
    }))
  }

  read(target: string): Promise<ReadResult> { return this.call('agent.read', () => ({ target: this.current(target) })) }

  wait(target: string, timeoutMs: number): Promise<ReadResult> {
    return this.call('agent.wait', () => ({ target: this.current(target), timeoutMs }))
  }

  /** From now on 'event' fires for every agent added, updated or removed. */
  async subscribe(): Promise<void> {
    this.subscribed = true
    await this.call('events.subscribe')
    for (const a of await this.list()) this.known.set(a.id, a)
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    clearTimeout(this.retryTimer)
    this.gate?.reject(new HubError('CLOSED', 'Hub client closed.'))
    this.gate = undefined
    const link = this.link
    this.link = undefined
    if (link) await release(link)
  }

  /** `params` is built after a takeover settles, so it sees the agents' current ids. */
  private async call<T>(method: string, params?: () => unknown): Promise<T> {
    if (this.closing) throw new HubError('CLOSED', 'Hub client closed.')
    if (this.noHub) throw this.noHub
    const peer = this.gate ? await this.gate.promise : this.link!.peer
    try {
      return await peer.request<T>(method, params?.())
    } catch (e) {
      throw toError(e)
    }
  }

  private current(id: string): string { return this.alias.get(id) ?? id }

  private attach(l: { socket?: net.Socket; hub?: Hub }): Link {
    let peer: RpcPeer
    if (l.hub) {
      const { input, output } = l.hub.connectLocal()
      peer = new RpcPeer(input, output)
    } else {
      peer = new RpcPeer(l.socket!, l.socket!)
    }
    const link: Link = { peer, ...l }
    this.link = link
    peer.onRequest('agent.deliver', (p) => this.deliver(p))
    peer.onNotification('events.event', (e: HubEvent) => {
      if (e.type === 'agent_removed') this.known.delete(e.agent.id)
      else this.known.set(e.agent.id, e.agent)
      this.emit('event', e)
    })
    peer.onClose(() => this.lost(link))
    return link
  }

  private deliver(p: any): Promise<{ accepted: true }> {
    return new Promise((resolve, reject) => {
      if (this.listenerCount('deliver') === 0) {
        reject(new HubError(HUB_ERROR.REFUSED, 'This agent does not take messages.'))
        return
      }
      const d: Delivery = { deliveryId: p?.deliveryId, agentId: p?.agentId, text: p?.text, from: p?.from, hops: p?.hops ?? 0 }
      let answered = false
      const reply: DeliverReply = (r) => {
        if (answered) return
        answered = true
        if ('accepted' in r) resolve({ accepted: true })
        else reject(new HubError(r.code, r.message))
      }
      this.emit('deliver', d, reply)
    })
  }

  /** The link went down: wait a random moment, then elect again. */
  private lost(link: Link): void {
    if (this.closing || this.link !== link) return
    if (link.hub) void link.hub.close()
    if (this.gate) {
      // A new link failed before it was ready: back off.
      this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS)
      this.schedule(this.retryDelay * (0.5 + Math.random() / 2))
      return
    }
    this.gate = newGate()
    this.retryDelay = TAKEOVER_MAX_MS
    this.schedule(TAKEOVER_MIN_MS + Math.random() * (TAKEOVER_MAX_MS - TAKEOVER_MIN_MS))
  }

  private schedule(ms: number): void {
    clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => void this.reconnect(), ms)
    this.retryTimer.unref()
  }

  private async reconnect(): Promise<void> {
    const wasHosting = this.hosting
    let l: { socket?: net.Socket; hub?: Hub }
    try {
      l = await elect(this.address, this.host)
    } catch (e) {
      if (this.closing) return
      if (!this.host) {
        // Nobody hosts and this client may not: fail the waiting calls, keep trying in the background.
        const gate = this.gate
        this.gate = newGate()
        this.noHub = toError(e)
        gate?.reject(this.noHub)
      }
      this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS)
      this.schedule(this.retryDelay * (0.5 + Math.random() / 2))
      return
    }
    if (this.closing) { void release(l); return }
    const link = this.attach(l)
    let remap: Map<string, string>
    let changes: HubEvent[] = []
    try {
      remap = await this.registerAgain(link.peer)
      if (this.subscribed) {
        await link.peer.request('events.subscribe')
        changes = this.diffKnown(await link.peer.request<AgentInfo[]>('agent.list'))
      }
    } catch {
      // The new link died, or the new hub refused us: drop it, so its close handler tries again.
      void release(link)
      return
    }
    if (this.link !== link || this.closing) return
    this.noHub = undefined
    const gate = this.gate
    this.gate = undefined
    gate?.resolve(link.peer)
    for (const e of changes) this.emit('event', e)
    if (wasHosting !== this.hosting) this.emit('hosting', this.hosting)
    this.emit('reconnected', remap)
  }

  /** Registers this client's agents on a new hub, asking for their old ids. */
  private async registerAgain(peer: RpcPeer): Promise<Map<string, string>> {
    const remap = new Map<string, string>()
    const next = new Map<string, Mine>()
    for (const [oldId, m] of this.mine) {
      const { id } = await peer.request<{ id: string }>('agent.register', { ...m.reg, pid: process.pid, id: oldId })
      if (m.answer !== null) await peer.request('agent.answer', { id, text: m.answer })
      remap.set(oldId, id)
      next.set(id, m)
    }
    // Aliases are rebuilt only once every id is known: a new id can be another agent's old one.
    for (const [k, v] of this.alias) this.alias.set(k, remap.get(v) ?? v)
    for (const [oldId, id] of remap) if (oldId !== id) this.alias.set(oldId, id)
    for (const id of next.keys()) this.alias.delete(id)
    this.mine = next
    return remap
  }

  /** The events a subscriber missed in a takeover: agents gone with the old hub, and ones it has not seen. */
  private diffKnown(list: AgentInfo[]): HubEvent[] {
    const now = new Map(list.map((a) => [a.id, a]))
    const changes: HubEvent[] = []
    for (const [id, agent] of this.known) if (!now.has(id)) changes.push({ type: 'agent_removed', agent })
    for (const [id, agent] of now) if (!this.known.has(id)) changes.push({ type: 'agent_added', agent })
    this.known = now
    return changes
  }
}

/** Closes a link: the hub it hosts (dropping everyone else), or its socket. */
function release(link: { hub?: Hub; socket?: net.Socket }): Promise<void> {
  if (link.hub) return link.hub.close()
  const socket = link.socket
  if (!socket || socket.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    socket.once('close', () => resolve())
    socket.destroy()
  })
}
