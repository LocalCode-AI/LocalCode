// `_localcode/chats/fork {sessionId, turn?, worktree?}`: the chat up to now, or
// up to your message `turn` (from 0, the number `_localcode/rewind` takes) and
// its answer, copied into a new chat (src/core/fork.ts). The original stays as
// it is. Returns the new chat's summary; the client opens it with session/load.
//
// A chat on a branch of its own: the fork works in the project folder, or with
// `worktree: true` on a new branch of its own that starts where the original's
// branch is now (uncommitted changes included). Two chats never share one
// worktree, since keeping or discarding it would pull it from under the other.
//
// Chats with Claude Code, Codex and the other agents cannot be forked.

import type { ChatSession } from '../core/ChatSession'
import { loadChat, saveChat, type StoredChat } from '../core/chatStore'
import type { ChatEvent } from '../core/events'
import { ForkError, forkChat, forkTitle } from '../core/fork'
import { WorktreeError, discardWorktree, findWorktree, forkWorktree, projectDir } from '../agent/worktree'
import { withWorktree } from './worktree'
import { RPC, type RpcPeer } from './rpc'

export interface ForkHost {
  session(id: string): ChatSession | null
  isAgentChat(id: unknown): boolean
}

const refused = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

export interface ForkResult {
  id: string
  title: string
  cwd: string
  mode: StoredChat['mode']
  kind: StoredChat['kind']
  updatedAt: number
  worktree?: { branch: string; base: string; project: string }
}

/** Copies chat `sessionId` (open or saved) into a new saved chat. Throws ForkError or WorktreeError with the reason. */
export async function forkSession(host: ForkHost, sessionId: string, opts: { turn?: number; worktree?: boolean } = {}): Promise<ForkResult> {
  const live = host.session(sessionId)
  const src = live ? live.toStored() : loadChat(sessionId)
  if (!src) throw new ForkError(`Chat not found: ${sessionId}`)
  const info = src.kind === 'code' && src.cwd ? findWorktree(src.cwd) : null
  if (opts.worktree && !info) throw new ForkError('This chat does not work on a separate branch, so its fork cannot get one.')
  // Checked before a worktree is made for it.
  forkChat(src, { turn: opts.turn, busy: live?.busy })

  let cwd: string | undefined
  let made: Awaited<ReturnType<typeof forkWorktree>> | null = null
  const notes: string[] = []
  if (info && opts.worktree) {
    made = await forkWorktree(info, src.cwd, forkTitle(src.title))
    cwd = made.cwd
    notes.push(`Forked from "${src.title || 'a chat'}". Working on branch ${made.info.branch}, a copy of ${info.branch} with its changes. ${made.info.base} and your folder stay as they are until you merge.`)
  } else if (info) {
    cwd = projectDir(info, src.cwd)
    notes.push(`Forked from "${src.title || 'a chat'}". This fork works in your project folder, not on ${info.branch}.`)
  } else {
    notes.push(`Forked from "${src.title || 'a chat'}".`)
  }
  const chat = forkChat(src, { turn: opts.turn, busy: live?.busy, cwd })
  if (live?.busy && opts.turn === undefined) notes.push('The turn still running stays in the original.')
  chat.transcript.push(...notes.map((text): ChatEvent => ({ kind: 'notice', text })))
  try {
    saveChat(chat)
  } catch (e) {
    if (made) await discardWorktree(made.info).catch(() => undefined)
    throw new ForkError(`Could not save the fork: ${(e as Error)?.message ?? String(e)}`)
  }
  return withWorktree({ id: chat.id, title: chat.title, cwd: chat.cwd, mode: chat.mode, kind: chat.kind, updatedAt: chat.updatedAt })
}

export function registerFork(peer: RpcPeer, host: ForkHost): void {
  peer.onRequest('_localcode/chats/fork', async (p: any) => {
    if (host.isAgentChat(p?.sessionId)) throw refused('Fork is not available in chats with other agents.')
    if (typeof p?.sessionId !== 'string') throw refused('sessionId is required')
    if (p?.turn !== undefined && (!Number.isInteger(p.turn) || p.turn < 0)) throw refused('turn must be the number of one of your messages, from 0')
    if (p?.worktree !== undefined && typeof p.worktree !== 'boolean') throw refused('worktree takes true or false')
    try {
      return await forkSession(host, p.sessionId, { turn: p?.turn, worktree: p?.worktree === true })
    } catch (e) {
      if (e instanceof ForkError && e.message.startsWith('Chat not found')) throw { code: -32002, message: e.message }
      if (e instanceof ForkError || e instanceof WorktreeError) throw refused(e.message)
      throw e
    }
  })
}
