// /diff in the TUI: what the agent changed in this chat (src/agent/chatChanges.ts).
//
//   /diff                                  the chat's changes, file by file, each change numbered
//   /diff git                              everything since the last commit (git diff HEAD)
//   /diff comment <file>:<line> <text>     a comment on a line (or <file>:<from>-<to> for a range)
//   /diff comments                         the comments waiting to be sent
//   /diff send                             sends them to the agent as your message
//   /diff clear                            drops them
//   /diff revert <file> [<change>]         takes the file (or one numbered change) back; asks first

import { execFile } from 'child_process'
import { readFileSync } from 'fs'
import { isAbsolute, resolve } from 'path'
import {
  ChangesError, chatChanges, commentsMessage, revertChange, revertNote, type ChangedFile, type ChatChanges, type LineComment,
} from '../agent/chatChanges'
import { WorktreeError } from '../agent/worktree'
import { stripControl } from '../shared/utils'

export interface DiffCommandContext {
  /** The chat's id (its checkpoints), undefined when it has none. */
  owner: string | undefined
  cwd: string
  running: boolean
  /** A short block in the transcript. */
  say(title: string, lines: string[]): void
  error(text: string): void
  /** A long text in the info popup. */
  info(title: string, lines: string[]): void
  /** A yes or no card, as for a permission. */
  ask(question: string): Promise<boolean>
  /** Your message to the agent: it waits for the turn to end when one runs. */
  send(text: string): void
}

export const DIFF_USAGE = 'Usage: /diff [git | comment <file>:<line> <text> | comments | send | clear | revert <file> [<change>]]'

/** Lines shown in the popup at most. */
const MAX_LINES = 3000
/** Lines a comment quotes at most. */
const MAX_SNIPPET = 20

/** Comments waiting to be sent, by chat. */
const pending = new Map<string, LineComment[]>()
const keyOf = (owner: string | undefined) => owner ?? ''

/** The comments waiting in a chat (tests, and the count after each one). */
export function pendingComments(owner: string | undefined): LineComment[] {
  return pending.get(keyOf(owner)) ?? []
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const clean = (s: string) => stripControl(s.replace(/\r$/, ''))

/** The chat's changes as popup lines: each file a header, each change numbered, new line numbers beside the lines. */
export function changesLines(c: ChatChanges): string[] {
  const out: string[] = []
  const what = c.source === 'branch' ? `on ${c.branch}, against ${c.base}` : 'by the agent in this chat'
  out.push(`  ${plural(c.files.length, 'file')} changed ${what}: +${c.added} -${c.removed}`)
  if (c.incomplete) out.push('  Some older changes were too old to keep; those files show from their oldest content on record.')
  if (c.source === 'chat') out.push('  Shell commands are not covered. /diff git shows everything since the last commit.')
  for (const f of c.files) {
    out.push('', `diff --git ${clean(f.path)}  ${f.status}  +${f.added} -${f.removed}`)
    if (f.note === 'binary') { out.push('  A binary file: no lines to show.'); continue }
    if (f.note === 'large') { out.push('  Too large to show here.'); continue }
    if (f.note === 'unavailable') { out.push('  Its content from before was not kept, so there is no diff.'); continue }
    f.hunks.forEach((h, i) => {
      const where = h.newLines.length > 1 ? `lines ${h.newStart} to ${h.newStart + h.newLines.length - 1}` : `line ${h.newStart}`
      out.push(`@@ change ${i + 1}, ${where} @@`)
      const num = (n: number | null) => (n === null ? '' : String(n)).padStart(5)
      h.before.forEach((l, k) => out.push(` ${num(h.newStart - h.before.length + k)}  ${clean(l)}`))
      h.oldLines.forEach((l) => out.push(`-${num(null)}  ${clean(l)}`))
      h.newLines.forEach((l, k) => out.push(`+${num(h.newStart + k)}  ${clean(l)}`))
      // The "line" after a file's last newline is no line: the last change shows none.
      const after = i === f.hunks.length - 1 && h.after[h.after.length - 1] === '' ? h.after.slice(0, -1) : h.after
      after.forEach((l, k) => out.push(` ${num(h.newStart + h.newLines.length + k)}  ${clean(l)}`))
    })
  }
  if (c.truncated) out.push('', '  More files changed than are listed here.')
  if (out.length > MAX_LINES) return [...out.slice(0, MAX_LINES), `  … ${out.length - MAX_LINES} more lines`]
  return out
}

function git(args: string[], cwd: string): Promise<string | null> {
  return new Promise((done) =>
    execFile('git', args, { cwd, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, out) => done(err ? null : out)),
  )
}

async function gitDiff(ctx: DiffCommandContext): Promise<void> {
  const stat = await git(['diff', 'HEAD', '--stat', '--no-color'], ctx.cwd)
  if (stat === null) return ctx.error('This folder is not a git repository, so there is no diff to show.')
  const diff = (await git(['diff', 'HEAD', '--no-color'], ctx.cwd)) ?? ''
  if (!diff.trim()) return ctx.say('diff', ['  No changes since the last commit.'])
  const lines = diff.replace(/\n$/, '').split('\n')
  ctx.info('diff', [
    ...stat.replace(/\n$/, '').split('\n').map((l) => '  ' + l.trim()),
    '',
    ...lines.slice(0, MAX_LINES),
    ...(lines.length > MAX_LINES ? [`  … ${lines.length - MAX_LINES} more lines`] : []),
  ])
}

/** `src/a.ts:12`, `src/a.ts:10-14`; a Windows path keeps its drive colon. */
export function parseTarget(s: string): { path: string; line: number; end: number } | null {
  const m = /^(.+):(\d+)(?:-(\d+))?$/.exec(s)
  if (!m) return null
  const line = Number(m[2])
  const end = m[3] ? Number(m[3]) : line
  if (line < 1 || end < line) return null
  return { path: m[1].replace(/\\/g, '/'), line, end }
}

/** The file of the list `name` means: its path as listed, or the same file named from the folder. */
function findFile(c: ChatChanges, name: string, cwd: string): ChangedFile | null {
  const norm = (p: string) => {
    const abs = isAbsolute(p) ? p : resolve(cwd, p)
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }
  const want = norm(name)
  return c.files.find((f) => norm(f.path) === want) ?? null
}

async function comment(rest: string, ctx: DiffCommandContext): Promise<void> {
  const [target = '', ...words] = rest.split(/\s+/).filter(Boolean)
  const text = words.join(' ').trim()
  const t = parseTarget(target)
  if (!t || !text) return ctx.error('Usage: /diff comment <file>:<line> <text>, or <file>:<from>-<to> for a range')
  const c = await chatChanges(ctx.owner, ctx.cwd)
  const file = findFile(c, t.path, ctx.cwd)
  if (!file) return ctx.error(`${t.path} is not among the changes of this chat. /diff lists them.`)
  if (file.status === 'deleted') return ctx.error(`${file.path} is gone, so it has no lines to comment on.`)
  let lines: string[] = []
  try {
    lines = readFileSync(isAbsolute(file.path) ? file.path : resolve(ctx.cwd, file.path), 'utf8').split('\n')
  } catch {
    return ctx.error(`Could not read ${file.path}.`)
  }
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  if (t.end > lines.length) return ctx.error(`${file.path} has ${plural(lines.length, 'line')}.`)
  const snippet = lines.slice(t.line - 1, Math.min(t.end, t.line - 1 + MAX_SNIPPET))
  const list = [...pendingComments(ctx.owner), { path: file.path, line: t.line, end: t.end, snippet, text }]
  pending.set(keyOf(ctx.owner), list)
  const where = t.end > t.line ? `lines ${t.line} to ${t.end}` : `line ${t.line}`
  ctx.say('diff', [`  Comment on ${clean(file.path)}, ${where}. ${plural(list.length, 'comment')} waiting; /diff send sends them to the agent.`])
}

function showComments(ctx: DiffCommandContext): void {
  const list = pendingComments(ctx.owner)
  if (!list.length) return ctx.say('diff', ['  No comments waiting. /diff comment <file>:<line> <text> adds one.'])
  ctx.say('diff', list.map((c) => {
    const where = c.end && c.end > c.line ? `${c.line}-${c.end}` : `${c.line}`
    return `  ${clean(c.path)}:${where}  ${clean(c.text)}`
  }))
}

function send(ctx: DiffCommandContext): void {
  const list = pendingComments(ctx.owner)
  if (!list.length) return ctx.error('No comments to send. /diff comment <file>:<line> <text> adds one.')
  pending.delete(keyOf(ctx.owner))
  ctx.send(commentsMessage(list))
}

async function revert(rest: string, ctx: DiffCommandContext): Promise<void> {
  const [name = '', change, extra] = rest.split(/\s+/).filter(Boolean)
  if (!name || extra !== undefined || (change !== undefined && !/^\d+$/.test(change))) return ctx.error('Usage: /diff revert <file> [<change>]')
  if (ctx.running) return ctx.error('Wait until the turn ends.')
  const c = await chatChanges(ctx.owner, ctx.cwd)
  const file = findFile(c, name, ctx.cwd)
  if (!file) return ctx.error(`${name} is not among the changes of this chat. /diff lists them.`)
  const hunk = change !== undefined ? Number(change) - 1 : undefined
  if (hunk !== undefined && (hunk < 0 || hunk >= file.hunks.length)) {
    return ctx.error(`${file.path} has ${plural(file.hunks.length, 'change')}; /diff shows their numbers.`)
  }
  const question = hunk === undefined
    ? (file.status === 'added' ? `Delete ${file.path}, which the agent made?` : `Revert ${file.path} to how it was before this chat?`)
    : `Revert change ${hunk + 1} in ${file.path}?`
  if (!(await ctx.ask(question))) return ctx.say('diff', ['  Left as it is.'])
  const out = await revertChange(ctx.owner, ctx.cwd, { path: file.path, hash: file.hash, ...(hunk !== undefined ? { hunk } : {}) })
  ctx.say('diff', [`  ${revertNote(out)}`])
}

export async function diffCommand(args: string, ctx: DiffCommandContext): Promise<void> {
  const trimmed = args.trim()
  const sub = trimmed.split(/\s+/)[0] ?? ''
  const rest = trimmed.slice(sub.length).trim()
  try {
    switch (sub) {
      case '': {
        const c = await chatChanges(ctx.owner, ctx.cwd)
        if (!c.files.length) {
          return ctx.say('diff', [
            c.source === 'branch' ? `  No changes on ${c.branch} against ${c.base} yet.` : '  The agent changed no files in this chat yet.',
            ...(c.source === 'chat' ? ['  /diff git shows everything since the last commit.'] : []),
          ])
        }
        return ctx.info('diff', changesLines(c))
      }
      case 'git':
        return await gitDiff(ctx)
      case 'comment':
        return await comment(rest, ctx)
      case 'comments':
        return showComments(ctx)
      case 'send':
        return send(ctx)
      case 'clear': {
        const n = pendingComments(ctx.owner).length
        pending.delete(keyOf(ctx.owner))
        return ctx.say('diff', [n ? `  Dropped ${plural(n, 'comment')}.` : '  No comments were waiting.'])
      }
      case 'revert':
        return await revert(rest, ctx)
      default:
        return ctx.error(DIFF_USAGE)
    }
  } catch (e) {
    if (e instanceof ChangesError || e instanceof WorktreeError) return ctx.error(e.message)
    throw e
  }
}
