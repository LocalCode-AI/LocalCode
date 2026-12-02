// Background commands over ACP (src/agent/tools/background.ts): the desktop
// app shows a chat's running commands as chips above its composer, opens one
// to its newest output and stops it.
//
//   _localcode/jobs/list   { sessionId }      -> JobView[]
//   _localcode/jobs/output { sessionId, id }  -> { job: JobView, output }
//   _localcode/jobs/stop   { sessionId, id }  -> JobView
//   _localcode/jobs/changed (notification)    { sessionId, jobs: JobView[] }
//
// A chat reaches only its own commands. They end when the chat is deleted and
// when the agent exits.

import { jobs as processJobs, type BackgroundJobs, type JobView } from '../agent/tools/background'
import { RPC, type RpcPeer } from './rpc'

/** The newest output a client gets: as much as a tool step's live output shows. */
export const JOB_OUTPUT_TAIL = 20_000

const NOT_FOUND = -32002
const badParams = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

export interface JobsHost {
  /** Whether a LocalCode chat with this id is open: only those hear of their commands. */
  isOpen(sessionId: string): boolean
}

/** Registers the methods; returns what stops the notifications (at shutdown). */
export function registerJobs(peer: RpcPeer, host: JobsHost, jobs: BackgroundJobs = processJobs): () => void {
  const sessionOf = (p: any): string => {
    if (typeof p?.sessionId !== 'string' || !p.sessionId) throw badParams('sessionId is required')
    return p.sessionId
  }
  const idOf = (p: any): string => {
    if (typeof p?.id !== 'string' || !p.id) throw badParams('id is required')
    return p.id
  }
  const missing = (id: string) => ({ code: NOT_FOUND, message: `No background command ${id} in this chat.` })

  peer.onRequest('_localcode/jobs/list', (p: any) => jobs.list(sessionOf(p)))

  peer.onRequest('_localcode/jobs/output', (p: any) => {
    const sessionId = sessionOf(p)
    const id = idOf(p)
    const job = jobs.get(id, sessionId)
    if (!job) throw missing(id)
    return { job, output: jobs.tail(id, sessionId, JOB_OUTPUT_TAIL) ?? '' }
  })

  peer.onRequest('_localcode/jobs/stop', (p: any) => {
    const sessionId = sessionOf(p)
    const id = idOf(p)
    if (!jobs.get(id, sessionId)) throw missing(id)
    jobs.stop(id, sessionId)
    return jobs.get(id, sessionId) as JobView
  })

  const changed = (owner: string | undefined) => {
    if (typeof owner !== 'string' || !host.isOpen(owner)) return
    peer.notify('_localcode/jobs/changed', { sessionId: owner, jobs: jobs.list(owner) })
  }
  jobs.on('changed', changed)
  return () => { jobs.off('changed', changed) }
}
