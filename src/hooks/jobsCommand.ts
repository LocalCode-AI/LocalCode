// /jobs in the terminal: the background commands the agent started
// (agent/tools/background.ts), how long they run, their newest output, and
// stopping them. The words come from here so the command and its tests share them.

import { formatDuration, jobs as processJobs, type BackgroundJobs, type JobView } from '../agent/tools/background'

export type JobsReply =
  | { kind: 'info'; title: string; lines: string[] }
  | { kind: 'done'; text: string }
  | { kind: 'error'; text: string }

/** Lines of output /jobs <id> shows. */
const OUTPUT_LINES = 40

const USAGE = [
  '  /jobs <id>         Its newest output',
  '  /jobs stop <id>    Stop it and what it started',
  '  /jobs stop all     Stop every one',
]

/** "running 2m 14s", "exited 1 after 12s", "stopped after 3s". */
export function jobStatus(j: JobView, now = Date.now()): string {
  const took = formatDuration((j.endedAt ?? now) - j.startedAt)
  if (j.state === 'running') return `running ${took}`
  if (j.state === 'stopped') return `stopped after ${took}`
  return `exited ${j.exitCode ?? '?'} after ${took}`
}

/** One row of the list: knot, id, state, command. */
function row(j: JobView, now: number): string {
  const knot = j.state === 'running' ? '●' : '○'
  return `  ${knot} ${j.id.padEnd(6)} ${jobStatus(j, now).padEnd(20)} ${j.command.replace(/\s+/g, ' ')}`
}

/** /jobs with what came after it. The terminal sees every command of this process. */
export function jobsCommand(rest: string, jobs: BackgroundJobs = processJobs, now = Date.now()): JobsReply {
  const words = rest.trim().split(/\s+/).filter(Boolean)
  const all = jobs.list(undefined, true)

  if (!words.length || words[0] === 'list') {
    if (!all.length) {
      return {
        kind: 'info',
        title: 'background',
        lines: [
          'Nothing runs in the background.',
          '',
          'The agent starts a command there with run_shell and "background": true,',
          'for a dev server or a watcher. It asks first, like any other command.',
        ],
      }
    }
    const running = all.filter((j) => j.state === 'running').length
    return {
      kind: 'info',
      title: 'background',
      lines: [
        `**${running} running${all.length > running ? `, ${all.length - running} finished` : ''}**`,
        '',
        ...all.map((j) => row(j, now)),
        '',
        ...USAGE,
      ],
    }
  }

  if (words[0] === 'stop') {
    const target = words[1]
    if (!target) return { kind: 'error', text: 'Which one? /jobs stop <id>, or /jobs stop all.' }
    if (target === 'all') {
      const running = all.filter((j) => j.state === 'running')
      if (!running.length) return { kind: 'done', text: 'Nothing runs in the background.' }
      for (const j of running) jobs.stop(j.id, undefined, true)
      return { kind: 'done', text: `Stopped ${running.length} background command${running.length === 1 ? '' : 's'}.` }
    }
    const job = jobs.get(target, undefined, true)
    if (!job) return { kind: 'error', text: unknown(target, all) }
    if (job.state !== 'running') return { kind: 'done', text: `${job.id} is not running (${jobStatus(job, now)}).` }
    jobs.stop(job.id, undefined, true)
    return { kind: 'done', text: `Stopped ${job.id}: ${job.command}` }
  }

  const job = jobs.get(words[0], undefined, true)
  if (!job || words.length > 1) return { kind: 'error', text: job ? `Not understood: /jobs ${rest.trim()}. ${USAGE.map((u) => u.trim().split(/\s{2,}/)[0]).join(', ')}.` : unknown(words[0], all) }
  const out = (jobs.tail(job.id, undefined, 20_000, true) ?? '').replace(/\s+$/, '').split('\n')
  const shown = out.slice(-OUTPUT_LINES)
  return {
    kind: 'info',
    title: job.id,
    lines: [
      `**${job.command.replace(/\s+/g, ' ')}**`,
      `${jobStatus(job, now)}`,
      '',
      ...(shown.length && shown.some((l) => l.trim())
        ? [...(out.length > shown.length ? [`  (${out.length - shown.length} earlier lines)`] : []), ...shown.map((l) => `  ${l}`)]
        : ['  (no output yet)']),
      '',
      job.state === 'running' ? `  /jobs stop ${job.id}    Stop it` : '',
    ].filter((l, i, a) => !(l === '' && i === a.length - 1)),
  }
}

function unknown(id: string, all: JobView[]): string {
  return `No background command "${id}".${all.length ? ` There are: ${all.map((j) => j.id).join(', ')}.` : ' Nothing runs in the background.'}`
}

/** The footer's word for what runs in the background: "1 in background"; empty when nothing does. */
export function backgroundLabel(running: number): string {
  return running > 0 ? `${running} in background` : ''
}
