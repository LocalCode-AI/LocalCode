// This process's chats on the agent hub. Each open chat (an ACP session, the
// TUI) is a target: Presence registers it, keeps its state and name current,
// and runs the prompts other agents deliver to it, reporting each one's end.
// The hub connection is made on the first target, and only while the `hub`
// setting is on; client.ts (and with it `net`) loads only then.

import { EventEmitter } from 'events'
import { basename } from 'path'
import { ConfigManager } from '../config/ConfigManager'
import type { ChatSession } from '../core/ChatSession'
import type { ChatEvent, StopReason } from '../core/events'
import { prefs } from '../shared/settings'
import type { DeliverReply, HubClient } from './client'
import { HUB_ERROR, HUMAN_SENDER, HubError, cleanSender, type AgentInfo, type AgentKind, type AgentState, type Delivery, type PermissionAsk } from './types'

export interface PresenceTarget {
  /** The chat id the agent runtime knows this chat by (its `owner`), so a tool call finds its chat. */
  chatId?: string
  /** 'localcode' unless said otherwise (a foreign agent LocalCode started). */
  kind?: AgentKind
  /** Chat title, or the folder name ("Chat" for a chat without a project) until there is one. */
  name(): string
  cwd(): string
  running(): boolean
  waitingForPermission(): boolean
  /** Runs `text` as a prompt from `from`, queued like a follow-up; resolves with that turn's answer. */
  deliver(text: string, from: string, hops: number): Promise<string>
  /** Hops of the delivery the running turn came from; 0 for a human prompt or when idle. */
  hops(): number
  /** The answer of the last turn that ended normally, for agent.read; null before one. */
  lastAnswer(): string | null
  /** Fires when running, waiting, the name or the last answer may have changed. */
  on(event: 'state', fn: () => void): void
  /** Puts a foreign agent's permission request to this chat's human: true when allowed. */
  ask?(req: PermissionAsk): Promise<boolean>
}

interface Entry {
  key: string
  target: PresenceTarget
  /** The hub's id for it, once registered on the current connection. */
  id?: string
  registering?: Promise<void>
  removed: boolean
  scheduled: boolean
  sent: { name: string; state: AgentState; answer: string | null }
}

export interface PresenceOptions {
  /** Whether the hub is wanted; default: the `hub` setting. */
  enabled?: () => boolean
}

const noop = () => {}
/** A connection given up because the hub was turned off meanwhile: nothing went wrong. */
class TurnedOff extends Error {}
const message = (e: unknown) => (e instanceof Error ? e.message : String((e as any)?.message ?? e))

export class Presence extends EventEmitter {
  private static instance: Presence | undefined

  /** The process-wide Presence. */
  static get(): Presence {
    return (Presence.instance ??= new Presence())
  }

  private entries = new Map<string, Entry>()
  private byId = new Map<string, Entry>()
  private connecting: Promise<HubClient> | null = null
  private client: HubClient | null = null
  private subscribed = false
  private seq = 0
  private readonly wanted: () => boolean

  constructor(opts: PresenceOptions = {}) {
    super()
    this.wanted = opts.enabled ?? (() => prefs(ConfigManager.getInstance().get()).hub)
    // Someone wants hub events after the connection is up.
    this.on('newListener', (event) => { if (event === 'changed' && this.client) this.subscribe(this.client) })
  }

  /** The hub setting is on. */
  enabled(): boolean { return this.wanted() }

  /** Connected to the hub right now. */
  get connected(): boolean { return this.client !== null }

  /** Puts a chat on the hub; returns its key in this Presence. */
  add(t: PresenceTarget): string {
    const key = `p${++this.seq}`
    const e: Entry = { key, target: t, removed: false, scheduled: false, sent: { name: '', state: 'idle', answer: null } }
    this.entries.set(key, e)
    t.on('state', () => {
      if (e.removed) return
      this.sync(e)
      // A name set right after the event that started the turn.
      this.schedule(e)
    })
    if (this.wanted()) this.register(e)
    return key
  }

  remove(key: string): void {
    const e = this.entries.get(key)
    if (!e) return
    e.removed = true
    this.entries.delete(key)
    if (e.id) {
      this.byId.delete(e.id)
      void this.client?.unregister(e.id).catch(noop)
    }
  }

  /** Hops of the delivery the chat is running now (0 for a human prompt). */
  hops(key: string): number {
    return this.entries.get(key)?.target.hops() ?? 0
  }

  /** The chat's agent id on the hub, once it is registered. */
  agentId(key: string): string | undefined {
    return this.entries.get(key)?.id
  }

  /** The key of the chat with this agent id, if it is one of ours. */
  keyOf(agentId: string): string | undefined {
    return this.byId.get(agentId)?.key
  }

  /** The key of the chat a runtime's `owner` names. */
  keyOfChat(chatId: string): string | undefined {
    for (const e of this.entries.values()) if (e.target.chatId === chatId) return e.key
    return undefined
  }

  /**
   * The agent id once the target is registered. Fails when it could not be put
   * on the hub (the reason was logged).
   */
  async registration(key: string): Promise<string> {
    const e = this.entries.get(key)
    await e?.registering
    if (!e?.id) throw new HubError('NO_HUB', 'Could not reach the agent hub.')
    return e.id
  }

  /**
   * Puts a foreign agent's permission request to the human of the chat with this
   * key (kept from the start: the TUI's chat id changes with /new, its key does not).
   * Denied when that chat is gone or cannot ask: never allowed by itself.
   */
  async askOwner(key: string | undefined, req: PermissionAsk): Promise<'allow' | 'deny'> {
    const t = key ? this.entries.get(key)?.target : undefined
    if (!t?.ask) return 'deny'
    try {
      return (await t.ask(req)) ? 'allow' : 'deny'
    } catch {
      return 'deny'
    }
  }

  /** The chat's current name, for the sender of its messages. */
  nameOf(key: string): string | undefined {
    return this.entries.get(key)?.target.name()
  }

  /**
   * Sends a prompt from the chat `fromKey` to an agent; one forward further than the delivery the
   * chat is running. With `waitMs`, resolves with that delivery's answer.
   */
  async send(fromKey: string, target: string, text: string, waitMs?: number, signal?: AbortSignal): Promise<{ answer?: string }> {
    const e = this.entries.get(fromKey)
    if (!e) throw new HubError('NO_HUB', 'This chat is not on the agent hub.')
    const c = await this.connection()
    await this.registered()
    // "you" is the person at this computer: a chat that happens to be called so says it is a chat.
    const name = cleanSender(e.target.name())
    const from = name.toLowerCase() === HUMAN_SENDER ? `${name} (chat)` : name
    const sent = c.prompt(target, text, { from, fromId: e.id, hops: e.target.hops() + 1, waitMs })
    if (!signal) return sent
    // A cancelled turn stops waiting at once; the delivery itself stays with the hub.
    sent.catch(noop)
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new HubError('CANCELLED', 'Cancelled.'))
      const onAbort = () => reject(new HubError('CANCELLED', 'Cancelled.'))
      signal.addEventListener('abort', onAbort, { once: true })
      sent.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  /**
   * Sends a prompt from the person at this computer (the app's user), not from a
   * chat: it goes out as "you", which the hub keeps for this, and no turn is behind
   * it, so it starts a new chain at 0 hops. Resolves once the agent took it.
   */
  async sendAsHuman(target: string, text: string): Promise<void> {
    const c = await this.connection()
    await c.prompt(target, text, { from: 'you', hops: 0, human: true })
  }

  /** The agent's last answer, for agent_read. */
  async read(target: string): Promise<{ answer: string | null; state: AgentState }> {
    const c = await this.connection()
    return c.read(target)
  }

  /** Every agent on the hub; empty while the setting is off. */
  async list(): Promise<AgentInfo[]> {
    if (!this.wanted()) return []
    const c = await this.connection()
    await this.registered()
    return c.list()
  }

  /** Applies the setting: connects and registers every chat, or leaves the hub. */
  refresh(): void {
    if (this.wanted()) {
      for (const e of this.entries.values()) if (!e.id && !e.registering) this.register(e)
      return
    }
    // A client showing the agents empties its list.
    if (this.connecting) void this.disconnect().then(() => this.emit('changed'))
  }

  /** Leaves the hub and forgets every chat. */
  async close(): Promise<void> {
    for (const e of this.entries.values()) e.removed = true
    this.entries.clear()
    await this.disconnect()
  }

  private async disconnect(): Promise<void> {
    const pending = this.connecting
    this.connecting = null
    this.client = null
    this.subscribed = false
    this.byId.clear()
    for (const e of this.entries.values()) { e.id = undefined; e.registering = undefined }
    // The hub drops this connection's agents and fails their deliveries.
    if (pending) await pending.then((c) => c.close(), noop)
  }

  private connection(): Promise<HubClient> {
    if (this.connecting) return this.connecting
    const attempt: Promise<HubClient> = (async () => {
      const { HubClient } = await import('./client')
      const c = await HubClient.connect()
      if (this.connecting !== attempt) {
        // Turned off while connecting.
        void c.close()
        throw new TurnedOff('The hub was turned off.')
      }
      c.on('deliver', (d: Delivery, reply: DeliverReply) => { void this.deliver(d, reply) })
      c.on('event', () => this.emit('changed'))
      c.on('reconnected', (remap: Map<string, string>) => this.reconnected(remap))
      this.client = c
      if (this.listenerCount('changed') > 0) this.subscribe(c)
      return c
    })()
    this.connecting = attempt
    // A failed connection is tried again by the next add, list or refresh.
    attempt.catch(() => { if (this.connecting === attempt) this.connecting = null })
    return attempt
  }

  private subscribe(c: HubClient): void {
    if (this.subscribed) return
    this.subscribed = true
    c.subscribe().then(() => this.emit('changed'), () => { if (this.client === c) this.subscribed = false })
  }

  private register(e: Entry): void {
    const done = this.connection().then(async (c) => {
      if (e.removed || this.client !== c) return
      const t = e.target
      const sent = { name: t.name(), state: this.stateOf(e), answer: t.lastAnswer() }
      const id = await c.register({ name: sent.name, kind: t.kind ?? 'localcode', cwd: t.cwd(), state: sent.state })
      if (e.removed || this.client !== c) {
        void c.unregister(id).catch(noop)
        return
      }
      if (sent.answer !== null) void c.answer(id, sent.answer).catch(noop)
      e.id = id
      e.sent = sent
      this.byId.set(id, e)
      // Whatever changed while registering.
      this.sync(e)
    }).catch((err) => {
      // Removed, or the hub turned off (the client closed): not a failure.
      if (e.removed || err instanceof TurnedOff || err?.code === 'CLOSED') return
      // The chat stays off the hub until the next add, list or refresh; say why.
      console.error(`localcode: could not put the chat on the agent hub: ${message(err)}`)
    }).finally(() => { if (e.registering === done) e.registering = undefined })
    e.registering = done
  }

  /** Registrations in flight, so a list or a delivery sees them. */
  private async registered(): Promise<void> {
    await Promise.all([...this.entries.values()].map((e) => e.registering))
  }

  private stateOf(e: Entry): AgentState {
    const t = e.target
    if (t.running()) return t.waitingForPermission() ? 'blocked' : 'working'
    // Done only with an answer to read: a turn that failed or was stopped leaves the chat idle.
    return t.lastAnswer() !== null ? 'done' : 'idle'
  }

  /** Looks again once the current change has run its course. */
  private schedule(e: Entry): void {
    if (e.scheduled) return
    e.scheduled = true
    queueMicrotask(() => {
      e.scheduled = false
      if (!e.removed) this.sync(e)
    })
  }

  private sync(e: Entry): void {
    const c = this.client
    if (!c || !e.id) return
    const t = e.target
    const name = t.name()
    const state = this.stateOf(e)
    // The answer goes first: a waiter on agent.wait reads it at `done`.
    const answer = t.lastAnswer()
    // No answer any more (a failed turn): the hub's last one is cleared, so agent.read hands out nothing old.
    if (answer !== e.sent.answer) void c.answer(e.id, answer ?? '').catch(noop)
    const patch: { name?: string; state?: AgentState } = {}
    if (name !== e.sent.name) patch.name = name
    if (state !== e.sent.state) patch.state = state
    e.sent = { name, state, answer }
    if (patch.name !== undefined || patch.state !== undefined) void c.update(e.id, patch).catch(noop)
  }

  private async deliver(d: Delivery, reply: DeliverReply): Promise<void> {
    let e = this.byId.get(d.agentId)
    // A delivery can overtake the reply to its agent's registration.
    if (!e) {
      await this.registered()
      e = this.byId.get(d.agentId)
    }
    if (!e || e.removed) {
      reply({ code: HUB_ERROR.NOT_FOUND, message: `Agent not found: ${d.agentId}` })
      return
    }
    const c = this.client
    reply({ accepted: true })
    const t = e.target
    // Every accepted delivery is completed, or its sender stays busy.
    Promise.resolve().then(() => t.deliver(d.text, d.from, d.hops)).then(
      (answer) => c?.complete(d.deliveryId, { answer }).catch(noop),
      (err) => c?.complete(d.deliveryId, { error: message(err) }).catch(noop),
    )
  }

  /** A takeover gave some agents new ids; the list may have changed in ways no event said. */
  private reconnected(remap: Map<string, string>): void {
    const next = new Map<string, Entry>()
    for (const [oldId, e] of this.byId) {
      const id = remap.get(oldId) ?? oldId
      e.id = id
      next.set(id, e)
    }
    this.byId = next
    this.emit('changed')
  }
}

// ── ChatSession as a target ──────────────────────────────────────────────────

interface Delivered { hops: number; started: boolean; result?: { ok: boolean; reason: StopReason; text: string; error: string } }

/** An ACP chat on the hub. Delivered prompts run through `session.prompt(text, { from })`. */
export function sessionTarget(session: ChatSession): PresenceTarget {
  const emitter = new EventEmitter()
  const state = () => emitter.emit('state')
  /** Deliveries not finished, in the order the session runs them. */
  const pending: Delivered[] = []
  let current: Delivered | null = null
  let ended = true
  let text = ''
  let error = ''
  let last: string | null = null
  /** A permission prompt whose call has not run: at the turn's end it was denied (or timed out). */
  let asking: string | null = null

  session.on('event', (e: ChatEvent) => {
    switch (e.kind) {
      case 'user':
        // A reply to a slash command outside a turn is no turn of its own.
        if (!session.busy) return
        ended = false
        text = ''
        error = ''
        asking = null
        current = e.from !== undefined ? pending.find((d) => !d.started) ?? null : null
        if (current) current.started = true
        return state()
      case 'text':
        text += e.delta
        return
      case 'error':
        error = e.message
        return
      case 'permission':
        // A foreign agent's request is not this chat's: its turn goes on.
        if (e.from !== undefined) return
        asking = e.id
        return state()
      case 'tool_call':
        if (e.id === asking) asking = null
        return state()
      case 'tool_result':
        return state()
      case 'done': {
        ended = true
        // The runtime ends a turn whose permission was refused normally; for the hub it was stopped.
        const ok = e.stopReason === 'end_turn' && asking === null
        // Only a turn that ended normally has an answer; after any other there is none to read.
        last = ok ? text.trim() : null
        if (current) current.result = { ok, reason: e.stopReason, text: text.trim(), error }
        current = null
        return state()
      }
    }
  })
  // A permission answered.
  session.on('state', state)

  return {
    chatId: session.id,
    // A chat has no folder to name it by, and its scratch folder stays private.
    name: () => session.title || (session.kind === 'chat' ? 'Chat' : basename(session.cwd)),
    cwd: () => (session.kind === 'chat' ? '' : session.cwd),
    // The session is still busy while its `done` goes out.
    running: () => session.busy && !ended,
    waitingForPermission: () => session.waitingForPermission,
    hops: () => current?.hops ?? 0,
    lastAnswer: () => last,
    on: (event, fn) => { emitter.on(event, fn) },
    ask: (req) => session.askForeign(req),
    deliver: (prompt, from, hops) => {
      const d: Delivered = { hops, started: false }
      pending.push(d)
      return session.prompt(prompt, { from }).then((reason) => {
        pending.splice(pending.indexOf(d), 1)
        const r = d.result
        if (r?.ok) return r.text
        if (r?.reason === 'error') throw new Error(r.error || 'The turn ended with an error.')
        throw new Error(reason === 'error' ? 'The turn ended with an error.' : 'Cancelled.')
      })
    },
  }
}
