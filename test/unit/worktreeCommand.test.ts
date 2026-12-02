import { describe, it, expect } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-wt-cmd-'))
const { worktreeCommand, exitNote } = await import('../../src/hooks/worktreeCommand')
const { ConfigManager } = await import('../../src/config/ConfigManager')

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-wt-cmd-repo-'))
  git(dir, 'init', '-q', '-b', 'main')
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(dir, 'config', k, v)
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}

// Links resolved: on macOS the temp folder /var is /private/var, which git reports.
const { canonical: canonicalPath } = await import('../../src/agent/worktree')
const same = (a: string, b: string) => canonicalPath(a).toLowerCase() === canonicalPath(b).toLowerCase()

/** A TUI session as the command sees it; `answers` are the yes or no cards in order. */
function session(cwd: string, answers: boolean[] = [], running = false) {
  const out: Array<{ title: string; text: string }> = []
  const errors: string[] = []
  const asked: string[] = []
  const infos: Array<{ title: string; lines: string[] }> = []
  const ctx = {
    cwd, title: 'Fix the parser', running,
    say: (title: string, lines: string[]) => { out.push({ title, text: lines.join('\n') }) },
    error: (t: string) => { errors.push(t) },
    info: (title: string, lines: string[]) => { infos.push({ title, lines }) },
    moveTo: (dir: string) => { ctx.cwd = dir },
    ask: async (q: string) => { asked.push(q); return answers.shift() ?? false },
  }
  return { ctx, out, errors, asked, infos }
}

describe('/worktree', () => {
  it('starts a branch, shows it, merges after a yes and discards after a yes', async () => {
    const r = repo()
    const t = session(r, [false, true, true])
    await worktreeCommand('', t.ctx)
    expect(t.errors).toEqual([])
    expect(t.out[0].title).toBe('worktree localcode/fix-parser')
    const wtCwd = t.ctx.cwd
    expect(same(wtCwd, r)).toBe(false)
    expect(exitNote()).toContain('localcode/fix-parser')

    await worktreeCommand('', t.ctx)
    expect(t.out[1].text).toContain('Branch localcode/fix-parser, from main.')
    expect(t.out[1].text).toContain('No changes yet.')

    writeFileSync(join(wtCwd, 'a.txt'), 'two\n')
    await worktreeCommand(' review', t.ctx)
    expect(t.infos[0].lines.join('\n')).toContain('+two')

    // The first card is answered no: nothing happens.
    await worktreeCommand('merge', t.ctx)
    expect(t.asked[0]).toContain('Merge localcode/fix-parser into main')
    expect(t.out.at(-1)!.text).toContain('Nothing merged.')
    expect(readFileSync(join(r, 'a.txt'), 'utf-8')).toBe('one\n')

    await worktreeCommand('merge', t.ctx)
    expect(t.out.at(-1)!.text).toContain('Merged localcode/fix-parser into main.')
    expect(readFileSync(join(r, 'a.txt'), 'utf-8')).toBe('two\n')

    // Trust given inside the worktree goes with it.
    ConfigManager.getInstance().trustPath(wtCwd)
    await worktreeCommand('discard', t.ctx)
    expect(t.asked[2]).toContain('Delete branch localcode/fix-parser')
    expect(same(t.ctx.cwd, r)).toBe(true)
    expect(existsSync(wtCwd)).toBe(false)
    expect(git(r, 'branch', '--list', 'localcode/*')).toBe('')
    expect(ConfigManager.getInstance().isTrusted(wtCwd)).toBe(false)
    expect(exitNote()).toBeNull()
  }, 30_000)

  it('deletes nothing without a yes, and keep keeps the branch', async () => {
    const r = repo()
    const t = session(r, [false])
    await worktreeCommand('new my branch', t.ctx)
    expect(t.out[0].title).toBe('worktree localcode/branch')
    writeFileSync(join(t.ctx.cwd, 'b.txt'), 'b\n')
    const wtCwd = t.ctx.cwd
    await worktreeCommand('discard', t.ctx)
    expect(t.asked[0]).toContain('Its changes are lost')
    expect(t.out.at(-1)!.text).toContain('Nothing deleted.')
    expect(existsSync(join(wtCwd, 'b.txt'))).toBe(true)

    await worktreeCommand('keep', t.ctx)
    expect(same(t.ctx.cwd, r)).toBe(true)
    expect(git(r, 'show', 'localcode/branch:b.txt')).toBe('b')
    await worktreeCommand('list', t.ctx)
    expect(t.out.at(-1)!.text).toContain('no branches with a folder')
  }, 30_000)

  it('explains what it cannot do', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'lc-wt-cmd-plain-'))
    const t = session(plain)
    await worktreeCommand('', t.ctx)
    expect(t.errors).toEqual(['This folder is not a git repository.'])
    await worktreeCommand('merge', t.ctx)
    expect(t.out.at(-1)!.text).toContain('not on a separate branch')
    await worktreeCommand('bogus', t.ctx)
    expect(t.errors.at(-1)).toMatch(/^Usage: \/worktree/)

    const busy = session(repo(), [], true)
    await worktreeCommand('', busy.ctx)
    expect(busy.errors).toEqual(['Wait until the turn ends.'])
  })
})
