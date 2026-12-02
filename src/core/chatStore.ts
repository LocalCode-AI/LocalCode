import * as fs from 'fs'
import * as path from 'path'
import { randomBytes } from 'crypto'
import type { Message } from '../shared/types'
import { localcodeHome } from '../shared/home'
import type { ChatEvent, ChatMode } from './events'
import type { TurnMark } from './rewind'
import { fileHistory } from '../agent/fileHistory'

export type { ChatMode }

/** A code chat works in a project folder with tools; a chat answers questions and has no folder. */
export type ChatKind = 'code' | 'chat'

export interface StoredChat {
  version: 1
  id: string
  title: string
  /** The project folder; '' for a chat, whose scratch folder is never saved. */
  cwd: string
  mode: ChatMode
  /** Files from before chats have none: loadChat makes them code chats. */
  kind: ChatKind
  createdAt: number
  updatedAt: number
  history: Message[]
  transcript: ChatEvent[]
  /** Where each user message began, for rewind; chats from before rewind have none. */
  turns?: TurnMark[]
  /** History messages dropped from the front, so the marks' positions stay right. */
  historyBase?: number
  /** The chat's own thinking setting; none: the default from the config. */
  thinking?: import('../llm/thinking').ThinkingSetting
  /** The chat's goal (/goal); one saved active comes back paused. */
  goal?: import('./goal').StoredGoal
}

export interface ChatSummary { id: string; title: string; cwd: string; mode: ChatMode; kind: ChatKind; updatedAt: number }

const ID_RE = /^c_[a-z0-9]{12}$/

export function chatsDir(): string {
  return path.join(localcodeHome(), 'chats')
}

export function newChatId(): string {
  const bytes = randomBytes(12)
  let s = ''
  for (const b of bytes) s += (b % 36).toString(36)
  return 'c_' + s
}

function fileFor(id: string): string | null {
  return ID_RE.test(id) ? path.join(chatsDir(), id + '.json') : null
}

export function saveChat(chat: StoredChat): void {
  const file = fileFor(chat.id)
  if (!file) throw new Error(`Invalid chat id: ${chat.id}`)
  fs.mkdirSync(chatsDir(), { recursive: true })
  // Write then rename so a crash never leaves a half-written chat.
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(chat), 'utf-8')
  fs.renameSync(tmp, file)
  summaries.delete(file)
}

const MODES: readonly string[] = ['build', 'plan', 'debug']

function isValid(c: unknown, id: string): c is StoredChat {
  const o = c as StoredChat | null
  if (!o || typeof o !== 'object') return false
  // An unknown kind (a newer file) is not taken for a code chat with tools.
  if (o.kind !== undefined && o.kind !== 'code' && o.kind !== 'chat') return false
  return o.version === 1 && o.id === id
    && Array.isArray(o.history) && Array.isArray(o.transcript)
    && typeof o.title === 'string' && typeof o.updatedAt === 'number'
    && MODES.includes(o.mode) && typeof o.cwd === 'string' && (o.kind === 'chat' || o.cwd !== '')
}

export function loadChat(id: string): StoredChat | null {
  const file = fileFor(id)
  if (!file) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return isValid(parsed, id) ? { ...parsed, kind: parsed.kind ?? 'code' } : null
  } catch {
    return null
  }
}

/**
 * Summaries by chat file, valid while the file keeps its mtime and size: a
 * list only parses the chats that changed since the last one (null: unreadable).
 */
const summaries = new Map<string, { mtimeMs: number; size: number; summary: ChatSummary | null }>()

function summaryOf(id: string, file: string): ChatSummary | null {
  let st: fs.Stats
  try { st = fs.statSync(file) } catch { summaries.delete(file); return null }
  const hit = summaries.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.summary
  const c = loadChat(id)
  const summary = c ? { id: c.id, title: c.title, cwd: c.cwd, mode: c.mode, kind: c.kind, updatedAt: c.updatedAt } : null
  summaries.set(file, { mtimeMs: st.mtimeMs, size: st.size, summary })
  return summary
}

export function listChats(): ChatSummary[] {
  let names: string[]
  try { names = fs.readdirSync(chatsDir()) } catch { return [] }
  const out: ChatSummary[] = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const id = n.slice(0, -5)
    const file = fileFor(id)
    const s = file ? summaryOf(id, file) : null
    if (s) out.push({ ...s })
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function deleteChat(id: string): boolean {
  const file = fileFor(id)
  if (!file) return false
  summaries.delete(file)
  // The chat's file checkpoints (rewind) go with it.
  fileHistory.drop(id)
  try { fs.unlinkSync(file); return true } catch { return false }
}

export function renameChat(id: string, title: string): boolean {
  const c = loadChat(id)
  if (!c) return false
  saveChat({ ...c, title })
  return true
}
