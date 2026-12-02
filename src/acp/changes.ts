// `_localcode/changes/*`: what the agent changed in a chat (src/agent/chatChanges.ts),
// for the desktop app's changes view and the "+12 −3" in a chat's header.
//
//   _localcode/changes/list    {sessionId}                    the files and their hunks
//   _localcode/changes/summary {sessionId}                    files, lines added, lines removed
//   _localcode/changes/revert  {sessionId, path, hash, hunk?} one file (or one hunk) back; the new list
//
// Comments on lines go to the agent as your own message (session/prompt), so
// they need nothing here. Chats with Claude Code, Codex and the other agents
// have no checkpoints in LocalCode: they get none of this.

import type { ChatSession } from '../core/ChatSession'
import { ChangesError, chatChanges, revertChange, revertNote, summarize, type ChatChanges } from '../agent/chatChanges'
import { WorktreeError } from '../agent/worktree'
import { RPC, type RpcPeer } from './rpc'

export interface ChangesHost {
  session(id: string): ChatSession | null
  isAgentChat(id: unknown): boolean
}

const refused = (message: string) => ({ code: RPC.INVALID_PARAMS, message })
const HASH_RE = /^(?:[0-9a-f]{64}|none)$/

const empty = (): ChatChanges => ({ source: 'chat', files: [], added: 0, removed: 0, incomplete: false, truncated: false })

export function registerChanges(peer: RpcPeer, host: ChangesHost): void {
  const chatOf = (p: any): ChatSession => {
    if (host.isAgentChat(p?.sessionId)) throw refused('The changes view works in LocalCode chats only.')
    if (typeof p?.sessionId !== 'string') throw refused('sessionId is required')
    const session = host.session(p.sessionId)
    if (!session) throw { code: -32002, message: `Session not found: ${p.sessionId}` }
    return session
  }
  const list = async (session: ChatSession): Promise<ChatChanges> => {
    // A quick chat has no folder: nothing it could have changed.
    if (session.kind === 'chat') return empty()
    try {
      return await chatChanges(session.id, session.cwd)
    } catch (e) {
      if (e instanceof WorktreeError || e instanceof ChangesError) throw refused(e.message)
      throw e
    }
  }

  peer.onRequest('_localcode/changes/list', async (p: any) => list(chatOf(p)))

  peer.onRequest('_localcode/changes/summary', async (p: any) => summarize(await list(chatOf(p))))

  /** One revert at a time per chat: a second click waits for the first by being refused. */
  const busy = new Set<string>()
  peer.onRequest('_localcode/changes/revert', async (p: any) => {
    const session = chatOf(p)
    if (session.kind === 'chat') throw refused('A chat without a folder changed no files.')
    if (typeof p?.path !== 'string' || !p.path) throw refused('path is required')
    if (typeof p?.hash !== 'string' || !HASH_RE.test(p.hash)) throw refused('hash must be the one the list gave')
    if (p?.hunk !== undefined && (!Number.isInteger(p.hunk) || p.hunk < 0)) throw refused('hunk must be the number of a change, from 0')
    // The agent may be writing that very file: between turns only.
    if (session.busy) throw refused('Wait until the turn ends.')
    if (busy.has(session.id)) throw refused('Another revert is still running.')
    busy.add(session.id)
    try {
      const out = await revertChange(session.id, session.cwd, { path: p.path, hash: p.hash, ...(p.hunk !== undefined ? { hunk: p.hunk } : {}) })
      session.notice(revertNote(out))
    } catch (e) {
      if (e instanceof ChangesError || e instanceof WorktreeError) throw refused(e.message)
      throw e
    } finally {
      busy.delete(session.id)
    }
    return list(session)
  })
}
