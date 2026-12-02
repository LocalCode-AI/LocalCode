// The TUI's /search over every chat and its notes for every project
// ("# !note", /remember --global), end to end. Needs `npm run build` first.

import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, makeHome } from './harness'

const sessions: Session[] = []
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
})

async function start(opts: ConstructorParameters<typeof Session>[0]) {
  const s = new Session(opts)
  sessions.push(s)
  await s.until((t) => /Ask anything/.test(t))
  await s.wait(300)
  return s
}

describe('search and memory in the TUI', () => {
  it('"# !note" and /remember --global add notes for every project, outside the project', async () => {
    const home = makeHome()
    const cwd = mkdtempSync(join(tmpdir(), 'lc-tui-gmem-'))
    const s = await start({ home, cwd })
    await s.type('# !answer in German')
    s.key(KEY.enter)
    await s.until((t) => /noted\s+for every project/.test(t) && /answer in German/.test(t), 10000)
    await s.type('/remember --global keep answers short')
    s.key(KEY.enter)
    await s.until((t) => /keep answers short/.test(t), 10000)
    expect(readFileSync(join(home, '.localcode', 'LOCALCODE.md'), 'utf8')).toBe('# Your preferences for LocalCode\n\n- answer in German\n- keep answers short\n')
    // /rules shows them with the project's.
    await s.type('/rules')
    s.key(KEY.enter)
    await s.until((t) => /~\/\.localcode\/LOCALCODE\.md/.test(t) && /Your preferences \(all projects\)/.test(t), 10000)
  }, 30000)

  it('/search lists the chats that have the words, with the place lit up', async () => {
    const home = makeHome()
    const chats = join(home, '.localcode', 'chats')
    mkdirSync(chats, { recursive: true })
    const id = 'c_aaaaaaaaaaaa'
    writeFileSync(join(chats, `${id}.json`), JSON.stringify({
      version: 1, id, title: 'Build setup', cwd: join(tmpdir(), 'myproj'), mode: 'build', kind: 'code', createdAt: 0, updatedAt: Date.now(), history: [],
      transcript: [{ kind: 'user', text: 'should we move to pnpm workspaces?' }, { kind: 'text', delta: 'Yes, it is faster.' }],
    }))
    const s = await start({ home })
    await s.type('/search pnpm')
    s.key(KEY.enter)
    await s.until((t) => /Search {2}"pnpm" {2}1 chat/.test(t) && /■ Build setup/.test(t) && /move to pnpm workspaces/.test(t), 10000)
  }, 30000)
})
