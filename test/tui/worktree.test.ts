// /worktree and --worktree in the real TUI, in a throwaway git repository.
// Needs `npm run build` first (`npm run test:tui`).

import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Session, KEY, ROOT } from './harness'

const sessions: Session[] = []
afterEach(async () => { await Promise.all(sessions.splice(0).map((s) => s.quit())) })

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-tui-wt-'))
  git(dir, 'init', '-q', '-b', 'main')
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) git(dir, 'config', k, v)
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}

async function start(opts: ConstructorParameters<typeof Session>[0]) {
  const s = new Session(opts)
  sessions.push(s)
  await s.until((t) => /Ask anything/.test(t))
  await s.wait(300)
  return s
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('tui: worktree', () => {
  it('/worktree starts a branch, and discard deletes it after a yes', async () => {
    const r = repo()
    const s = await start({ cwd: r })
    await s.type('/worktree')
    s.key(KEY.enter)
    await s.until((t) => /Working on branch localcode\/chat/.test(t), 15000)
    expect(git(r, 'branch', '--list', 'localcode/*')).toContain('localcode/chat')
    // The user's folder stays on its branch.
    expect(git(r, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')

    await s.type('/worktree discard')
    s.key(KEY.enter)
    await s.until((t) => /Delete branch localcode\/chat and its folder\?/.test(t), 10000)
    // The card ignores keys for a moment after it opens.
    await s.wait(600)
    await s.type('y')
    await s.until((t) => /Deleted branch localcode\/chat and its folder\./.test(t), 15000)
    expect(git(r, 'branch', '--list', 'localcode/*')).toBe('')
  }, 45000)

  it('--worktree starts on a new branch, and outside a repository says why', async () => {
    const r = repo()
    const s = await start({ cwd: r, args: ['--worktree'] })
    await s.until((t) => /localcode\/chat/.test(t), 10000)
    expect(git(r, 'branch', '--list', 'localcode/*')).toContain('localcode/chat')

    const plain = mkdtempSync(join(tmpdir(), 'lc-tui-wt-plain-'))
    const out = (() => {
      try {
        execFileSync(process.execPath, [join(ROOT, 'dist', 'localcode.js'), '--worktree'], {
          cwd: plain, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, LOCALCODE_HOME: mkdtempSync(join(tmpdir(), 'lc-tui-wt-home-')) },
        })
        return ''
      } catch (e: any) {
        return String(e.stderr) + ` exit ${e.status}`
      }
    })()
    expect(out).toContain('This folder is not a git repository.')
    expect(out).toContain('exit 1')
  }, 45000)
})
