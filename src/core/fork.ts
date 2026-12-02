// /fork (also /branch): the chat up to now, or up to one of your messages and
// its answer, copied into a new chat. The original stays as it is. The copy
// gets a new id, the title "<title> (fork)", the same folder (or a worktree of
// its own, see src/acp/fork.ts) and no file checkpoints: rewinding files
// belongs to the chat that changed them.
//
// Chats with Claude Code, Codex and the other agents cannot be forked: their
// conversation lives in that agent, as with rewind.

import { newChatId, type StoredChat } from './chatStore'
import type { ChatEvent } from './events'
import { historyFromTranscript, type TurnMark } from './rewind'

/** As many messages as ChatSession keeps when it rebuilds a history. */
const HISTORY_LIMIT = 60
const SUFFIX = ' (fork)'

/** "<title> (fork)": a fork of a fork keeps one suffix. */
export function forkTitle(title: string): string {
  const t = title.replace(/\s+/g, ' ').trim() || 'Chat'
  return t.endsWith(SUFFIX) ? t : t + SUFFIX
}

/** "/fork", "/fork 3", "/branch 2": your message number from 1 (none: the whole chat); null when it is no fork. */
export function forkCommand(text: string): { message?: number; worktree: boolean } | { error: string } | null {
  const m = /^\/(?:fork|branch)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return null
  let message: number | undefined
  let worktree = false
  for (const word of (m[1] ?? '').trim().split(/\s+/).filter(Boolean)) {
    if (/^\d{1,6}$/.test(word) && message === undefined && Number(word) >= 1) message = Number(word)
    else if (word === 'worktree' || word === '--worktree') worktree = true
    else return { error: 'Usage: /fork [message number] [worktree]. Without a number the whole chat is copied.' }
  }
  return { ...(message !== undefined ? { message } : {}), worktree }
}

const isOwn = (e: ChatEvent) => e.kind === 'user' && e.from === undefined

export class ForkError extends Error {}

/**
 * A new chat with `src`'s conversation up to the end of your message `turn`
 * (counted from 0, its answer included), or all of it. `busy`: a turn of the
 * original is running (or waits for a permission): only what is finished is
 * copied, and the running turn stays the original's alone. A goal comes along
 * paused, so the fork never works toward it on its own.
 */
export function forkChat(src: StoredChat, opts: { turn?: number; cwd?: string; busy?: boolean; now?: number } = {}): StoredChat {
  const own: number[] = []
  src.transcript.forEach((e, i) => { if (isOwn(e)) own.push(i) })
  if (src.transcript.length === 0 || own.length === 0) throw new ForkError('There is nothing to fork yet.')
  // The running turn begins at the last message that no 'done' follows yet; nothing of it is copied.
  let finished = src.transcript.length
  if (opts.busy) {
    let last = -1
    src.transcript.forEach((e, i) => { if (e.kind === 'user') last = i })
    if (last >= 0 && !src.transcript.slice(last).some((e) => e.kind === 'done')) finished = last
  }
  let cut = finished
  if (opts.turn !== undefined) {
    if (!Number.isInteger(opts.turn) || opts.turn < 0 || opts.turn >= own.length) {
      throw new ForkError(`There is no message ${Number.isInteger(opts.turn) ? opts.turn + 1 : String(opts.turn)} of yours in this chat.`)
    }
    if (own[opts.turn] >= finished) throw new ForkError('That message is still being answered. Fork from an earlier one, or once the turn ends.')
    if (opts.turn + 1 < own.length) cut = Math.min(finished, own[opts.turn + 1])
  }
  if (!own.some((i) => i < cut)) throw new ForkError('Nothing is finished to fork yet. Wait until the first answer is done.')

  const transcript = src.transcript.slice(0, cut).map((e) => ({ ...e }))
  const base = src.historyBase ?? 0
  const marks: TurnMark[] = src.turns
    ? src.turns.filter((m) => m.t < cut).map((m) => ({ ...m, f: null }))
    : transcript.flatMap((e, t) => (e.kind === 'user' ? [{ t, h: -1, f: null }] : []))
  let history = src.history.map((m) => ({ ...m }))
  let historyBase = base
  if (cut < src.transcript.length) {
    // The history the model had when your next message began.
    const next = src.turns?.find((m) => m.t === cut)
    const keep = next && next.h >= 0 ? next.h - base : -1
    if (keep >= 0 && keep <= history.length) history = history.slice(0, keep)
    else {
      history = historyFromTranscript(transcript, HISTORY_LIMIT)
      historyBase = 0
      for (const m of marks) m.h = -1
    }
  }
  const now = opts.now ?? Date.now()
  return {
    version: 1,
    id: newChatId(),
    title: forkTitle(src.title),
    cwd: src.kind === 'chat' ? '' : opts.cwd ?? src.cwd,
    mode: src.mode,
    kind: src.kind,
    createdAt: now,
    updatedAt: now,
    history,
    transcript,
    turns: marks,
    historyBase,
    ...(src.thinking ? { thinking: src.thinking } : {}),
    ...(src.goal ? {
      goal: src.goal.status === 'active'
        ? { ...src.goal, status: 'paused' as const, note: 'Paused in the fork. Resume it to work toward it here.', updatedAt: now }
        : { ...src.goal },
    } : {}),
  }
}
