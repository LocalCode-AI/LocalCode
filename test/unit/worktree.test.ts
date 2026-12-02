import { describe, it, expect, beforeAll, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-wt-home-'))
const wt = await import('../../src/agent/worktree')
// Real git runs in every test; under a loaded machine 5 s is not always enough.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 })

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** A repository with one commit on main and a file a.txt. */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-wt-repo-'))
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'commit.gpgsign', 'false')
  git(dir, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'b.txt'), 'bee\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}

// Links resolved: on macOS the temp folder /var is /private/var, which git reports.
const { canonical: canonicalPath } = await import('../../src/agent/worktree')
const same = (a: string, b: string) => canonicalPath(a).toLowerCase() === canonicalPath(b).toLowerCase()

describe('worktree names', () => {
  it('makes short, safe branch names', () => {
    expect(wt.slugify('Fix the login bug in auth.ts please now')).toBe('fix-login-bug-auth')
    expect(wt.slugify('--upload-pack=evil; rm -rf /')).toBe('upload-pack-evil-rm')
    expect(wt.slugify('../../etc/passwd')).toBe('etc-passwd')
    expect(wt.slugify('Ärger mit Übergrößen')).toBe('arger-mit-ubergro-en')
    expect(wt.slugify('日本語')).toBe('')
    expect(wt.slugify('a'.repeat(80))).toHaveLength(32)
  })

  it('writes a one line commit message', () => {
    expect(wt.commitMessage('Fix\nthe\x1b[31m bug')).toBe('LocalCode: Fix the [31m bug')
    expect(wt.commitMessage('')).toBe('LocalCode: changes from a chat')
  })
})

describe('worktree availability', () => {
  it('needs a git repository with a commit on a branch', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'lc-wt-plain-'))
    expect(await wt.availability(plain)).toEqual({ ok: false, reason: 'This folder is not a git repository.' })

    const empty = mkdtempSync(join(tmpdir(), 'lc-wt-empty-'))
    git(empty, 'init', '-q')
    expect(await wt.availability(empty)).toEqual({ ok: false, reason: 'The repository has no commits yet.' })

    const detached = repo()
    git(detached, 'checkout', '-q', '--detach')
    expect((await wt.availability(detached)).ok).toBe(false)

    const r = repo()
    const a = await wt.availability(join(r, 'src'))
    expect(a.ok && a.base).toBe('main')
    expect(a.ok && same(a.repo, r)).toBe(true)
  })

  it('creates nothing outside a repository', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'lc-wt-plain-'))
    await expect(wt.createWorktree(plain, 'x')).rejects.toThrow('not a git repository')
  })
})

describe('worktree lifecycle', () => {
  let r: string
  beforeAll(() => { r = repo() })

  it('creates a branch and a folder outside the repository', async () => {
    const { info, cwd } = await wt.createWorktree(join(r, 'src'), 'Fix the bug')
    expect(info.branch).toBe('localcode/fix-bug')
    expect(info.base).toBe('main')
    expect(wt.isInside(info.path, wt.worktreesRoot())).toBe(true)
    expect(wt.isInside(info.path, r)).toBe(false)
    // The chat's subfolder carries over.
    expect(same(cwd, join(info.path, 'src'))).toBe(true)
    expect(readFileSync(join(cwd, 'b.txt'), 'utf-8')).toBe('bee\n')
    expect(git(info.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('localcode/fix-bug')
    // The user's folder is untouched: same branch, nothing new.
    expect(git(r, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(git(r, 'status', '--porcelain')).toBe('')
    // Found again from any folder inside it, and mapped back.
    expect(wt.findWorktree(cwd)?.id).toBe(info.id)
    expect(same(wt.projectDir(info, cwd), join(r, 'src'))).toBe(true)
    expect(wt.listWorktrees(r).map((w) => w.id)).toContain(info.id)
    expect((await wt.availability(cwd)).ok).toBe(false)

    // A second one with the same name gets its own branch.
    const second = await wt.createWorktree(r, 'Fix the bug')
    expect(second.info.branch).toBe('localcode/fix-bug-2')
    await wt.discardWorktree(second.info)
    await wt.discardWorktree(info)
  })

  it('reviews committed, changed, new and deleted files without touching the index', async () => {
    const { info } = await wt.createWorktree(r, 'review')
    writeFileSync(join(info.path, 'a.txt'), 'one\nTWO\nthree\n')
    git(info.path, 'commit', '-q', '-am', 'change a')
    writeFileSync(join(info.path, 'new.txt'), 'fresh\n')
    unlinkSync(join(info.path, 'src', 'b.txt'))
    const before = git(info.path, 'status', '--porcelain')

    const rev = await wt.reviewWorktree(info)
    const byPath = Object.fromEntries(rev.files.map((f) => [f.path, f]))
    expect(byPath['a.txt']).toMatchObject({ status: 'modified', added: 1, removed: 1 })
    expect(byPath['new.txt']).toMatchObject({ status: 'added', added: 1, removed: 0 })
    expect(byPath['src/b.txt']).toMatchObject({ status: 'deleted', removed: 1 })
    expect(rev.diff).toContain('+TWO')
    expect(rev.diff).toContain('+fresh')
    expect(rev.truncated).toBe(false)
    // The worktree's own index and files are as they were.
    expect(git(info.path, 'status', '--porcelain')).toBe(before)

    const st = await wt.worktreeStatus(info)
    expect(st).toEqual({ exists: true, changed: 2, ahead: 1 })
    await wt.discardWorktree(info)
  })

  it('merges without conflicts, committing what was not committed', async () => {
    const r2 = repo()
    const { info } = await wt.createWorktree(r2, 'merge me')
    writeFileSync(join(info.path, 'a.txt'), 'one\ntwo\nthree\nfour\n')
    writeFileSync(join(info.path, 'added.txt'), 'new file\n')
    // main moved on in a file the branch did not touch.
    writeFileSync(join(r2, 'src', 'b.txt'), 'bee\nsting\n')
    git(r2, 'commit', '-q', '-am', 'main moves')

    const res = await wt.mergeWorktree(info, 'Merge me')
    expect(res).toEqual({ merged: true, message: 'Merged localcode/merge into main.' })
    expect(readFileSync(join(r2, 'a.txt'), 'utf-8')).toBe('one\ntwo\nthree\nfour\n')
    expect(readFileSync(join(r2, 'added.txt'), 'utf-8')).toBe('new file\n')
    expect(git(r2, 'log', '--format=%s', '-3')).toContain('LocalCode: Merge me')
    // Nothing more to merge, and the branch and folder are still there.
    const again = await wt.mergeWorktree(info)
    expect(again.merged).toBe(false)
    expect(again.merged === false && again.nothing).toBe(true)
    expect(existsSync(info.path)).toBe(true)
    await wt.discardWorktree(info)
  })

  it('stops on a conflict and leaves the folder as it was', async () => {
    const r3 = repo()
    const { info } = await wt.createWorktree(r3, 'conflict')
    writeFileSync(join(info.path, 'a.txt'), 'one\nBRANCH\nthree\n')
    writeFileSync(join(r3, 'a.txt'), 'one\nMAIN\nthree\n')
    git(r3, 'commit', '-q', '-am', 'main changes a')
    const head = git(r3, 'rev-parse', 'HEAD')

    const res = await wt.mergeWorktree(info, 'conflict')
    expect(res.merged).toBe(false)
    expect(res.merged === false && res.conflicts).toEqual(['a.txt'])
    expect(res.message).toContain('Nothing was merged')
    expect(git(r3, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(r3, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(r3, 'a.txt'), 'utf-8')).toBe('one\nMAIN\nthree\n')
    await wt.discardWorktree(info)
  })

  it('refuses to merge while the folder is on another branch', async () => {
    const r4 = repo()
    const { info } = await wt.createWorktree(r4, 'elsewhere')
    writeFileSync(join(info.path, 'a.txt'), 'changed\n')
    git(r4, 'checkout', '-q', '-b', 'other')
    await expect(wt.mergeWorktree(info)).rejects.toThrow('Switch it back to main')
    expect(git(r4, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('other')
    await wt.discardWorktree(info)
  })

  it('keeps the branch with every change and removes only the folder', async () => {
    const r5 = repo()
    const { info } = await wt.createWorktree(r5, 'keep')
    writeFileSync(join(info.path, 'kept.txt'), 'keep me\n')
    await wt.keepWorktree(info, 'Keep this')
    expect(existsSync(join(wt.worktreesRoot(), info.id))).toBe(false)
    expect(git(r5, 'show', 'localcode/keep:kept.txt')).toBe('keep me')
    expect(wt.listWorktrees(r5)).toEqual([])
    expect(git(r5, 'status', '--porcelain')).toBe('')
  })

  it('discards the folder and the branch, and nothing of the user', async () => {
    const r6 = repo()
    git(r6, 'branch', 'mine')
    const { info } = await wt.createWorktree(r6, 'throw away')
    writeFileSync(join(info.path, 'a.txt'), 'gone\n')
    await wt.discardWorktree(info)
    expect(existsSync(join(wt.worktreesRoot(), info.id))).toBe(false)
    expect(git(r6, 'branch', '--list', 'localcode/*')).toBe('')
    expect(git(r6, 'branch', '--list', 'mine')).toContain('mine')
    expect(readFileSync(join(r6, 'a.txt'), 'utf-8')).toBe('one\ntwo\nthree\n')
  })

  it('ignores a worktree.json that points elsewhere', async () => {
    const r7 = repo()
    const { info } = await wt.createWorktree(r7, 'tamper')
    const meta = join(wt.worktreesRoot(), info.id, 'worktree.json')
    const good = readFileSync(meta, 'utf-8')
    writeFileSync(meta, JSON.stringify({ ...info, path: r7 }))
    expect(wt.findWorktree(info.path)).toBeNull()
    writeFileSync(meta, JSON.stringify({ ...info, branch: 'main' }))
    expect(wt.findWorktree(info.path)).toBeNull()
    writeFileSync(meta, JSON.stringify({ ...info, branch: 'localcode/../main' }))
    expect(wt.findWorktree(info.path)).toBeNull()
    writeFileSync(meta, good)
    expect(wt.findWorktree(info.path)?.id).toBe(info.id)
    // A folder outside the root is never one of ours.
    expect(wt.findWorktree(r7)).toBeNull()
    await wt.discardWorktree(info)
  })
})

// macOS keeps its temp folder at /var, a link to /private/var, and git names the real path: a chat
// whose folder is reached through a link must still map onto its worktree, subfolder and all.
describe('a repository reached through a linked folder', () => {
  it('starts its worktree in the matching subfolder and finds it again', async () => {
    const r = repo()
    const link = join(mkdtempSync(join(tmpdir(), 'lc-wt-link-')), 'project')
    symlinkSync(r, link, process.platform === 'win32' ? 'junction' : 'dir')
    const a = await wt.availability(join(link, 'src'))
    expect(a.ok).toBe(true)
    const { info, cwd } = await wt.createWorktree(join(link, 'src'), 'Linked folder')
    expect(same(cwd, join(info.path, 'src'))).toBe(true)
    expect(readFileSync(join(cwd, 'b.txt'), 'utf-8')).toBe('bee\n')
    expect(wt.isInside(join(link, 'src'), info.repo)).toBe(true)
    expect(same(wt.projectDir(info, cwd), join(r, 'src'))).toBe(true)
    expect(wt.findWorktree(cwd)?.id).toBe(info.id)
    expect(wt.listWorktrees(link).map((w) => w.id)).toContain(info.id)
  })
})
