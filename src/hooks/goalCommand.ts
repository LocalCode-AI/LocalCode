// /goal in the terminal (core/goal.ts): set, show, pause, resume or clear the
// goal of this chat. The words come from here so the command and its tests
// share them. The goal is saved next to the folder's automatic session save, so
// /continue and --continue bring it back (paused).

import * as fs from 'fs'
import * as path from 'path'
import { localcodeHome } from '../shared/home'
import { budgetSpent, goalLines, goalSetLines, parseGoalCommand, type GoalRunner, type StoredGoal } from '../core/goal'

export type GoalReply =
  | { kind: 'done'; text: string; then?: () => void }
  | { kind: 'error'; text: string }

/** /goal with what came after it. `then` runs after the reply is shown (it may start a turn). */
export function goalCommand(rest: string, runner: GoalRunner): GoalReply {
  const cmd = parseGoalCommand(rest)
  const v = runner.view()
  switch (cmd.action) {
    case 'show': return { kind: 'done', text: goalLines(v).join('\n') }
    case 'error': return { kind: 'error', text: cmd.text }
    case 'pause':
      if (!v) return { kind: 'error', text: goalLines(null)[0] }
      if (v.status !== 'active') return { kind: 'done', text: goalLines(v).join('\n') }
      return { kind: 'done', text: 'Goal paused. It stops after the running step. /goal resume goes on.', then: () => runner.pause() }
    case 'resume':
      if (!v) return { kind: 'error', text: goalLines(null)[0] }
      if (v.status === 'active') return { kind: 'done', text: goalLines(v).join('\n') }
      if (budgetSpent(v)) return { kind: 'error', text: 'The budget is used up. Set the goal again with more steps, time or tokens.' }
      return { kind: 'done', text: `Going on: ${v.text}`, then: () => runner.resume() }
    case 'clear':
      if (!v) return { kind: 'error', text: goalLines(null)[0] }
      return { kind: 'done', text: 'Goal cleared.', then: () => runner.clear() }
    case 'set':
      return {
        kind: 'done',
        text: goalSetLines(cmd.text, cmd.budget).join('\n'),
        then: () => runner.set(cmd.text, cmd.budget),
      }
  }
}

/** Where the goal of the session saved as `name` lives (next to it, in the sessions folder). */
export function goalFile(name: string): string | null {
  const safe = name.trim().replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(0, 80)
  return safe ? path.join(localcodeHome(), 'sessions', `${safe}.goal.json`) : null
}

/** Saves the goal of session `name`, or removes it (null). Best effort, written whole. */
export function saveGoalFile(name: string, goal: StoredGoal | null): void {
  const file = goalFile(name)
  if (!file) return
  try {
    if (!goal) {
      fs.rmSync(file, { force: true })
      return
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(goal), 'utf-8')
    fs.renameSync(tmp, file)
  } catch {
    // A full or read-only disk must not stop the chat.
  }
}

/** The saved goal of session `name`, as saved (GoalRunner.load makes an active one paused); null when none. */
export function loadGoalFile(name: string): unknown {
  const file = goalFile(name)
  if (!file) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}
