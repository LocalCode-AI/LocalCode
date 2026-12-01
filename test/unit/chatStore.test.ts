import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  chatsDir, newChatId, saveChat, loadChat, listChats, deleteChat, renameChat, type StoredChat,
} from '../../src/core/chatStore'

function make(id: string, updatedAt: number): StoredChat {
  return {
    version: 1, id, title: 'hello', cwd: '/tmp', mode: 'build', kind: 'code', createdAt: 0, updatedAt,
    history: [{ role: 'user', content: 'hi' } as StoredChat['history'][number]],
    transcript: [{ kind: 'user', text: 'hi' }],
  }
}

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-chats-'))
})

describe('chatStore', () => {
  it('generates well-formed ids', () => {
    expect(newChatId()).toMatch(/^c_[a-z0-9]{12}$/)
  })

  it('saves and loads a chat', () => {
    const c = make(newChatId(), 5)
    saveChat(c)
    expect(loadChat(c.id)).toEqual(c)
  })

  it('lists newest first', () => {
    const a = make(newChatId(), 1)
    const b = make(newChatId(), 2)
    saveChat(a); saveChat(b)
    expect(listChats().map(s => s.id)).toEqual([b.id, a.id])
  })

  it('skips corrupt files', () => {
    const c = make(newChatId(), 1)
    saveChat(c)
    mkdirSync(chatsDir(), { recursive: true })
    writeFileSync(join(chatsDir(), 'c_aaaaaaaaaaaa.json'), '{oops')
    expect(listChats().map(s => s.id)).toEqual([c.id])
  })

  it('lists from cached summaries and re-reads only changed files', () => {
    const c = make(newChatId(), 1)
    saveChat(c)
    const file = join(chatsDir(), `${c.id}.json`)
    // A whole-second mtime, so setting it again restores it exactly.
    utimesSync(file, 1_000_000, 1_000_000)
    expect(listChats().map((s) => s.title)).toEqual(['hello'])
    // Same size and mtime: the summary is not parsed again.
    writeFileSync(file, '#'.repeat(statSync(file).size))
    utimesSync(file, 1_000_000, 1_000_000)
    expect(listChats().map((s) => s.title)).toEqual(['hello'])
    // A changed file is read again, a broken one skipped, a fixed one back.
    writeFileSync(file, '{oops')
    expect(listChats()).toEqual([])
    saveChat({ ...c, title: 'renamed' })
    expect(listChats().map((s) => s.title)).toEqual(['renamed'])
    deleteChat(c.id)
    expect(listChats()).toEqual([])
  })

  it('rejects chats with a bad mode or cwd', () => {
    for (const bad of [{ mode: 'yolo' }, { cwd: '' }, { cwd: 3 }]) {
      const c = { ...make(newChatId(), 1), ...bad } as unknown as StoredChat
      saveChat(c)
      expect(loadChat(c.id)).toBeNull()
    }
    expect(listChats()).toEqual([])
  })

  it('rejects bad ids', () => {
    expect(loadChat('../../x')).toBeNull()
    expect(deleteChat('x')).toBe(false)
    expect(renameChat('x', 'y')).toBe(false)
  })

  it('renames', () => {
    const c = make(newChatId(), 1)
    saveChat(c)
    expect(renameChat(c.id, 'New')).toBe(true)
    expect(loadChat(c.id)!.title).toBe('New')
  })

  it('deletes', () => {
    const c = make(newChatId(), 1)
    saveChat(c)
    expect(deleteChat(c.id)).toBe(true)
    expect(loadChat(c.id)).toBeNull()
  })
})
