// /threads in the terminal (src/agent/threads.ts): this session coordinates
// threads, parallel chats that each work on one part of a goal on a branch of
// their own.
//
//   /threads <goal>            the model proposes a plan of threads for the goal
//   /threads                   the plan and where each thread stands
//   /threads start             start the proposed plan
//   /threads drop              drop the proposed plan
//   /threads <n>               thread n: its branch, latest step, report and conversation
//   /threads send <n> <text>   your message to thread n
//   /threads stop [n]          stop thread n, or all of them
//   /threads resume            start the threads that wait in line again
//   /threads review <n>        the diff of thread n's branch
//   /threads merge <n>         merge it (asks first; stops on conflicts)
//   /threads keep <n>          keep the branch, remove its folder
//   /threads discard <n>       delete the branch and its folder (asks first)
//
// Threads run as LocalCode chats in this process; their permission cards come
// up here, marked with the thread's name, and offer allow once or deny. Each
// is a stored chat, so the desktop app lists it under its coordinator.

import { ChatSession, type ChatSessionOptions } from '../core/ChatSession'
import { loadChat } from '../core/chatStore'
import type { ChatEvent } from '../core/events'
import type { PermissionAsk } from '../hub/types'
import { describeTool } from '../shared/toolText'
import {
  AGENT_LABEL, ThreadsError, isEnded, statusText, threads as processThreads,
  type BoardView, type ThreadHost, type ThreadManager, type ThreadRecord, type ThreadStatus,
} from '../agent/threads'

export type ThreadsReply =
  | { kind: 'info'; title: string; lines: string[] }
  | { kind: 'done'; text: string }
  | { kind: 'error'; text: string }
  /** The goal went to the model, which proposes the plan. */
  | { kind: 'planning' }

export interface ThreadsCommandContext {
  /** This session's chat id: the coordinator. */
  coordinator: string
  cwd: string
  /** Sends `text` to the model as a turn of yours, the transcript showing `display`. */
  prompt(text: string, display: string): void
  /** A yes or no card, as for a permission. */
  confirm(question: string): Promise<boolean>
  manager?: ThreadManager
}

export const THREADS_HELP = [
  '  /threads <goal>            Plan threads for a goal; you confirm before they start',
  '  /threads                   The plan and where each thread stands',
  '  /threads start | drop      Start or drop the proposed plan',
  '  /threads <n>               Thread n: branch, latest step, report, conversation',
  '  /threads send <n> <text>   Your message to thread n',
  '  /threads stop [n]          Stop thread n, or all of them',
  '  /threads resume            Start the threads that wait in line',
  '  /threads review|merge|keep|discard <n>   Its branch, as /worktree does',
]

/** A knot per state, on the thread: filled while it works, hollow while it waits or ended. */
export const KNOT: Record<ThreadStatus, string> = {
  queued: '○', starting: '●', running: '●', waiting: '◆', done: '✓', failed: '✗', cancelled: '·', stopped: '○',
}

export const STATUS_WORD: Record<ThreadStatus, string> = {
  queued: 'queued', starting: 'starting', running: 'running', waiting: 'waits for you',
  done: 'done', failed: 'failed', cancelled: 'cancelled', stopped: 'stopped',
}

/** The board as lines on the thread, for /threads. */
export function boardLines(view: BoardView): string[] {
  const lines = [`**${view.goal}**`, '']
  if (view.plan) {
    lines.push(`Proposed plan, ${view.plan.length} ${view.plan.length === 1 ? 'thread' : 'threads'}:`)
    view.plan.forEach((p, i) => lines.push(`  ${i + 1}. ${p.title}${p.agent !== 'localcode' ? ` [${AGENT_LABEL[p.agent]}]` : ''}`, `     ${p.task.split('\n')[0]}`))
    lines.push('', '/threads start to start it, /threads drop to drop it.')
    if (view.threads.length) lines.push('')
  }
  view.threads.forEach((t, i) => {
    const end = i === view.threads.length - 1
    lines.push(`${end ? '└─' : '├─'} ${KNOT[t.status]} ${t.index}  ${t.title}  ${STATUS_WORD[t.status]}${t.branch ? `  ${t.branch}` : ''}${t.outcome ? `  ${t.outcome}` : ''}`)
    const sub = end ? '   ' : '│  '
    if (t.lastStep && !isEnded(t.status)) lines.push(`${sub}   ${t.lastStep}`)
    if (t.error) lines.push(`${sub}   ${t.error}`)
  })
  if (!view.plan && !view.threads.length) lines.push('The model is planning. It proposes the threads, then you confirm.')
  if (view.threads.length) lines.push('', `${view.parallel} at once (setting "threads at once").${view.paused ? ' Queued threads wait: /threads resume.' : ''}`)
  return lines
}

/** One thread in detail: what it is, where it works, its report and the end of its conversation. */
export function threadLines(t: ThreadRecord): string[] {
  const lines = [
    `**${t.index}. ${t.title}**  ${STATUS_WORD[t.status]}`,
    `Agent: ${AGENT_LABEL[t.agent]}${t.branch ? `, branch ${t.branch}` : ''}`,
    ...(t.note ? [t.note] : []),
    '',
    'Task:',
    ...t.task.split('\n').map((l) => `  ${l}`),
  ]
  if (t.lastStep && !isEnded(t.status)) lines.push('', `Latest step: ${t.lastStep}`)
  if (t.error) lines.push('', `Error: ${t.error}`)
  if (t.result) lines.push('', 'Report:', ...t.result.split('\n').map((l) => `  ${l}`))
  const chat = t.chatId && t.agent === 'localcode' ? loadChat(t.chatId) : null
  if (chat) {
    const tail = conversation(chat.transcript).slice(-30)
    if (tail.length) lines.push('', 'Conversation:', ...tail)
  }
  if (t.chatId) lines.push('', `/threads send ${t.index} <text> writes to it.`)
  return lines
}

/** A thread's transcript as short lines. */
function conversation(transcript: ChatEvent[]): string[] {
  const out: string[] = []
  for (const e of transcript) {
    if (e.kind === 'user') out.push(`> ${(e.from !== undefined ? `[${e.from}] ` : '')}${e.text.split('\n')[0]}`)
    else if (e.kind === 'text') out.push(...e.delta.trim().split('\n').filter(Boolean).map((l) => `  ${l}`))
    else if (e.kind === 'tool_call' && !e.parent) {
      const [verb, target] = describeTool(e.tool, e.args)
      out.push(`  · ${verb} ${target}`.trimEnd())
    } else if (e.kind === 'notice') out.push(`  ${e.text}`)
  }
  return out
}

const NUM = /^\d+$/
const ACT = /^(review|merge|keep|discard)\s+(\d+)$/

/** /threads with what came after it. */
export async function threadsCommand(rest: string, ctx: ThreadsCommandContext): Promise<ThreadsReply> {
  const m = ctx.manager ?? processThreads
  const arg = rest.trim()
  const id = ctx.coordinator
  const view = () => m.view(id)
  const need = (): BoardView | ThreadsReply => view() ?? { kind: 'error', text: 'This session coordinates no threads yet. Start with /threads <goal>.' }
  try {
    if (!arg) {
      const v = view()
      if (!v) return { kind: 'info', title: 'threads', lines: ['No threads yet.', '', ...THREADS_HELP] }
      return { kind: 'info', title: 'threads', lines: boardLines(v) }
    }
    if (arg === 'start') {
      const v = need()
      if (!('coordinator' in v)) return v
      const before = v.threads.length
      const after = m.confirm(id)
      const n = after.threads.length - before
      return { kind: 'done', text: `Started ${n} ${n === 1 ? 'thread' : 'threads'}, ${after.parallel} at once. You hear here when one finishes or waits for you.` }
    }
    if (arg === 'drop') {
      if (!('coordinator' in need())) return need() as ThreadsReply
      m.dropPlan(id)
      return { kind: 'done', text: 'Dropped the proposed plan.' }
    }
    if (arg === 'resume') {
      if (!('coordinator' in need())) return need() as ThreadsReply
      m.resume(id)
      return { kind: 'done', text: 'The queued threads start as slots free up.' }
    }
    const stop = /^stop(?:\s+(\d+|all))?$/.exec(arg)
    if (stop) {
      if (!('coordinator' in need())) return need() as ThreadsReply
      const one = stop[1] && stop[1] !== 'all' ? Number(stop[1]) : undefined
      m.cancel(id, one)
      return { kind: 'done', text: one ? `Stopping thread ${one}.` : 'Stopping every thread.' }
    }
    const open = /^(?:open\s+)?(\d+)$/.exec(arg)
    if (open && (NUM.test(arg) || arg.startsWith('open'))) {
      const v = need()
      if (!('coordinator' in v)) return v
      const t = v.threads.find((x) => x.index === Number(open[1]))
      if (!t) return { kind: 'error', text: `There is no thread ${open[1]}.` }
      return { kind: 'info', title: `thread ${t.index}`, lines: threadLines(t) }
    }
    const send = /^send\s+(\d+)\s+([\s\S]+)$/.exec(arg)
    if (send) {
      if (!('coordinator' in need())) return need() as ThreadsReply
      const t = await m.send(id, Number(send[1]), send[2])
      return { kind: 'done', text: `Sent to thread ${t.index}. It runs your message as soon as it is free.` }
    }
    const act = ACT.exec(arg)
    if (act) {
      if (!('coordinator' in need())) return need() as ThreadsReply
      const action = act[1] as 'review' | 'merge' | 'keep' | 'discard'
      const n = Number(act[2])
      if (action === 'merge' && !(await ctx.confirm(`Merge thread ${n}'s branch into the branch it came from?`))) return { kind: 'done', text: 'Not merged.' }
      if (action === 'discard' && !(await ctx.confirm(`Delete thread ${n}'s branch and its folder, changes and all?`))) return { kind: 'done', text: 'Kept.' }
      const r = await m.act(id, n, action)
      if (r.review) {
        const files = r.review.files.map((f) => `  ${f.status.padEnd(8)} ${f.path}  +${f.added} -${f.removed}`)
        return { kind: 'info', title: `thread ${n}: ${r.review.branch}`, lines: [...(files.length ? files : ['  No changes yet.']), '', ...r.review.diff.split('\n').slice(0, 3000)] }
      }
      return r.merged === false && r.conflicts ? { kind: 'error', text: r.message ?? 'Not merged.' } : { kind: 'done', text: r.message ?? 'Done.' }
    }
    // Anything else is the goal.
    const prompt = m.coordinate(id, ctx.cwd, arg)
    ctx.prompt(prompt, `/threads ${arg}`)
    return { kind: 'planning' }
  } catch (e) {
    if (e instanceof ThreadsError) return { kind: 'error', text: e.message }
    throw e
  }
}

/** What the terminal gives its thread host. */
export interface TuiThreadsOptions {
  /** This session's chat id. */
  coordinator(): string
  /** A note in the transcript. */
  note(text: string): void
  /** The board of this session changed. */
  changed(view: BoardView): void
  /** The model sums up: a turn another agent's message starts (labelled, so it lifts no approval). */
  summarize(text: string, display: string): void
  /** A thread's permission card, with allow once or deny. */
  ask(req: PermissionAsk): Promise<boolean>
  /** Tests pass fake runtimes. */
  createSession?: (o: ChatSessionOptions) => ChatSession
}

/** The terminal's host: threads run as chats in this process; their cards come up here. */
export function tuiThreadHost(o: TuiThreadsOptions, manager: ThreadManager = processThreads): ThreadHost & { dispose(): void } {
  const live = new Map<string, ChatSession>()
  const make = o.createSession ?? ((x: ChatSessionOptions) => new ChatSession(x))
  const cards = new Map<string, AbortController>()

  const adopt = (session: ChatSession): ChatSession => {
    live.set(session.id, session)
    session.on('event', (e: ChatEvent) => {
      if (e.kind === 'permission' && e.from === undefined) {
        const link = manager.link(session.id)
        const name = link && 'thread' in link ? `thread ${link.thread.index} (${link.thread.title})` : 'thread'
        const [verb, target] = describeTool(e.tool, e.args, session.cwd)
        const ctl = new AbortController()
        cards.set(e.id, ctl)
        void o.ask({ agent: name, title: `${verb} ${target}`.trim(), reason: e.reason, signal: ctl.signal }).then((allowed) => {
          cards.delete(e.id)
          session.answerPermission(e.id, allowed ? 'allow' : 'deny')
        })
      } else if (e.kind === 'tool_result' || e.kind === 'done') {
        // Answered, or the turn ended: a card still up goes.
        const ids = e.kind === 'done' ? [...cards.keys()] : [e.id]
        for (const id of ids) { cards.get(id)?.abort(); cards.delete(id) }
      }
    })
    return session
  }

  return {
    createChat: (cwd) => adopt(make({ cwd })),
    openChat: (id) => {
      const s = live.get(id)
      if (s) return s
      const stored = loadChat(id)
      return stored && stored.kind !== 'chat' ? adopt(make({ stored })) : null
    },
    changed: (view) => { if (view.coordinator === o.coordinator()) o.changed(view) },
    note: (id, text) => { if (id === o.coordinator()) o.note(text) },
    summarize: (id, text, display) => { if (id === o.coordinator()) o.summarize(text, display) },
    dispose: () => {
      for (const c of cards.values()) c.abort()
      cards.clear()
      for (const s of live.values()) { s.cancel(); s.flush() }
      live.clear()
    },
  }
}

export { statusText }
