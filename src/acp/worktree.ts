// `_localcode/worktree/*`: a LocalCode chat on a branch of its own (see
// src/agent/worktree.ts). The chat moves into the worktree when it is made and
// back into the project folder when the worktree is kept or discarded.
//
// Chats with Claude Code, Codex and the other agents get none of this: their
// own process started in the project folder and keeps working there, so moving
// the chat would leave the agent behind.

import { isAbsolute } from 'path'
import { ConfigManager } from '../config/ConfigManager'
import type { ChatSession } from '../core/ChatSession'
import type { ChatSummary } from '../core/chatStore'
import {
  WorktreeError, availability, createWorktree, discardWorktree, findWorktree, isInside, keepWorktree, mergeWorktree,
  projectDir, reviewWorktree, startedNote, worktreeStatus, type WorktreeInfo,
} from '../agent/worktree'
import { RPC, type RpcPeer } from './rpc'

export interface WorktreeView {
  /** A chat here can get a branch of its own; false with the reason why not. */
  available: boolean
  reason?: string
  /** The folder asked about: for a chat, the one it works in now. */
  cwd: string
  worktree?: {
    branch: string
    base: string
    /** The worktree folder the chat works in. */
    path: string
    /** The project folder it belongs to. */
    project: string
    exists: boolean
    changed: number
    ahead: number | null
  }
}

/** What the server tells this module about its chats. */
export interface WorktreeHost {
  /** The live LocalCode chat `id`, or null. */
  session(id: string): ChatSession | null
  /** `id` is a chat with another agent. */
  isAgentChat(id: unknown): boolean
  /** The chat moved to another folder: start what belongs to it there. */
  moved(session: ChatSession): void
  /** The chat's branch was merged, kept or discarded (a thread's card follows, src/agent/threads.ts). */
  acted?(session: ChatSession, outcome: 'merged' | 'kept' | 'discarded'): void
}

/** A refusal the user reads: the client shows the message as it is. */
const refused = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

/** The worktree a chat summary's folder lies in, for the sidebar's project and branch marker. */
export function withWorktree<T extends ChatSummary>(c: T): T & { worktree?: { branch: string; base: string; project: string } } {
  if (c.kind === 'chat' || !c.cwd) return c
  const info = findWorktree(c.cwd)
  return info ? { ...c, worktree: { branch: info.branch, base: info.base, project: projectDir(info, c.cwd) } } : c
}

async function view(cwd: string): Promise<WorktreeView> {
  const info = findWorktree(cwd)
  if (info) {
    const st = await worktreeStatus(info)
    return { available: true, cwd, worktree: { branch: info.branch, base: info.base, path: info.path, project: projectDir(info, cwd), ...st } }
  }
  const a = await availability(cwd)
  return a.ok ? { available: true, cwd } : { available: false, reason: a.reason, cwd }
}

/** Trust given to a folder inside the worktree goes with it. */
function forgetTrust(info: WorktreeInfo): void {
  const cm = ConfigManager.getInstance()
  for (const t of cm.listTrusted()) if (isInside(t, info.path)) cm.untrustPath(t)
}

export function registerWorktree(peer: RpcPeer, host: WorktreeHost): void {
  /** Worktrees with an action running: a second one waits its turn by being refused. */
  const busy = new Set<string>()

  const chatOf = (p: any): ChatSession => {
    if (host.isAgentChat(p?.sessionId)) throw refused('A separate branch works in LocalCode chats only.')
    if (typeof p?.sessionId !== 'string') throw refused('sessionId is required')
    const session = host.session(p.sessionId)
    if (!session) throw { code: -32002, message: `Session not found: ${p.sessionId}` }
    if (session.kind === 'chat') throw refused('A chat has no folder, so it has no branch.')
    return session
  }
  const idle = (session: ChatSession) => {
    if (session.busy) throw refused('Wait until the turn ends.')
  }
  const worktreeOf = (session: ChatSession): WorktreeInfo => {
    const info = findWorktree(session.cwd)
    if (!info) throw refused('This chat does not work on a separate branch.')
    return info
  }
  /** Runs one action on a worktree at a time; git's own failures become refusals with git's reason. */
  const run = async <T>(info: WorktreeInfo, fn: () => Promise<T>): Promise<T> => {
    if (busy.has(info.id)) throw refused('Another action on this branch is still running.')
    busy.add(info.id)
    try {
      return await fn()
    } catch (e) {
      if (e instanceof WorktreeError) throw refused(e.message)
      throw e
    } finally {
      busy.delete(info.id)
    }
  }

  peer.onRequest('_localcode/worktree/status', async (p: any) => {
    if (p?.sessionId === undefined) {
      if (typeof p?.cwd !== 'string' || !isAbsolute(p.cwd)) throw refused('cwd must be an absolute path')
      return view(p.cwd)
    }
    if (host.isAgentChat(p.sessionId)) return { available: false, reason: 'A separate branch works in LocalCode chats only.', cwd: '' }
    return view(chatOf(p).cwd)
  })

  peer.onRequest('_localcode/worktree/create', async (p: any) => {
    const session = chatOf(p)
    idle(session)
    if (findWorktree(session.cwd)) throw refused('This chat already works on a separate branch.')
    const name = typeof p?.name === 'string' && p.name.trim() ? p.name : session.title
    let made: Awaited<ReturnType<typeof createWorktree>>
    try {
      made = await createWorktree(session.cwd, name)
    } catch (e) {
      if (e instanceof WorktreeError) throw refused(e.message)
      throw e
    }
    // A new chat shows its branch in the header; one with a conversation also says so in it.
    const note = session.transcript.length ? startedNote(made.info) : undefined
    // A turn that started meanwhile keeps the folder it started in; the worktree goes again.
    if (!session.moveTo(made.cwd, note)) {
      await discardWorktree(made.info).catch(() => undefined)
      throw refused('Wait until the turn ends.')
    }
    host.moved(session)
    return view(session.cwd)
  })

  peer.onRequest('_localcode/worktree/review', async (p: any) => {
    const session = chatOf(p)
    const info = worktreeOf(session)
    return run(info, () => reviewWorktree(info))
  })

  peer.onRequest('_localcode/worktree/merge', async (p: any) => {
    const session = chatOf(p)
    idle(session)
    const info = worktreeOf(session)
    const result = await run(info, () => mergeWorktree(info, session.title))
    session.moveTo(session.cwd, result.message)
    if (result.merged) host.acted?.(session, 'merged')
    return { ...result, ...(await view(session.cwd)) }
  })

  const leave = (keep: boolean) => async (p: any) => {
    const session = chatOf(p)
    idle(session)
    const info = worktreeOf(session)
    const back = projectDir(info, session.cwd)
    await run(info, () => (keep ? keepWorktree(info, session.title) : discardWorktree(info)))
    forgetTrust(info)
    session.moveTo(back, keep
      ? `Kept branch ${info.branch} and removed its folder. Back in your folder; git switch ${info.branch} picks it up.`
      : `Discarded branch ${info.branch} and its folder. Back in your folder.`)
    host.moved(session)
    host.acted?.(session, keep ? 'kept' : 'discarded')
    return view(session.cwd)
  }
  peer.onRequest('_localcode/worktree/keep', leave(true))
  peer.onRequest('_localcode/worktree/discard', leave(false))
}
