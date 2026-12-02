// `_localcode/btw`: a side question about a chat (src/core/btw.ts). The answer
// streams as `_localcode/btw/update` notifications and comes back with the
// request; it never joins the chat. `_localcode/btw/cancel` stops it,
// `_localcode/btw/list` gives the chat's earlier side questions.
//
// Another ACP client that sends "/btw <question>" as a prompt gets the answer
// as message chunks that are not kept with the chat (inline()).

import type { ChatSession } from '../core/ChatSession'
import { BtwError, BtwLog, askBtw, cleanQuestion, modelAsker, type BtwAsker } from '../core/btw'
import { RPC, type RpcPeer } from './rpc'

export interface BtwHost {
  session(id: string): ChatSession | null
  isAgentChat(id: unknown): boolean
  /** Tests pass a fake model; default: the chat's model. */
  asker?: (session: ChatSession) => BtwAsker
}

/** A client's id for its side question, so it can match the updates. */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
/** Updates go out at most this often while the answer streams. */
const UPDATE_MS = 50

const refused = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

export interface BtwApi {
  /** "/btw <question>" sent as a prompt: the answer streams to `chunk`, nothing is kept in the chat. */
  inline(session: ChatSession, question: string, chunk: (text: string) => void, signal: AbortSignal): Promise<void>
}

export function registerBtw(peer: RpcPeer, host: BtwHost): BtwApi {
  const logs = new Map<string, BtwLog>()
  /** The side question running in each chat: one at a time, the newest. */
  const running = new Map<string, { id: string; ctl: AbortController }>()
  let seq = 0

  const logOf = (id: string) => {
    let log = logs.get(id)
    if (!log) logs.set(id, (log = new BtwLog()))
    return log
  }

  const chatOf = (p: any): ChatSession => {
    if (host.isAgentChat(p?.sessionId)) throw refused('Side questions work in LocalCode chats only.')
    if (typeof p?.sessionId !== 'string') throw refused('sessionId is required')
    const session = host.session(p.sessionId)
    if (!session) throw { code: -32002, message: `Session not found: ${p.sessionId}` }
    return session
  }

  /** Runs one side question in `session`; the answer is kept for follow-ups. */
  const run = async (session: ChatSession, question: string, onText: (soFar: string) => void, signal: AbortSignal): Promise<string> => {
    const log = logOf(session.id)
    const answer = await askBtw({
      context: session.sideContext(),
      earlier: log.all,
      question,
      ask: (host.asker ?? ((s) => modelAsker(s.mode)))(session),
      onText,
      signal,
    })
    log.add({ question: cleanQuestion(question), answer })
    return answer
  }

  /** A new side question stops the one still being answered in that chat. */
  const start = (sessionId: string, id: string) => {
    running.get(sessionId)?.ctl.abort()
    const ctl = new AbortController()
    running.set(sessionId, { id, ctl })
    return ctl
  }
  const end = (sessionId: string, ctl: AbortController) => {
    if (running.get(sessionId)?.ctl === ctl) running.delete(sessionId)
  }

  peer.onRequest('_localcode/btw', async (p: any) => {
    const session = chatOf(p)
    if (typeof p?.question !== 'string' || !cleanQuestion(p.question)) throw refused('question is required')
    if (p?.id !== undefined && (typeof p.id !== 'string' || !ID_RE.test(p.id))) throw refused('id takes letters, digits, - and _ (up to 64)')
    const id: string = p?.id ?? `b${++seq}`
    const question = cleanQuestion(p.question)
    const ctl = start(session.id, id)
    let last = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    let pending: string | null = null
    const send = () => {
      timer = null
      if (pending === null || ctl.signal.aborted) return
      last = Date.now()
      peer.notify('_localcode/btw/update', { sessionId: session.id, id, text: pending })
      pending = null
    }
    const onText = (soFar: string) => {
      pending = soFar
      if (timer) return
      const wait = UPDATE_MS - (Date.now() - last)
      if (wait <= 0) send()
      else timer = setTimeout(send, wait)
    }
    try {
      const answer = await run(session, question, onText, ctl.signal)
      return { id, question, answer }
    } catch (e) {
      if (ctl.signal.aborted) return { id, question, answer: '', cancelled: true }
      if (e instanceof BtwError) throw refused(e.message)
      throw { code: RPC.INTERNAL, message: `The model could not answer: ${(e as Error)?.message ?? String(e)}` }
    } finally {
      if (timer) clearTimeout(timer)
      end(session.id, ctl)
    }
  })

  peer.onRequest('_localcode/btw/cancel', (p: any) => {
    if (typeof p?.sessionId !== 'string') throw refused('sessionId is required')
    const r = running.get(p.sessionId)
    if (r && (p?.id === undefined || p.id === r.id)) r.ctl.abort()
    return {}
  })

  peer.onRequest('_localcode/btw/list', (p: any) => {
    const session = chatOf(p)
    return { items: logs.get(session.id)?.all ?? [] }
  })

  return {
    async inline(session, question, chunk, signal) {
      const ctl = start(session.id, `b${++seq}`)
      const stop = () => ctl.abort()
      signal.addEventListener('abort', stop, { once: true })
      let shown = ''
      try {
        const answer = await run(session, question, (soFar) => {
          // Only what grows on the end can go out as a chunk; the rest waits for the answer.
          if (!soFar.startsWith(shown)) return
          const delta = soFar.slice(shown.length)
          shown = soFar
          if (delta) chunk(delta)
        }, ctl.signal)
        if (answer.startsWith(shown)) { if (answer.length > shown.length) chunk(answer.slice(shown.length)) }
        else chunk(`\n\n${answer}`)
      } catch (e) {
        if (ctl.signal.aborted) return
        chunk(e instanceof BtwError ? e.message : `The model could not answer: ${(e as Error)?.message ?? String(e)}`)
      } finally {
        signal.removeEventListener('abort', stop)
        end(session.id, ctl)
      }
    },
  }
}
