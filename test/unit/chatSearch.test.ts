// Full text search over every chat (src/core/chatSearch.ts), `_localcode/chats/search`
// (src/acp/search.ts) and the TUI's /search (src/hooks/searchCommand.ts).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes } from './fakeRuntime'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-search-'))
const { searchChats, clearSearchCache, messagesOfTranscript, messagesOfUpdates, snippetOf, plainText, markRanges, searchTerms, foldCase, QUERY_MAX } = await import('../../src/core/chatSearch')
const { saveChat, newChatId, chatsDir, deleteChat } = await import('../../src/core/chatStore')
const { searchLines, markedSnippet, splitMarked, searchCommand, SEARCH_USAGE, HIT_OPEN, HIT_CLOSE } = await import('../../src/hooks/searchCommand')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer, RPC } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
type StoredChat = import('../../src/core/chatStore').StoredChat
type ChatEvent = import('../../src/core/events').ChatEvent

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-search-'))
  clearSearchCache()
})

function chat(over: Partial<StoredChat> & { transcript: ChatEvent[] }): StoredChat {
  const id = over.id ?? newChatId()
  const c: StoredChat = {
    version: 1, id, title: 'A chat', cwd: join(tmpdir(), 'proj'), mode: 'build', kind: 'code', createdAt: 0, updatedAt: 1000,
    history: [], ...over,
  }
  saveChat(c)
  return c
}

function agentChat(id: string, title: string, updates: unknown[], updatedAt = 2000): void {
  const dir = join(process.env.LOCALCODE_HOME!, '.localcode', 'agent-chats')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ version: 1, id, agent: 'claude', title, cwd: join(tmpdir(), 'other'), createdAt: 0, updatedAt, updates }))
}

const chunk = (kind: 'user_message_chunk' | 'agent_message_chunk', text: string) => ({ sessionUpdate: kind, content: { type: 'text', text } })

describe('reading chats', () => {
  it('a transcript: your messages, and the answer pieces joined until a step comes between', () => {
    const t: ChatEvent[] = [
      { kind: 'user', text: 'fix the build' },
      { kind: 'text', delta: 'Looking ' }, { kind: 'thought', delta: 'hmm' }, { kind: 'text', delta: 'at it.' },
      { kind: 'tool_call', id: 't1', tool: 'shell', args: { command: 'npm test' } },
      { kind: 'tool_result', id: 't1', success: true, output: 'SECRET TOOL OUTPUT' },
      { kind: 'text', delta: 'Fixed.' },
      { kind: 'done', stopReason: 'end_turn', response: 'Fixed.' },
    ]
    expect(messagesOfTranscript(t)).toEqual([
      { role: 'user', text: 'fix the build' }, { role: 'assistant', text: 'Looking at it.' }, { role: 'assistant', text: 'Fixed.' },
    ])
  })

  it("another agent's updates: chunks joined, thoughts and tool steps left out", () => {
    const m = messagesOfUpdates([
      chunk('user_message_chunk', 'hello '), chunk('user_message_chunk', 'there'),
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
      chunk('agent_message_chunk', 'Hi!'),
      { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Read file' },
      chunk('agent_message_chunk', 'Done.'),
      { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: '' } },
    ])
    expect(m).toEqual([{ role: 'user', text: 'hello there' }, { role: 'assistant', text: 'Hi!' }, { role: 'assistant', text: 'Done.' }])
  })
})

describe('snippets', () => {
  it('cuts at word ends around the match, one line, with … where text was left out, and marks every word', () => {
    const text = `${'lorem ipsum dolor sit amet '.repeat(6)}we switched to PNPM\nworkspaces last week ${'and then some more words '.repeat(10)}`
    const at = foldCase(text).indexOf('pnpm')
    const s = snippetOf(text, at, 4, ['pnpm', 'workspaces'])
    expect(s.snippet.startsWith('…')).toBe(true)
    expect(s.snippet.endsWith('…')).toBe(true)
    expect(s.snippet).not.toContain('\n')
    expect(s.snippet).toContain('switched to PNPM workspaces last week')
    expect(s.marks.map(([a, b]) => s.snippet.slice(a, b))).toEqual(['PNPM', 'workspaces'])
    // Words are not cut in half.
    expect(s.snippet.slice(1).split(' ')[0]).toMatch(/^(lorem|ipsum|dolor|sit|amet)$/)
  })

  it('merges marks that touch and keeps places right for characters whose lower case is longer', () => {
    expect(markRanges('aaaa', ['aa', 'aaa'])).toEqual([[0, 4]])
    const folded = foldCase('İstanbul and Straße')
    expect(folded).toHaveLength('İstanbul and Straße'.length)
    expect(folded.indexOf('straße')).toBe('İstanbul and Straße'.indexOf('Straße'))
  })

  it('shows Markdown as it reads: no bold or code marks, links as their text', () => {
    const text = '## Plan\n- switch it to **pnpm** with `pnpm install --frozen-lockfile`, see [the docs](https://pnpm.io)\n> my_var and *.ts stay'
    const s = snippetOf(text, text.indexOf('pnpm'), 4, ['pnpm'])
    expect(s.snippet).toBe('Plan switch it to pnpm with pnpm install --frozen-lockfile, see the docs my_var and *.ts stay')
    expect(s.marks).toHaveLength(2)
    expect(plainText('a **b** c')).toBe('a b c')
  })

  it('strips control characters (terminal escapes) from what it shows', () => {
    const s = snippetOf('before \u001b[31mred\u0007 after', 8, 3, ['red'])
    expect(s.snippet).not.toMatch(/[\u0000-\u001f]/)
  })

  it('takes at most a few words of a long query', () => {
    expect(searchTerms('  A a b  ')).toEqual(['a', 'b'])
    expect(searchTerms('w '.repeat(50) + 'x y z 1 2 3 4 5 6 7')).toHaveLength(8)
    expect(searchTerms('x'.repeat(QUERY_MAX + 50))[0]).toHaveLength(QUERY_MAX)
  })
})

describe('searchChats', () => {
  it('finds a word in your messages and in answers, in LocalCode chats and agent chats, newest first', async () => {
    const a = chat({ title: 'Build setup', updatedAt: 100, transcript: [{ kind: 'user', text: 'should we use pnpm here?' }, { kind: 'text', delta: 'Yes.' }] })
    const b = chat({ title: 'Release', updatedAt: 300, transcript: [{ kind: 'user', text: 'ship it' }, { kind: 'text', delta: 'Done, pnpm publish ran.' }] })
    agentChat('a_abcdefghijkl', 'From Claude', [chunk('user_message_chunk', 'and pnpm workspaces?'), chunk('agent_message_chunk', 'They work.')], 200)
    chat({ title: 'Other', transcript: [{ kind: 'user', text: 'nothing to see' }] })
    const r = (await searchChats('PNPM'))!
    expect(r.hits.map((h) => h.id)).toEqual([b.id, 'a_abcdefghijkl', a.id])
    expect(r.searched).toBe(4)
    const [first, agent, last] = r.hits
    expect(first).toMatchObject({ where: 'message', role: 'assistant', kind: 'code', matches: 1 })
    expect(first.snippet.slice(first.marks[0][0], first.marks[0][1])).toBe('pnpm')
    expect(agent).toMatchObject({ agent: 'claude', role: 'user', title: 'From Claude' })
    expect(last.anchor).toContain('pnpm')
    expect(last.nth).toBe(0)
  })

  it('never searches tool output', async () => {
    chat({ transcript: [{ kind: 'user', text: 'run it' }, { kind: 'tool_result', id: 'x', success: true, output: 'zebracorn in the output' }] })
    expect((await searchChats('zebracorn'))!.hits).toEqual([])
  })

  it('needs every word, ranks the title first, then the whole phrase in one message', async () => {
    const words = chat({ title: 'Spread', updatedAt: 900, transcript: [{ kind: 'user', text: 'the cache' }, { kind: 'text', delta: 'is warm' }] })
    const phrase = chat({ title: 'Phrase', updatedAt: 100, transcript: [{ kind: 'user', text: 'is the cache warm now?' }] })
    const title = chat({ title: 'Cache warm up', updatedAt: 50, transcript: [{ kind: 'user', text: 'go' }] })
    chat({ title: 'Half', updatedAt: 999, transcript: [{ kind: 'user', text: 'cache only' }] })
    const r = (await searchChats('cache warm'))!
    expect(r.hits.map((h) => h.id)).toEqual([title.id, phrase.id, words.id])
    expect(r.hits[0]).toMatchObject({ where: 'title' })
    expect(r.hits[1].snippet).toContain('cache warm')
    expect(r.terms).toEqual(['cache', 'warm'])
  })

  it('says which earlier messages hold the same anchor, so the app finds the right one', async () => {
    const c = chat({ transcript: [{ kind: 'user', text: 'deploy now' }, { kind: 'text', delta: 'ok' }, { kind: 'user', text: 'deploy now' }] })
    const r = (await searchChats('deploy'))!
    expect(r.hits[0]).toMatchObject({ id: c.id, anchor: 'deploy now', nth: 0, matches: 2 })
  })

  it('reads a chat file again only when it changed, and forgets deleted chats', async () => {
    const c = chat({ transcript: [{ kind: 'user', text: 'first words' }] })
    expect((await searchChats('first'))!.hits).toHaveLength(1)
    saveChat({ ...c, transcript: [{ kind: 'user', text: 'second words' }], updatedAt: 5000 })
    // A save within the same millisecond keeps the mtime; the size tells the change apart too.
    const file = join(chatsDir(), `${c.id}.json`)
    utimesSync(file, new Date(), new Date(Date.now() + 2000))
    expect((await searchChats('first'))!.hits).toHaveLength(0)
    expect((await searchChats('second'))!.hits).toHaveLength(1)
    deleteChat(c.id)
    expect((await searchChats('second'))!.hits).toHaveLength(0)
  })

  it('trusts an unchanged folder: no look at each file until a save renames one into it', async () => {
    const c = chat({ transcript: [{ kind: 'user', text: 'alpha words' }] })
    const old = new Date(Date.now() - 10_000)
    utimesSync(chatsDir(), old, old)
    expect((await searchChats('alpha'))!.hits).toHaveLength(1)
    // Changed in place, the folder's time put back: the search still has the chat as it was.
    const file = join(chatsDir(), `${c.id}.json`)
    writeFileSync(file, JSON.stringify({ ...c, transcript: [{ kind: 'user', text: 'beta words' }] }))
    utimesSync(chatsDir(), old, old)
    expect((await searchChats('beta'))!.hits).toHaveLength(0)
    // A save (write, then rename into the folder) changes the folder: the search reads it again.
    saveChat({ ...c, transcript: [{ kind: 'user', text: 'gamma words' }], updatedAt: 9000 })
    expect((await searchChats('gamma'))!.hits).toHaveLength(1)
  })

  it('reads only files of the id pattern, in the two folders, and skips broken ones', async () => {
    mkdirSync(chatsDir(), { recursive: true })
    writeFileSync(join(chatsDir(), 'notes.json'), JSON.stringify({ id: 'notes', title: 'secret word', updatedAt: 1, transcript: [] }))
    writeFileSync(join(chatsDir(), 'c_brokenbroken.json'), '{ not json')
    writeFileSync(join(chatsDir(), 'c_aaaaaaaaaaaa.json'), JSON.stringify({ id: 'c_bbbbbbbbbbbb', title: 'secret word', updatedAt: 1, transcript: [] }))
    const r = (await searchChats('secret'))!
    expect(r.hits).toEqual([])
    expect(r.searched).toBe(0)
  })

  it('an empty query finds nothing and reads nothing', async () => {
    chat({ transcript: [{ kind: 'user', text: 'x' }] })
    expect(await searchChats('   ')).toMatchObject({ hits: [], searched: 0 })
  })

  it('stops when its signal aborts, also between slices', async () => {
    for (let i = 0; i < 30; i++) chat({ transcript: [{ kind: 'user', text: `word ${i}` }] })
    const ctl = new AbortController()
    ctl.abort()
    expect(await searchChats('word', { signal: ctl.signal })).toBeNull()
    // A clock that jumps makes every chat its own slice: the abort lands between two of them.
    const later = new AbortController()
    let t = 0
    const run = searchChats('word', { signal: later.signal, now: () => (t += 100) })
    setImmediate(() => later.abort())
    expect(await run).toBeNull()
  })

  it('keeps to the limit and says there is more', async () => {
    for (let i = 0; i < 5; i++) chat({ updatedAt: i, transcript: [{ kind: 'user', text: 'same thing' }] })
    const r = (await searchChats('same', { limit: 3 }))!
    expect(r.hits).toHaveLength(3)
    expect(r.more).toBe(true)
  })

  it('is fast enough for thousands of chats once they are read', async () => {
    mkdirSync(chatsDir(), { recursive: true })
    const filler = 'We talked about the build, the tests and the release notes for a while. '.repeat(20)
    for (let i = 0; i < 2000; i++) {
      const id = `c_${String(i).padStart(12, '0')}`
      const text = i === 1234 ? `${filler} the needle is here` : filler
      writeFileSync(join(chatsDir(), `${id}.json`), JSON.stringify({
        version: 1, id, title: `Chat ${i}`, cwd: '/p', mode: 'build', kind: 'code', createdAt: 0, updatedAt: i, history: [],
        transcript: [{ kind: 'user', text: 'question' }, { kind: 'text', delta: text }],
      }))
    }
    const cold = performance.now()
    expect((await searchChats('needle'))!.hits.map((h) => h.id)).toEqual(['c_000000001234'])
    const coldMs = performance.now() - cold
    const warm = performance.now()
    expect((await searchChats('needle'))!.hits).toHaveLength(1)
    const warmMs = performance.now() - warm
    expect(warmMs).toBeLessThan(Math.max(400, coldMs))
  }, 60_000)
})

describe('/search in the TUI', () => {
  it('lists each chat as a knot with its place, the found words marked', async () => {
    chat({ title: 'Build setup', kind: 'code', cwd: join(tmpdir(), 'myproj'), transcript: [{ kind: 'user', text: 'use pnpm please' }] })
    const r = await searchCommand(' pnpm ', 100)
    expect(r.ok).toBe(true)
    const lines = (r as { lines: string[] }).lines
    expect(lines[0]).toBe('**Search  "pnpm"  1 chat**')
    expect(lines[2]).toMatch(/^ {2}■ Build setup {2}myproj · /)
    expect(lines[3]).toBe(`  │ you    use ${HIT_OPEN}pnpm${HIT_CLOSE} please`)
    expect(splitMarked(lines[3].slice(11))).toEqual([{ text: 'use ', hit: false }, { text: 'pnpm', hit: true }, { text: ' please', hit: false }])
  })

  it('says how to use it, and what it searched when nothing matched', async () => {
    expect(await searchCommand('  ', 80)).toEqual({ ok: false, error: SEARCH_USAGE })
    chat({ transcript: [{ kind: 'user', text: 'x' }] })
    const r = await searchCommand('nothinghere', 80)
    expect((r as { lines: string[] }).lines.join('\n')).toContain('Searched 1 chat')
  })

  it('cuts a long snippet with its marks intact, and drops marks a snippet might carry', () => {
    const h = { snippet: `a ${HIT_OPEN}b c ${'x'.repeat(40)} target`, marks: [[2, 3], [48, 54]] as Array<[number, number]> }
    const out = markedSnippet(h, 20)
    expect(out.endsWith('…')).toBe(true)
    expect(out).not.toContain(`${HIT_OPEN}${HIT_OPEN}`)
    const lines = searchLines({ query: 'q', terms: ['q'], searched: 1, more: false, hits: [] }, 80)
    expect(lines[0]).toBe('**Search  "q"**')
  })
})

describe('_localcode/chats/search', () => {
  const servers: Array<{ shutdown(): void }> = []
  afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

  function setup() {
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    const server = startAcpServer(toServer, toClient, {
      createSession: (o) => {
        const fakes = fakeRuntimes({ steps: [['token', 'the answer mentions kiwifruit']], done: { response: 'the answer mentions kiwifruit' } })
        return new ChatSession({ ...o, createRuntime: fakes.create, compactor: null })
      },
    })
    servers.push(server)
    return new RpcPeer(toClient, toServer)
  }

  it('finds what a live chat said before it was saved', async () => {
    const client = setup()
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'tell me about fruit' }] })
    const r: any = await client.request('_localcode/chats/search', { query: 'kiwifruit' })
    expect(r.hits.map((h: any) => h.id)).toEqual([s.sessionId])
    expect(r.hits[0]).toMatchObject({ role: 'assistant', where: 'message' })
  })

  it('a newer search stops the one before it', async () => {
    const client = setup()
    for (let i = 0; i < 400; i++) chat({ transcript: [{ kind: 'user', text: `apple ${i} ${'x '.repeat(2000)}` }] })
    // A fast machine searches all 400 chats in one slice, before the second request is even read:
    // a clock that runs fast makes the search hand back control after every chat, on any machine.
    let t = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (t += 50))
    const first = client.request('_localcode/chats/search', { query: 'apple' })
    const second = client.request('_localcode/chats/search', { query: 'apple 7' })
    const [a, b]: any[] = await Promise.all([first, second]).finally(() => clock.mockRestore())
    expect(a).toEqual({ query: 'apple', cancelled: true })
    expect(b.hits.length).toBeGreaterThan(0)
    expect(await client.request('_localcode/chats/search/cancel', {})).toEqual({})
  }, 60_000)

  it('refuses a missing or too long query and a bad limit', async () => {
    const client = setup()
    await expect(client.request('_localcode/chats/search', {})).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    await expect(client.request('_localcode/chats/search', { query: 'x'.repeat(QUERY_MAX + 1) })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    await expect(client.request('_localcode/chats/search', { query: 'x', limit: 0 })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
    await expect(client.request('_localcode/chats/search', { query: 'x', limit: 1.5 })).rejects.toMatchObject({ code: RPC.INVALID_PARAMS })
  })
})

afterEach(() => {
  try { rmSync(process.env.LOCALCODE_HOME!, { recursive: true, force: true }) } catch { /* a file may still be open on Windows */ }
})
