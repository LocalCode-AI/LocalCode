// Rewind: going back to one of your messages. The chat loses that message
// and everything after it (the message comes back to the prompt to be edited),
// the files go back to how they were before it, or both.

import type { Message } from '../shared/types'
import { fromAgent } from '../shared/prompts'
import { stripControl } from '../shared/utils'
import { displayPath } from '../agent/checkpoints'
import type { FileOutcome, FilePlan } from '../agent/fileHistory'
import type { ChatEvent } from './events'

/** all: chat and files; chat: the chat only; files: the files only. */
export type RewindMode = 'all' | 'chat' | 'files'
export const REWIND_MODES: readonly RewindMode[] = ['all', 'chat', 'files']

export function isRewindMode(x: unknown): x is RewindMode {
  return typeof x === 'string' && (REWIND_MODES as readonly string[]).includes(x)
}

/**
 * Where one message began: its user event in the transcript (t), the length
 * of the history the model saw before it, counted from the chat's start (h,
 * -1 once a compaction replaced that history), and the file turn it began at
 * (f, null when LocalCode kept no file checkpoints then).
 */
export interface TurnMark { t: number; h: number; f: number | null }

/** One of your messages, to go back to: `turn` counts your messages from 0. */
export interface RewindTarget { turn: number; text: string }

export interface RewindPreview extends RewindTarget {
  /** What going back would do to each file changed since the message (paths as the chat shows them). */
  files: FilePlan[]
  /** Some changes since are too old to restore. */
  incomplete: boolean
  /** File checkpoints exist for this message; false for chats from before rewind, and in a chat without a folder. */
  tracked: boolean
}

export interface RewindResult extends RewindTarget {
  mode: RewindMode
  files: FileOutcome[]
  incomplete: boolean
  tracked: boolean
}

/**
 * What the model should remember of a transcript: the messages and the
 * answers, without the tool steps. Used when the history from before a
 * message is gone (a compaction since, or a chat saved before rewind).
 */
export function historyFromTranscript(transcript: ChatEvent[], limit: number): Message[] {
  const out: Message[] = []
  let answer = ''
  const flush = () => {
    if (answer.trim()) out.push({ role: 'assistant', content: answer.trim() })
    answer = ''
  }
  for (const e of transcript) {
    if (e.kind === 'user') {
      flush()
      out.push({ role: 'user', content: e.from !== undefined ? fromAgent(e.from, e.text) : e.text })
    } else if (e.kind === 'steer') {
      flush()
      out.push({ role: 'user', content: `[User message during task]: ${e.text}` })
    } else if (e.kind === 'text') {
      answer += e.delta
    }
  }
  flush()
  return out.slice(-limit)
}

/** Paths as the chat shows them: relative to its folder. */
export function relativePlans(files: FilePlan[], cwd: string): FilePlan[] {
  return files.map((f) => ({ ...f, path: displayPath(f.path, cwd) }))
}

export function relativeOutcomes(files: FileOutcome[], cwd: string): FileOutcome[] {
  return files.map((f) => ({ ...f, path: displayPath(f.path, cwd) }))
}

const OUTCOME_VERB: Record<FileOutcome['outcome'], string> = {
  restored: 'restored', removed: 'removed ', kept: 'kept    ', unavailable: 'not kept', failed: 'failed  ',
}

/** Lines that say what going back did to the files. */
export function outcomeLines(files: FileOutcome[]): string[] {
  // A file name may hold escape sequences: none reach the terminal.
  return files.map((f) => stripControl(`  ${OUTCOME_VERB[f.outcome]}  ${f.path}${f.error ? `: ${f.error}` : ''}`))
}

/** One sentence about what went back, for the chat. */
export function rewindSummary(r: Pick<RewindResult, 'mode' | 'files' | 'incomplete' | 'tracked'>): string {
  const parts: string[] = []
  if (r.mode !== 'files') parts.push('Rewound the chat.')
  if (r.mode !== 'chat') {
    const n = (o: FileOutcome['outcome']) => r.files.filter((f) => f.outcome === o).length
    const back = n('restored') + n('removed')
    if (!r.tracked) parts.push('No file checkpoints exist for this message.')
    else if (r.files.length === 0) parts.push('No files changed since that message.')
    else parts.push(`${back === 1 ? '1 file' : `${back} files`} went back.`)
    if (n('kept')) parts.push(`Kept ${n('kept') === 1 ? '1 file' : `${n('kept')} files`} you changed since.`)
    if (n('unavailable')) parts.push(`${n('unavailable') === 1 ? '1 file' : `${n('unavailable')} files`} could not be restored (too large, or a folder).`)
    if (n('failed')) parts.push(`${n('failed') === 1 ? '1 file' : `${n('failed')} files`} failed.`)
    if (r.incomplete) parts.push('Some changes were too old to restore.')
  }
  return parts.join(' ')
}
