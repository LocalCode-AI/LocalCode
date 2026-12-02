// Automations over ACP (src/automations): the desktop app lists, edits and runs them, and this
// agent process keeps their clock while the app is open.
//
//   _localcode/automations/list   {}                               -> { automations: AutomationView[], clock, error? }
//   _localcode/automations/save   { id?, name, cwd, prompt, schedule, mode?, allow?, enabled? } -> { automation }
//   _localcode/automations/set    { id, enabled }                  -> { automation }
//   _localcode/automations/delete { id }                           -> {}
//   _localcode/automations/run    { id }                           -> { chatId }        Run now
//   _localcode/automations/changed  (notification) {}              the list changed: list it again
//   _localcode/automations/run      (notification) { automationId, name, runId, chatId, state: start|end, result?, missed?, note?, chat? }
//
// Each run is a new code chat ("Automation: <name>, <date>") that starts without a session/prompt:
// the start notification carries its summary first, then the turn comes as `_localcode/turn` start
// and end, its message as a queued user message. A permission request that the automation's
// `allow` covers is answered at once; every other one is asked like any other (it waits for you,
// also across a reload of the page), never allowed silently.

import { existsSync, statSync } from 'fs'
import type { ChatSession } from '../core/ChatSession'
import type { ChatEvent, StopReason } from '../core/events'
import { nextRun, scheduleText, type Schedule } from '../automations/schedule'
import {
  AutomationError, addAutomation, editAutomation, isAutomationId, readAutomations, removeAutomation, startRunRecord, updateRunRecord,
  type Automation, type AutomationMode, type RunRecord, type RunTrigger,
} from '../automations/store'
import { Scheduler, type Due, type SchedulerDeps } from '../automations/scheduler'
import { firstLine, promptFor, resultOf, runTitle, startNote } from '../automations/run'
import { RPC, type RpcPeer } from './rpc'

export interface AutomationsHost {
  /** A new code chat in `cwd`, open in this agent like one a client made. */
  startChat(cwd: string, mode: AutomationMode): ChatSession
  /** While a run's turn runs, its chat answers what `allow` covers itself; undefined ends that. */
  autoAllow(sessionId: string, allow: readonly string[] | undefined): void
}

export interface AutomationsOptions {
  /** The clock's parts, for tests: their own time and timers, no lock file. */
  clock?: Omit<SchedulerDeps, 'run'>
}

export interface AutomationView extends Omit<Automation, 'handled'> {
  /** When it runs next; null when off or never again. */
  next: number | null
  /** The schedule in words. */
  when: string
  /** The run going on now, if one is. */
  running: { runId: string; chatId: string } | null
}

const NOT_FOUND = -32002
const bad = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

interface Live { runId: string; chatId: string; session: ChatSession }

const isFolder = (p: string) => { try { return existsSync(p) && statSync(p).isDirectory() } catch { return false } }

export function registerAutomations(peer: RpcPeer, host: AutomationsHost, opts: AutomationsOptions = {}) {
  /** Runs going on in this process, by automation id. */
  const live = new Map<string, Live>()
  const clock = new Scheduler({ ...opts.clock, run: (due) => void start(due.automation, 'schedule', due) })
  const now = () => (opts.clock?.now ?? Date.now)()

  const changed = () => peer.notify('_localcode/automations/changed', {})

  const view = (a: Automation): AutomationView => {
    const { handled, ...rest } = a
    const run = live.get(a.id)
    return {
      ...rest,
      next: a.enabled ? nextRun(a.schedule, Math.max(handled, now())) : null,
      when: scheduleText(a.schedule as Schedule),
      running: run ? { runId: run.runId, chatId: run.chatId } : null,
    }
  }

  /** A sentence the store throws reaches the client as bad params. */
  const asParams = <T>(fn: () => T): T => {
    try { return fn() } catch (e) {
      if (e instanceof AutomationError) throw bad(e.message)
      throw e
    }
  }

  const need = (id: unknown): Automation => {
    if (!isAutomationId(id)) throw bad('id is required')
    const { automations, error } = readAutomations()
    if (error) throw bad(error)
    const a = automations.find((x) => x.id === id)
    if (!a) throw { code: NOT_FOUND, message: 'That automation is gone.' }
    return a
  }

  const runNotice = (a: Automation, r: Pick<RunRecord, 'id' | 'chatId'>, state: 'start' | 'end', extra: Record<string, unknown> = {}) =>
    peer.notify('_localcode/automations/run', { automationId: a.id, name: a.name, runId: r.id, chatId: r.chatId, state, ...extra })

  /**
   * Starts a run of `a`; resolves with its chat once the run started (null when it was skipped or
   * could not start). The run goes on after that; its end comes as a notification.
   */
  const start = (a: Automation, by: RunTrigger, due?: Due): string | null => {
    const at = now()
    const missed = due?.missed ? { missed: due.slot } : {}
    // Never two runs of one automation at once: a time that comes while one runs is skipped.
    if (live.has(a.id)) {
      if (by !== 'schedule') throw bad(`${a.name} is running already.`)
      startRunRecord(a.id, { at, chatId: null, result: 'skipped', by, note: 'The run before it was still going.' }, at)
      changed()
      return null
    }
    if (!isFolder(a.cwd)) {
      const r = startRunRecord(a.id, { at, chatId: null, result: 'failed', by, note: `The folder ${a.cwd} is gone.`, ...missed }, due ? at : undefined)
      if (r) runNotice(a, r, 'end', { result: 'failed', note: r.note })
      changed()
      if (by !== 'schedule') throw bad(`The folder ${a.cwd} is gone.`)
      return null
    }
    const session = host.startChat(a.cwd, a.mode)
    session.title = runTitle(a.name, at)
    // Marked before it runs, so a crash in the middle never runs it a second time.
    const record = startRunRecord(a.id, { at, chatId: session.id, result: 'running', by, pid: process.pid, ...missed }, due ? at : undefined)
    if (!record) return null
    live.set(a.id, { runId: record.id, chatId: session.id, session })
    host.autoAllow(session.id, a.allow)
    // The summary first: a client puts the chat in its list before its turn starts.
    runNotice(a, record, 'start', {
      ...missed,
      chat: { id: session.id, title: session.title, cwd: a.cwd, mode: a.mode, kind: 'code', updatedAt: at, running: true },
    })
    changed()
    session.notice(startNote(a, due?.missed ? due.slot : undefined))
    let error: string | undefined
    const onEvent = (e: ChatEvent) => { if (e.kind === 'error') error ??= firstLine(e.message) }
    session.on('event', onEvent)
    const p = promptFor(a)
    void session.prompt(p.text, { unprompted: true, title: session.title, ...(p.display ? { display: p.display } : {}) })
      .catch((): StopReason => 'error')
      .then((stop) => {
        session.off('event', onEvent)
        host.autoAllow(session.id, undefined)
        if (live.get(a.id)?.runId === record.id) live.delete(a.id)
        const result = resultOf(stop)
        const note = result === 'failed' ? error ?? 'The run failed.' : undefined
        updateRunRecord(a.id, record.id, { result, ...(note ? { note } : {}) })
        session.flush()
        runNotice(a, record, 'end', { result, ...(note ? { note } : {}) })
        changed()
      })
    return session.id
  }

  peer.onRequest('_localcode/automations/list', () => {
    const { automations, error } = readAutomations()
    return { automations: automations.map(view), clock: clock.running && clock.owner, ...(error ? { error } : {}) }
  })

  peer.onRequest('_localcode/automations/save', (p: any) => {
    const input = { name: p?.name, cwd: p?.cwd, prompt: p?.prompt, schedule: p?.schedule, mode: p?.mode, allow: p?.allow, enabled: p?.enabled }
    const a = p?.id !== undefined && p?.id !== null
      ? (need(p.id), asParams(() => editAutomation(p.id, input, now())))
      : asParams(() => addAutomation(input, now()))
    clock.poke()
    changed()
    return { automation: view(a) }
  })

  peer.onRequest('_localcode/automations/set', (p: any) => {
    need(p?.id)
    if (typeof p?.enabled !== 'boolean') throw bad('enabled takes true or false')
    const a = asParams(() => editAutomation(p.id, { enabled: p.enabled }, now()))
    clock.poke()
    changed()
    return { automation: view(a) }
  })

  peer.onRequest('_localcode/automations/delete', (p: any) => {
    need(p?.id)
    asParams(() => removeAutomation(p.id))
    // A run going on finishes: its chat is yours like any other.
    changed()
    return {}
  })

  peer.onRequest('_localcode/automations/run', (p: any) => {
    const a = need(p?.id)
    const chatId = start(a, 'manual')
    return { chatId }
  })

  return {
    /** Starts the clock (the desktop app connected); again does nothing. */
    startClock: () => clock.start(() => new Set([...live.values()].map((r) => r.runId))),
    /** Whether this process keeps the clock. */
    get clock() { return clock.running && clock.owner },
    shutdown: () => clock.stop(),
  }
}
