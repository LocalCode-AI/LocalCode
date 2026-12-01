// /worktree in the TUI: the session on a branch of its own (src/agent/worktree.ts).
//
//   /worktree             a new branch for this session, or its status when it has one
//   /worktree new [name]  a new branch, named after `name` (else the session's title)
//   /worktree status      where the session works and what changed
//   /worktree review      the diff against the branch it came from
//   /worktree merge       merge into that branch (asks first; stops on conflicts)
//   /worktree keep        keep the branch, remove its folder, work in your folder again
//   /worktree discard     delete the branch and its folder (asks first)
//   /worktree list        LocalCode's branches of this repository

import { existsSync } from 'fs'
import { ConfigManager } from '../config/ConfigManager'
import {
  WorktreeError, availability, createWorktree, describeWorktree, discardWorktree, findWorktree, isInside, keepWorktree,
  listWorktrees, mergeWorktree, projectDir, reviewWorktree, startedNote, worktreeStatus, type WorktreeInfo,
} from '../agent/worktree'

export interface WorktreeCommandContext {
  cwd: string
  /** The session's title, for the branch name and the commit message. */
  title: string
  running: boolean
  /** A line block in the transcript. */
  say(title: string, lines: string[]): void
  error(text: string): void
  /** A long text in the info popup. */
  info(title: string, lines: string[]): void
  /** The session works in `cwd` from now on. */
  moveTo(cwd: string): void
  /** A yes or no card, as for a permission. */
  ask(question: string): Promise<boolean>
}

/** The worktree this TUI process works in, so the exit can say where the work is. */
let current: WorktreeInfo | null = null

export function setCurrentWorktree(info: WorktreeInfo | null): void { current = info }

/** Printed when the TUI ends while it works on a branch of its own. */
export function exitNote(): string | null {
  const info = current && findWorktree(current.path)
  if (!info) return null
  return [
    `Your work is on branch ${info.branch}, in ${info.path}`,
    'To merge, keep or discard it, start localcode in that folder and type /worktree.',
  ].join('\n')
}

const USAGE = 'Usage: /worktree [new [name] | status | review | merge | keep | discard | list]'

const indent = (lines: string[]) => lines.map((l) => `  ${l}`)

function forgetTrust(info: WorktreeInfo): void {
  const cm = ConfigManager.getInstance()
  for (const t of cm.listTrusted()) if (isInside(t, info.path)) cm.untrustPath(t)
}

export async function worktreeCommand(args: string, ctx: WorktreeCommandContext): Promise<void> {
  const [sub = '', ...rest] = args.trim().split(/\s+/).filter(Boolean)
  const info = findWorktree(ctx.cwd)
  try {
    switch (sub) {
      case '':
        return info ? await status(info, ctx) : await create(rest.join(' '), ctx)
      case 'new':
      case 'create':
        if (info) return ctx.error(`This session already works on ${info.branch}. /worktree keep or /worktree discard ends it.`)
        return await create(rest.join(' '), ctx)
      case 'status':
        if (info) return await status(info, ctx)
        return await notOnBranch(ctx)
      case 'list':
        return await list(ctx)
      case 'review':
      case 'merge':
      case 'keep':
      case 'discard': {
        if (!info) return await notOnBranch(ctx)
        if (ctx.running) return ctx.error('Wait until the turn ends.')
        if (sub === 'review') return await review(info, ctx)
        if (sub === 'merge') return await merge(info, ctx)
        return await leave(info, sub === 'keep', ctx)
      }
      default:
        return ctx.error(USAGE)
    }
  } catch (e) {
    ctx.error(e instanceof WorktreeError ? e.message : `worktree: ${(e as Error)?.message ?? String(e)}`)
  }
}

async function create(name: string, ctx: WorktreeCommandContext): Promise<void> {
  if (ctx.running) return ctx.error('Wait until the turn ends.')
  const { info, cwd } = await createWorktree(ctx.cwd, name || ctx.title)
  setCurrentWorktree(info)
  ctx.moveTo(cwd)
  ctx.say(`worktree ${info.branch}`, indent([
    startedNote(info),
    `Folder: ${info.path}`,
    'Uncommitted changes in your folder are not part of it.',
    'When you are done: /worktree review, /worktree merge, /worktree keep or /worktree discard.',
  ]))
}

async function status(info: WorktreeInfo, ctx: WorktreeCommandContext): Promise<void> {
  const st = await worktreeStatus(info)
  ctx.say(`worktree ${info.branch}`, indent([
    ...describeWorktree(info, st),
    `Next: /worktree review, /worktree merge into ${info.base}, /worktree keep, /worktree discard`,
  ]))
}

async function notOnBranch(ctx: WorktreeCommandContext): Promise<void> {
  const a = await availability(ctx.cwd)
  const others = a.ok ? listWorktrees(a.repo) : []
  ctx.say('worktree', indent([
    'This session works in your folder, not on a separate branch.',
    a.ok ? 'Type /worktree to start one.' : a.reason,
    ...(others.length ? ['', `LocalCode branches of this repository: ${others.map((w) => w.branch).join(', ')}`] : []),
  ]))
}

async function list(ctx: WorktreeCommandContext): Promise<void> {
  const here = findWorktree(ctx.cwd)
  const a = here ? null : await availability(ctx.cwd)
  const repo = here?.repo ?? (a?.ok ? a.repo : null)
  if (!repo) return ctx.error(a && !a.ok ? a.reason : 'This folder is not a git repository.')
  const all = listWorktrees(repo)
  if (!all.length) return ctx.say('worktree list', indent(['LocalCode has no branches with a folder in this repository.']))
  ctx.say('worktree list', indent(all.map((w) => `${w.branch}  from ${w.base}  ${w.path}`)))
}

async function review(info: WorktreeInfo, ctx: WorktreeCommandContext): Promise<void> {
  const r = await reviewWorktree(info)
  if (!r.files.length) return ctx.say(`worktree review`, indent([`No changes against ${info.base} yet.`]))
  const mark = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } as const
  const lines = r.diff.replace(/\n$/, '').split('\n')
  ctx.info(`${info.branch} against ${info.base}`, [
    ...r.files.map((f) => `  ${mark[f.status]}  ${f.path}  +${f.added} -${f.removed}`),
    '',
    ...lines.slice(0, 3000),
    ...(lines.length > 3000 || r.truncated ? ['  … the diff goes on; git diff in the worktree folder shows all of it'] : []),
  ])
}

async function merge(info: WorktreeInfo, ctx: WorktreeCommandContext): Promise<void> {
  const st = await worktreeStatus(info)
  if (!st.changed && st.ahead === 0) return ctx.say('worktree merge', indent([`Nothing to merge: ${info.branch} has no changes.`]))
  const pending = st.changed ? ` ${st.changed} uncommitted ${st.changed === 1 ? 'file is' : 'files are'} committed on the branch first.` : ''
  if (!(await ctx.ask(`Merge ${info.branch} into ${info.base} in your folder?${pending}`))) {
    return ctx.say('worktree merge', indent(['Nothing merged.']))
  }
  const r = await mergeWorktree(info, ctx.title)
  if (r.merged) {
    return ctx.say('worktree merge', indent([r.message, `The branch and its folder are still there: /worktree keep or /worktree discard ends them.`]))
  }
  ctx.say('worktree merge', indent([r.message]))
}

async function leave(info: WorktreeInfo, keep: boolean, ctx: WorktreeCommandContext): Promise<void> {
  if (!keep) {
    const st = await worktreeStatus(info)
    const lost = st.changed || st.ahead
      ? ` Its changes are lost${st.ahead ? ` (${st.ahead} ${st.ahead === 1 ? 'commit' : 'commits'} not merged)` : ''}.`
      : ''
    if (!(await ctx.ask(`Delete branch ${info.branch} and its folder?${lost}`))) {
      return ctx.say('worktree discard', indent(['Nothing deleted.']))
    }
  }
  const here = ctx.cwd
  const back = projectDir(info, here)
  // Out of the folder first: Windows will not delete the folder a process works in.
  ctx.moveTo(back)
  try {
    if (keep) await keepWorktree(info, ctx.title)
    else await discardWorktree(info)
  } catch (e) {
    if (existsSync(here)) ctx.moveTo(here)
    throw e
  }
  forgetTrust(info)
  setCurrentWorktree(null)
  ctx.say(keep ? 'worktree keep' : 'worktree discard', indent(keep
    ? [`Kept branch ${info.branch} with all its changes and removed its folder.`, `Back in ${back}. git switch ${info.branch} picks the branch up.`]
    : [`Deleted branch ${info.branch} and its folder.`, `Back in ${back}.`]))
}
