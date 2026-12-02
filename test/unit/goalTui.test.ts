import { describe, it, expect, beforeEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { GoalRunner, type GoalHost, type GoalJudge } from '../../src/core/goal'
import { goalCommand, goalFile, loadGoalFile, saveGoalFile } from '../../src/hooks/goalCommand'

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-goal-tui-'))
})

const judge: GoalJudge = { check: async () => ({ verdict: 'met', reason: 'ok' }) }

function runner() {
  const started: Array<[string, string]> = []
  let busy = false
  const h: GoalHost = {
    busy: () => busy, waiting: () => false, history: () => [], mode: () => 'build',
    start: (p, d) => { started.push([p, d]); busy = true },
    changed: () => {}, save: () => {},
  }
  return { r: new GoalRunner(h, judge), started, idle: () => { busy = false } }
}

describe('/goal in the terminal', () => {
  it('sets a goal: the answer comes first, the first step after it', () => {
    const { r, started } = runner()
    const reply = goalCommand(' fix the build --steps 4 --time 20m', r)
    expect(reply).toMatchObject({ kind: 'done', text: 'Goal set: fix the build\nBudget: 4 steps · 20m. After each step a short check asks whether it is reached; /goal pause stops it.' })
    expect(started).toHaveLength(0)
    if (reply.kind === 'done') reply.then?.()
    expect(started).toEqual([[expect.stringContaining('fix the build'), 'Goal: fix the build']])
    expect(r.view()).toMatchObject({ status: 'active', budget: { steps: 4, ms: 1_200_000 } })
  })

  it('shows, pauses, resumes and clears; says so when there is no goal', () => {
    const { r, started, idle } = runner()
    expect(goalCommand('', r)).toMatchObject({ kind: 'done', text: expect.stringMatching(/No goal/) })
    expect(goalCommand('pause', r)).toMatchObject({ kind: 'error' })
    expect(goalCommand('resume', r)).toMatchObject({ kind: 'error' })
    expect(goalCommand('clear', r)).toMatchObject({ kind: 'error' })
    r.set('ship it')
    idle()
    const pause = goalCommand('pause', r)
    if (pause.kind === 'done') pause.then?.()
    expect(r.view()!.status).toBe('paused')
    expect(goalCommand('', r)).toMatchObject({ text: expect.stringMatching(/Goal: ship it\npaused · step 0 of 20/) })
    const resume = goalCommand('resume', r)
    if (resume.kind === 'done') resume.then?.()
    expect(r.view()!.status).toBe('active')
    expect(started.at(-1)![1]).toBe('Goal resumed: ship it')
    const clear = goalCommand('clear', r)
    if (clear.kind === 'done') clear.then?.()
    expect(r.view()).toBeNull()
    expect(goalCommand('--steps 0 x', r)).toMatchObject({ kind: 'error' })
  })

  it('a used-up goal does not resume', () => {
    const { r } = runner()
    r.load({ text: 'big', status: 'exhausted', budget: { steps: 2 }, used: { steps: 2, ms: 0, tokens: 0 } })
    expect(goalCommand('resume', r)).toMatchObject({ kind: 'error', text: expect.stringMatching(/budget is used up/) })
  })
})

describe('the saved goal of a terminal session', () => {
  it('lives next to the session save, is written whole and removed when cleared', () => {
    const name = 'autosave-proj-1a2b3c4d'
    const file = goalFile(name)!
    expect(file).toBe(join(process.env.LOCALCODE_HOME!, '.localcode', 'sessions', `${name}.goal.json`))
    saveGoalFile(name, { text: 'x', status: 'active', budget: { steps: 3 }, used: { steps: 1, ms: 0, tokens: 0 }, createdAt: 1, updatedAt: 2 })
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ text: 'x', status: 'active' })
    // It comes back paused.
    const { r } = runner()
    r.load(loadGoalFile(name))
    expect(r.view()).toMatchObject({ text: 'x', status: 'paused', note: expect.stringMatching(/restarted/) })
    saveGoalFile(name, null)
    expect(existsSync(file)).toBe(false)
    expect(loadGoalFile(name)).toBeNull()
  })

  it('never leaves the sessions folder, whatever the name', () => {
    const file = goalFile('../../evil/..\\x')!
    expect(file.startsWith(join(process.env.LOCALCODE_HOME!, '.localcode', 'sessions'))).toBe(true)
    expect(file.slice(join(process.env.LOCALCODE_HOME!, '.localcode', 'sessions').length + 1)).toMatch(/^[\w.-]+\.goal\.json$/)
    expect(goalFile('...')).toBeNull()
  })

  it('a broken file is no goal', () => {
    const { r } = runner()
    r.load('{ not json')
    expect(r.view()).toBeNull()
  })
})
