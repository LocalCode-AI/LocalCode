// A chat on a branch of its own: a git worktree with a new branch
// `localcode/<name>`, so the agent's changes stay out of the user's folder
// until the user merges them.
//
// Where: ~/.localcode/worktrees/<id>/<repo name>/, outside the repository.
// Inside it (.localcode/worktrees) the copy would show up in the user's
// `git status`, in search results, in file watchers and in builds and tests
// that walk the folder. Next to the working copy lies worktree.json, which
// says which repository and branch it belongs to.
//
// Safety: git runs with argument lists, never through a shell; branch names
// are made from [a-z0-9-] only; nothing is deleted but our own folder under
// the worktrees root and our own `localcode/` branch. Nothing merges, pushes
// or deletes by itself: each of those is an action the user asked for.

import { execFile } from 'child_process'
import { randomBytes } from 'crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'
import { localcodeHome } from '../shared/home'
import { isBranchName } from './tools/git'

export const BRANCH_PREFIX = 'localcode/'

export interface WorktreeInfo {
  /** Its folder under the worktrees root: `<name>-<random>`. */
  id: string
  /** The repository's folder the chat came from (the git top level). */
  repo: string
  /** The worktree's top level, under the worktrees root. */
  path: string
  /** `localcode/<name>`. */
  branch: string
  /** The branch it started from, which "merge" merges into. */
  base: string
  /** The commit it started from. */
  baseCommit: string
  createdAt: number
}

export interface WorktreeStatus {
  /** The worktree folder is still there. */
  exists: boolean
  /** Files changed in the worktree and not committed yet. */
  changed: number
  /** Commits on the branch that the base branch does not have; null when git could not tell. */
  ahead: number | null
}

export interface ReviewFile {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  added: number
  removed: number
}

export interface Review {
  branch: string
  base: string
  files: ReviewFile[]
  /** The unified diff, cut at REVIEW_DIFF_MAX characters. */
  diff: string
  truncated: boolean
}

export type MergeResult =
  | { merged: true; message: string }
  | { merged: false; message: string; conflicts: string[]; nothing?: true }

/** The user-facing reason an action could not run. */
export class WorktreeError extends Error {}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,48}$/
const SLUG_MAX = 32
const SLUG_WORDS = 4
const REVIEW_DIFF_MAX = 400_000
const GIT_TIMEOUT_MS = 120_000
const META = 'worktree.json'

export function worktreesRoot(): string {
  return join(localcodeHome(), 'worktrees')
}

const winCase = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)

/** `child` is `parent` or inside it. */
/**
 * The path as the file system has it: links resolved (macOS's /var is /private/var, which git
 * reports), for the part that exists; a part that does not exist yet is kept as given.
 */
export function canonical(p: string): string {
  let cur = resolve(p)
  const rest: string[] = []
  for (;;) {
    try { return join(realpathSync.native(cur), ...rest) } catch { /* not there yet: one level up */ }
    const up = dirname(cur)
    if (up === cur) return resolve(p)
    rest.unshift(basename(cur))
    cur = up
  }
}

/** `child` as a path inside `parent`, both as the file system has them ('' for the folder itself). */
const below = (parent: string, child: string) => relative(canonical(parent), canonical(child))

export function isInside(child: string, parent: string): boolean {
  const rel = relative(winCase(canonical(parent)), winCase(canonical(child)))
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel))
}

// ── git ──────────────────────────────────────────────────────────────────────

interface Git { code: number; stdout: string; stderr: string }

let gitMissing = false

/** git with an argument list, never a shell; never asks for credentials on a terminal. */
function git(args: string[], cwd: string, env: Record<string, string> = {}): Promise<Git> {
  return new Promise((done) => {
    execFile('git', args, {
      cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : -1) : 0
      // ENOENT also means the folder to run in is gone (a deleted chat folder): only a folder that is
      // there proves git itself missing, which then holds for the rest of the run.
      if ((err as any)?.code === 'ENOENT' && existsSync(cwd)) gitMissing = true
      done({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

const firstLine = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ''
const gitError = (r: Git, what: string) => new WorktreeError(`${what}: ${firstLine(r.stderr) || firstLine(r.stdout) || `git exited with ${r.code}`}`)

async function gitOk(args: string[], cwd: string, what: string, env?: Record<string, string>): Promise<string> {
  const r = await git(args, cwd, env)
  if (r.code !== 0) throw gitError(r, what)
  return r.stdout
}

// ── names ────────────────────────────────────────────────────────────────────

/** Small words a branch name does without ("Add a retry to the loader": add-retry-loader). */
const FILLER = new Set(['a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'for', 'and', 'or', 'with', 'from', 'my', 'me', 'our', 'please', 'can', 'could', 'you', 'i', 'it', 'its', 'this', 'that', 'is', 'are', 'be'])

/** A short branch name from free text: lower case a-z, 0-9 and dashes, a few words at most. */
export function slugify(text: string): string {
  const all = text
    .normalize('NFKD').replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
  const meaningful = all.filter((w) => !FILLER.has(w))
  const words = (meaningful.length ? meaningful : all).slice(0, SLUG_WORDS)
  let slug = ''
  for (const w of words) {
    const next = slug ? `${slug}-${w}` : w
    if (next.length > SLUG_MAX) break
    slug = next
  }
  // One long word: cut it.
  if (!slug && words[0]) slug = words[0].slice(0, SLUG_MAX)
  return slug
}

const randomTag = () => {
  let s = ''
  for (const b of randomBytes(6)) s += (b % 36).toString(36)
  return s
}

// ── where a worktree is ──────────────────────────────────────────────────────

function readMeta(id: string): WorktreeInfo | null {
  if (!ID_RE.test(id)) return null
  const root = worktreesRoot()
  try {
    const m = JSON.parse(readFileSync(join(root, id, META), 'utf-8'))
    const strings = ['repo', 'path', 'branch', 'base', 'baseCommit'].every((k) => typeof m?.[k] === 'string' && m[k])
    if (!strings || m.id !== id || typeof m.createdAt !== 'number') return null
    // A file someone edited must not point us at another folder or branch.
    if (!m.branch.startsWith(BRANCH_PREFIX) || !isBranchName(m.branch) || !/^[a-z0-9-]+$/.test(m.branch.slice(BRANCH_PREFIX.length))) return null
    if (!isBranchName(m.base) || !isAbsolute(m.repo) || !isAbsolute(m.path)) return null
    if (!isInside(m.path, join(root, id)) || canonical(m.path) === canonical(join(root, id))) return null
    return { id, repo: m.repo, path: m.path, branch: m.branch, base: m.base, baseCommit: m.baseCommit, createdAt: m.createdAt }
  } catch {
    return null
  }
}

/** The LocalCode worktree that `dir` lies in, or null. */
export function findWorktree(dir: string): WorktreeInfo | null {
  const root = worktreesRoot()
  if (!dir || !isInside(dir, root)) return null
  const id = below(root, dir).split(/[\\/]/)[0]
  const info = id ? readMeta(id) : null
  return info && isInside(dir, info.path) ? info : null
}

/** LocalCode's worktrees, of one repository when `repo` is given. */
export function listWorktrees(repo?: string): WorktreeInfo[] {
  let ids: string[]
  try { ids = readdirSync(worktreesRoot()) } catch { return [] }
  const all = ids.map(readMeta).filter((w): w is WorktreeInfo => w !== null)
  return (repo ? all.filter((w) => winCase(canonical(w.repo)) === winCase(canonical(repo))) : all)
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** The folder in the worktree that matches `dir` in the repository (a subfolder stays a subfolder). */
export function worktreeDir(info: WorktreeInfo, dir: string): string {
  const rel = isInside(dir, info.repo) ? below(info.repo, dir) : ''
  return rel ? join(info.path, rel) : info.path
}

/** The folder in the repository that matches `dir` in the worktree. */
export function projectDir(info: WorktreeInfo, dir: string): string {
  const rel = isInside(dir, info.path) ? below(info.path, dir) : ''
  return rel ? join(info.repo, rel) : info.repo
}

/** Removes our own folder of a worktree, and nothing outside the worktrees root. */
function removeOwnFolder(id: string): void {
  if (!ID_RE.test(id)) return
  const dir = join(worktreesRoot(), id)
  if (!isInside(dir, worktreesRoot()) || canonical(dir) === canonical(worktreesRoot())) return
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}

// ── can this folder have one? ────────────────────────────────────────────────

export type Availability =
  | { ok: true; repo: string; base: string }
  | { ok: false; reason: string }

/** Whether a chat in `dir` can work on a branch of its own, and if not, why. */
export async function availability(dir: string): Promise<Availability> {
  if (findWorktree(dir)) return { ok: false, reason: 'This folder is already a separate branch.' }
  const top = await git(['rev-parse', '--show-toplevel'], dir)
  if (top.code !== 0) {
    return { ok: false, reason: gitMissing ? 'Git is not installed.' : 'This folder is not a git repository.' }
  }
  const repo = resolve(top.stdout.trim())
  if (!repo) return { ok: false, reason: 'This folder is not a git repository.' }
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], repo)
  if (head.code !== 0) return { ok: false, reason: 'The repository has no commits yet.' }
  const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], repo)
  const base = branch.stdout.trim()
  if (branch.code !== 0 || !base) return { ok: false, reason: 'The folder is not on a branch (detached HEAD).' }
  return { ok: true, repo, base }
}

// ── create ───────────────────────────────────────────────────────────────────

/**
 * A new worktree on a new branch `localcode/<name>` from the commit `dir`'s
 * repository is on. Uncommitted changes in the folder stay there. Returns the
 * worktree and the folder in it that matches `dir`.
 */
export async function createWorktree(dir: string, name = ''): Promise<{ info: WorktreeInfo; cwd: string }> {
  const avail = await availability(dir)
  if (!avail.ok) throw new WorktreeError(avail.reason)
  const { repo, base } = avail
  const baseCommit = (await gitOk(['rev-parse', 'HEAD'], repo, 'Could not read the current commit')).trim()
  const slug = slugify(name) || 'chat'
  let branch = ''
  for (let n = 1; n < 100 && !branch; n++) {
    const candidate = `${BRANCH_PREFIX}${n === 1 ? slug : `${slug}-${n}`}`
    if (!isBranchName(candidate)) break
    const taken = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`], repo)
    if (taken.code !== 0) branch = candidate
  }
  if (!branch) throw new WorktreeError('Could not find a free branch name.')

  const id = `${slug.slice(0, 40)}-${randomTag()}`
  const folder = join(worktreesRoot(), id)
  const path = join(folder, basename(repo) || 'project')
  mkdirSync(folder, { recursive: true })
  const added = await git(['worktree', 'add', '-b', branch, path, baseCommit], repo)
  if (added.code !== 0) {
    removeOwnFolder(id)
    await git(['worktree', 'prune'], repo)
    throw gitError(added, 'Could not create the worktree')
  }
  const info: WorktreeInfo = { id, repo, path, branch, base, baseCommit, createdAt: Date.now() }
  const meta = join(folder, META)
  const tmp = `${meta}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(info, null, 2), 'utf-8')
  renameSync(tmp, meta)
  return { info, cwd: worktreeDir(info, dir) }
}

// ── status and review ────────────────────────────────────────────────────────

async function changedFiles(info: WorktreeInfo): Promise<string[]> {
  const r = await git(['status', '--porcelain', '--untracked-files=all'], info.path)
  if (r.code !== 0) return []
  return r.stdout.split('\n').filter((l) => l.trim()).map((l) => l.slice(3))
}

async function aheadOf(info: WorktreeInfo): Promise<number | null> {
  const r = await git(['rev-list', '--count', `refs/heads/${info.base}..refs/heads/${info.branch}`], info.repo)
  const n = Number(r.stdout.trim())
  return r.code === 0 && Number.isFinite(n) ? n : null
}

export async function worktreeStatus(info: WorktreeInfo): Promise<WorktreeStatus> {
  const exists = existsSync(info.path)
  return { exists, changed: exists ? (await changedFiles(info)).length : 0, ahead: await aheadOf(info) }
}

const STATUS: Record<string, ReviewFile['status']> = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', T: 'modified', C: 'added' }

/**
 * Everything the branch changed since it left its base, committed or not, new
 * files included. A throwaway index collects the uncommitted state, so the
 * worktree's own index stays as it was.
 */
export async function reviewWorktree(info: WorktreeInfo): Promise<Review> {
  if (!existsSync(info.path)) throw new WorktreeError('The worktree folder is gone.')
  const index = join(tmpdir(), `localcode-index-${process.pid}-${randomTag()}`)
  const env = { GIT_INDEX_FILE: index }
  try {
    await gitOk(['read-tree', 'HEAD'], info.path, 'Could not read the branch', env)
    await gitOk(['add', '-A'], info.path, 'Could not collect the changes', env)
    const mb = await git(['merge-base', `refs/heads/${info.base}`, 'HEAD'], info.path)
    const from = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : info.baseCommit
    const names = await gitOk(['diff', '--cached', '--name-status', '-M', '-z', from], info.path, 'Could not compare', env)
    const nums = await gitOk(['diff', '--cached', '--numstat', '-M', '-z', from], info.path, 'Could not compare', env)
    const diff = await gitOk(['diff', '--cached', '--no-color', '--no-ext-diff', '-M', from], info.path, 'Could not compare', env)
    const counts = numstat(nums)
    const files: ReviewFile[] = []
    const parts = names.split('\0')
    for (let i = 0; i < parts.length - 1;) {
      const code = parts[i++]
      if (!code) continue
      const kind = STATUS[code[0]] ?? 'modified'
      // A rename names the old path, then the new one.
      if (code[0] === 'R' || code[0] === 'C') i++
      const path = parts[i++]
      if (!path) continue
      const c = counts.get(path) ?? { added: 0, removed: 0 }
      files.push({ path, status: kind, ...c })
    }
    const truncated = diff.length > REVIEW_DIFF_MAX
    return { branch: info.branch, base: info.base, files, diff: truncated ? diff.slice(0, REVIEW_DIFF_MAX) : diff, truncated }
  } finally {
    rmSync(index, { force: true })
    rmSync(`${index}.lock`, { force: true })
  }
}

/** `git diff --numstat -z`: counts by (new) path; binary files count 0. */
function numstat(out: string): Map<string, { added: number; removed: number }> {
  const map = new Map<string, { added: number; removed: number }>()
  const parts = out.split('\0')
  for (let i = 0; i < parts.length;) {
    const head = parts[i++]
    if (!head) continue
    const [a, r, p] = head.split('\t')
    let path = p
    // A rename: the path field is empty, the old and the new path follow.
    if (p === '' || p === undefined) { i++; path = parts[i++] }
    if (!path) continue
    map.set(path, { added: Number(a) || 0, removed: Number(r) || 0 })
  }
  return map
}

// ── merge, keep, discard ─────────────────────────────────────────────────────

/** One line, no control characters: a chat title as a commit message. */
export function commitMessage(title: string): string {
  const t = title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 72)
  return t ? `LocalCode: ${t}` : 'LocalCode: changes from a chat'
}

/** git refuses a commit without a name and email; LocalCode's own stand in only then. */
async function identity(repo: string): Promise<string[]> {
  const name = (await git(['config', 'user.name'], repo)).stdout.trim()
  const email = (await git(['config', 'user.email'], repo)).stdout.trim()
  return [
    ...(name ? [] : ['-c', 'user.name=LocalCode']),
    ...(email ? [] : ['-c', 'user.email=localcode@localhost']),
  ]
}

/** Commits what the worktree has not committed yet; false when there was nothing. */
async function commitPending(info: WorktreeInfo, title: string): Promise<boolean> {
  if ((await changedFiles(info)).length === 0) return false
  await gitOk(['add', '-A'], info.path, 'Could not stage the changes')
  const r = await git([...(await identity(info.path)), 'commit', '--quiet', '-m', commitMessage(title)], info.path)
  if (r.code !== 0) throw gitError(r, 'Could not commit the changes on the branch')
  return true
}

function exists(info: WorktreeInfo): void {
  if (!existsSync(info.path)) throw new WorktreeError('The worktree folder is gone. Discard the branch, or recreate it with git.')
}

/**
 * Commits the worktree's changes on its branch and merges the branch into its
 * base in the repository folder. Never forced: when the two conflict, nothing
 * is merged and the repository is left as it was.
 */
export async function mergeWorktree(info: WorktreeInfo, title = ''): Promise<MergeResult> {
  exists(info)
  await commitPending(info, title)
  const ahead = await aheadOf(info)
  if (ahead === 0) return { merged: false, nothing: true, conflicts: [], message: `Nothing to merge: ${info.branch} has no changes that ${info.base} lacks.` }

  const current = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], info.repo)).stdout.trim()
  if (current !== info.base) {
    throw new WorktreeError(`Your folder is on ${current || 'a detached HEAD'}, not ${info.base}. Switch it back to ${info.base}, then merge.`)
  }

  const conflictMessage = (files: string[]) =>
    `Nothing was merged: ${info.branch} and ${info.base} both changed ${files.length === 1 ? 'the same file' : 'the same files'}` +
    `${files.length ? ` (${files.slice(0, 5).join(', ')}${files.length > 5 ? `, ${files.length - 5} more` : ''})` : ''}. ` +
    `To merge it yourself, run git merge ${info.branch} in your folder and resolve the conflicts.`

  // A dry run first (git 2.38+), so the folder never sees conflict markers.
  const dry = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', `refs/heads/${info.base}`, `refs/heads/${info.branch}`], info.repo)
  if (dry.code === 1) {
    const files = dry.stdout.split('\n').slice(1).map((l) => l.trim()).filter(Boolean)
    return { merged: false, conflicts: files, message: conflictMessage(files) }
  }

  const merged = await git([...(await identity(info.repo)), 'merge', '--no-edit', '--no-stat', `refs/heads/${info.branch}`], info.repo)
  if (merged.code === 0) return { merged: true, message: `Merged ${info.branch} into ${info.base}.` }

  // An older git without the dry run: back out of a merge that stopped half way.
  const unmerged = await git(['diff', '--name-only', '--diff-filter=U'], info.repo)
  const files = unmerged.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
  const midway = await git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], info.repo)
  if (midway.code === 0) await git(['merge', '--abort'], info.repo)
  if (files.length) return { merged: false, conflicts: files, message: conflictMessage(files) }
  // git refused before it began, such as local changes the merge would overwrite.
  throw gitError(merged, `Could not merge ${info.branch} into ${info.base}`)
}

/**
 * Keeps the branch and gives up the worktree folder: what is not committed
 * yet is committed on the branch first, so nothing is lost.
 */
export async function keepWorktree(info: WorktreeInfo, title = ''): Promise<void> {
  if (existsSync(info.path)) {
    await commitPending(info, title)
    if ((await changedFiles(info)).length) throw new WorktreeError('The worktree still has uncommitted changes.')
    // Clean now; force only lets go of ignored files such as build output.
    const r = await git(['worktree', 'remove', '--force', info.path], info.repo)
    if (r.code !== 0 && existsSync(info.path)) throw gitError(r, 'Could not remove the worktree folder')
  }
  await git(['worktree', 'prune'], info.repo)
  removeOwnFolder(info.id)
}

/** Deletes the worktree folder and its branch, changes and all. */
export async function discardWorktree(info: WorktreeInfo): Promise<void> {
  if (existsSync(info.path)) {
    const r = await git(['worktree', 'remove', '--force', info.path], info.repo)
    if (r.code !== 0 && existsSync(info.path)) {
      // Our own folder only; git forgets it below.
      try { removeOwnFolder(info.id) } catch { throw gitError(r, 'Could not remove the worktree folder') }
    }
  }
  await git(['worktree', 'prune'], info.repo)
  // Only our own branch, never one of the user's.
  if (info.branch.startsWith(BRANCH_PREFIX) && isBranchName(info.branch)) {
    const gone = await git(['branch', '-D', info.branch], info.repo)
    if (gone.code !== 0 && (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${info.branch}`], info.repo)).code === 0) {
      throw gitError(gone, `Could not delete ${info.branch}`)
    }
  }
  removeOwnFolder(info.id)
}

/** Short status lines for a reply: where the chat works and what is there. */
export function describeWorktree(info: WorktreeInfo, st: WorktreeStatus): string[] {
  const work = st.changed === 0 && !st.ahead
    ? 'No changes yet.'
    : [
        st.changed ? `${st.changed} uncommitted ${st.changed === 1 ? 'file' : 'files'}` : '',
        st.ahead ? `${st.ahead} ${st.ahead === 1 ? 'commit' : 'commits'} ahead of ${info.base}` : '',
      ].filter(Boolean).join(', ') + '.'
  return [
    `Branch ${info.branch}, from ${info.base}.`,
    st.exists ? `Folder: ${info.path}` : 'The worktree folder is gone.',
    work,
  ]
}

/** The sentence a chat shows when it moves to its worktree. */
export function startedNote(info: WorktreeInfo): string {
  return `Working on branch ${info.branch} in a separate folder. ${info.base} and your folder stay as they are until you merge.`
}

// ── fork ─────────────────────────────────────────────────────────────────────

/**
 * A worktree of its own for a forked chat: a new branch `localcode/<name>` from
 * the commit `info`'s branch is on, with the same uncommitted changes (new
 * files included, ignored ones not). The original worktree is only read: a
 * throwaway index collects its state. The new branch merges into the same base.
 * Returns the new worktree and the folder in it that matches `dir`.
 */
export async function forkWorktree(info: WorktreeInfo, dir: string, name = ''): Promise<{ info: WorktreeInfo; cwd: string }> {
  exists(info)
  const head = (await gitOk(['rev-parse', 'HEAD'], info.path, 'Could not read the branch')).trim()
  const index = join(tmpdir(), `localcode-index-${process.pid}-${randomTag()}`)
  let tree = ''
  try {
    const env = { GIT_INDEX_FILE: index }
    await gitOk(['read-tree', 'HEAD'], info.path, 'Could not read the branch', env)
    await gitOk(['add', '-A'], info.path, 'Could not collect the changes', env)
    tree = (await gitOk(['write-tree'], info.path, 'Could not collect the changes', env)).trim()
  } finally {
    rmSync(index, { force: true })
    rmSync(`${index}.lock`, { force: true })
  }

  const slug = slugify(name) || 'fork'
  let branch = ''
  for (let n = 1; n < 100 && !branch; n++) {
    const candidate = `${BRANCH_PREFIX}${n === 1 ? slug : `${slug}-${n}`}`
    if (!isBranchName(candidate)) break
    const taken = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`], info.repo)
    if (taken.code !== 0) branch = candidate
  }
  if (!branch) throw new WorktreeError('Could not find a free branch name.')

  const id = `${slug.slice(0, 40)}-${randomTag()}`
  const folder = join(worktreesRoot(), id)
  const path = join(folder, basename(info.repo) || 'project')
  mkdirSync(folder, { recursive: true })
  const made: WorktreeInfo = { id, repo: info.repo, path, branch, base: info.base, baseCommit: info.baseCommit, createdAt: Date.now() }
  const added = await git(['worktree', 'add', '-b', branch, path, head], info.repo)
  if (added.code !== 0) {
    removeOwnFolder(id)
    await git(['worktree', 'prune'], info.repo)
    throw gitError(added, 'Could not create the worktree')
  }
  try {
    // The original's uncommitted state, as uncommitted changes here too.
    const headTree = (await gitOk(['rev-parse', 'HEAD^{tree}'], path, 'Could not read the new branch')).trim()
    if (tree && tree !== headTree) {
      await gitOk(['read-tree', '-m', '-u', 'HEAD', tree], path, 'Could not copy the changes')
      await gitOk(['reset', '--quiet'], path, 'Could not copy the changes')
    }
    const meta = join(folder, META)
    const tmp = `${meta}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(made, null, 2), 'utf-8')
    renameSync(tmp, meta)
  } catch (e) {
    await discardWorktree(made).catch(() => undefined)
    throw e
  }
  const rel = isInside(dir, info.path) ? below(info.path, dir) : ''
  return { info: made, cwd: rel ? join(path, rel) : path }
}

// ── a branch's changes file by file (the changes view, src/agent/chatChanges.ts) ──

export interface BranchFile {
  /** Relative to the worktree's top level, with forward slashes. */
  path: string
  status: 'added' | 'modified' | 'deleted'
  /** Its content where the branch left its base; null when it did not exist there, 'unavailable' when git could not give it. */
  before: Buffer | null | 'unavailable'
}

/** git's stdout as bytes (file content), or null when git failed. */
function gitBytes(args: string[], cwd: string): Promise<Buffer | null> {
  return new Promise((done) => {
    execFile('git', args, {
      cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, encoding: 'buffer',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout) => done(err ? null : (stdout as Buffer)))
  })
}

/**
 * What the branch changed since it left its base, uncommitted and untracked
 * files included (as the review counts them), each with its content at the
 * base. Renames count as a removal and an addition. At most `max` files.
 */
export async function branchChanges(info: WorktreeInfo, max = 300): Promise<{ files: BranchFile[]; truncated: boolean }> {
  if (!existsSync(info.path)) throw new WorktreeError('The worktree folder is gone.')
  const index = join(tmpdir(), `localcode-index-${process.pid}-${randomTag()}`)
  const env = { GIT_INDEX_FILE: index }
  try {
    await gitOk(['read-tree', 'HEAD'], info.path, 'Could not read the branch', env)
    await gitOk(['add', '-A'], info.path, 'Could not collect the changes', env)
    const mb = await git(['merge-base', `refs/heads/${info.base}`, 'HEAD'], info.path)
    const from = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : info.baseCommit
    const names = await gitOk(['diff', '--cached', '--name-status', '--no-renames', '-z', from], info.path, 'Could not compare', env)
    const parts = names.split('\0')
    const files: BranchFile[] = []
    let truncated = false
    for (let i = 0; i < parts.length - 1;) {
      const code = parts[i++]
      const path = parts[i++]
      if (!code || !path) continue
      if (files.length >= max) { truncated = true; break }
      const status = code[0] === 'A' ? 'added' : code[0] === 'D' ? 'deleted' : 'modified'
      // `from:path` names a blob in git's own store: the path is git's, never a file opened here.
      const before = status === 'added' ? null : (await gitBytes(['cat-file', 'blob', `${from}:${path}`], info.path)) ?? 'unavailable'
      files.push({ path, status, before })
    }
    return { files, truncated }
  } finally {
    rmSync(index, { force: true })
    rmSync(`${index}.lock`, { force: true })
  }
}
