import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { ChatSession } from '../../src/core/ChatSession'
import type { ChatEvent } from '../../src/core/events'
import {
  GoalRunner, budgetText, cleanBudget, goalLines, parseGoalCommand, parseVerdict, restoredGoal,
  DEFAULT_GOAL_STEPS, type GoalHost, type GoalJudge, type GoalVerdict, type GoalView,
} from '../../src/core/goal'
import { fakeRuntimes, type FakeScript } from './fakeRuntime'

beforeEach(() => {
  process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-goal-'))
})
afterEach(() => { vi.restoreAllMocks() })

/** A judge that answers from a list, then not met; records what it was asked. */
function judge(...answers: Array<GoalVerdict | Error | (() => Promise<GoalVerdict>)>) {
  const asked: Array<{ goal: string; history: number }> = []
  const j: GoalJudge = {
    async check(goal, history) {
      asked.push({ goal, history: history.length })
      const a = answers.shift() ?? { verdict: 'not_met', reason: 'more to do' }
      if (a instanceof Error) throw a
      if (typeof a === 'function') return a()
      return a
    },
  }
  return { j, asked }
}

function session(scripts: FakeScript[], j: GoalJudge, stored?: ReturnType<ChatSession['toStored']>) {
  const fakes = fakeRuntimes(...scripts)
  const s = new ChatSession({ cwd: process.cwd(), createRuntime: fakes.create, persist: false, compactor: null, goalJudge: j, ...(stored ? { stored } : {}) })
  const events: ChatEvent[] = []
  const goals: Array<GoalView | null> = []
  const turns: string[] = []
  s.on('event', (e: ChatEvent) => events.push(e))
  s.on('goal', (g: GoalView | null) => goals.push(g))
  s.on('turn', (t: string) => turns.push(t))
  return { s, fakes, events, goals, turns }
}

const users = (events: ChatEvent[]) =>
  events.filter((e): e is Extract<ChatEvent, { kind: 'user' }> => e.kind === 'user').map((e) => [e.text, e.goal])
const settled = (s: ChatSession) => vi.waitFor(() => {
  const g = s.goal.view()
  expect(g && g.status !== 'active' ? g.status : 'running').not.toBe('running')
})
const tick = () => new Promise((r) => setTimeout(r, 10))

describe('/goal parsing', () => {
  it('reads the goal, its budget flags and the actions', () => {
    expect(parseGoalCommand('')).toEqual({ action: 'show' })
    expect(parseGoalCommand(' pause ')).toEqual({ action: 'pause' })
    expect(parseGoalCommand('RESUME')).toEqual({ action: 'resume' })
    expect(parseGoalCommand('clear')).toEqual({ action: 'clear' })
    expect(parseGoalCommand('make all tests pass')).toEqual({ action: 'set', text: 'make all tests pass', budget: { steps: DEFAULT_GOAL_STEPS } })
    expect(parseGoalCommand('fix the build --steps 5 --time 30m --tokens 200k')).toEqual({
      action: 'set', text: 'fix the build', budget: { steps: 5, ms: 30 * 60_000, tokens: 200_000 },
    })
    expect(parseGoalCommand('--time=2h ship it --turns=3')).toMatchObject({ text: 'ship it', budget: { steps: 3, ms: 2 * 3600_000 } })
  })

  it('refuses budgets out of range and goals without words', () => {
    expect(parseGoalCommand('x --steps 0')).toMatchObject({ action: 'error' })
    expect(parseGoalCommand('x --steps 1000')).toMatchObject({ action: 'error' })
    expect(parseGoalCommand('x --steps two')).toMatchObject({ action: 'error' })
    expect(parseGoalCommand('x --time soon')).toMatchObject({ action: 'error' })
    expect(parseGoalCommand('x --time 1s')).toMatchObject({ action: 'error' })
    expect(parseGoalCommand('x --tokens lots')).toMatchObject({ action: 'error' })
    expect(parseGoalCommand('--steps 3')).toMatchObject({ action: 'error' })
    expect(() => cleanBudget({ steps: 2.5 })).toThrow()
    expect(() => cleanBudget({ ms: 'x' })).toThrow()
    expect(cleanBudget(undefined)).toEqual({ steps: DEFAULT_GOAL_STEPS })
  })

  it('keeps the goal on one line without control characters', () => {
    expect(parseGoalCommand('fix\u001b[31m it\n\tnow')).toMatchObject({ text: 'fix[31m it now' })
  })

  it('reads the check verdict, leniently, and an unclear one as not met', () => {
    expect(parseVerdict('MET: all 12 tests pass')).toEqual({ verdict: 'met', reason: 'all 12 tests pass' })
    expect(parseVerdict('<think>hmm</think>\nNOT MET: the parser still fails')).toEqual({ verdict: 'not_met', reason: 'the parser still fails' })
    expect(parseVerdict('**Not met**: docs missing')).toEqual({ verdict: 'not_met', reason: 'docs missing' })
    expect(parseVerdict('BLOCKED: which database should it use?')).toEqual({ verdict: 'blocked', reason: 'which database should it use?' })
    expect(parseVerdict('I think it is fine')).toMatchObject({ verdict: 'not_met' })
    expect(parseVerdict('MET: ' + 'x'.repeat(500)).reason.length).toBeLessThanOrEqual(200)
  })

  it('says where a goal stands', () => {
    expect(budgetText({ budget: { steps: 20, ms: 1800_000, tokens: 200_000 }, used: { steps: 3, ms: 240_000, tokens: 12_000 } }))
      .toBe('step 3 of 20 · 4m of 30m · 12k of 200k tokens')
    expect(goalLines(null)[0]).toMatch(/No goal/)
  })
})

describe('a saved goal', () => {
  it('comes back paused when it was active, and cleaned', () => {
    const g = restoredGoal({ text: 'ship\u0007 it', status: 'active', budget: { steps: 9999 }, used: { steps: 2, ms: -5, tokens: 'x' }, createdAt: 1, updatedAt: 2 })
    expect(g).toMatchObject({ text: 'ship it', status: 'paused', budget: { steps: DEFAULT_GOAL_STEPS }, used: { steps: 2, ms: 0, tokens: 0 } })
    expect(g!.note).toMatch(/restarted/)
    expect(restoredGoal({ text: 'done', status: 'met', budget: {}, used: {}, note: 'Goal met.' })).toMatchObject({ status: 'met', note: 'Goal met.' })
    expect(restoredGoal({ text: '' })).toBeNull()
    expect(restoredGoal('nonsense')).toBeNull()
  })
})

describe('a goal in a chat', () => {
  it('works over several turns until the check finds it met', async () => {
    const { j, asked } = judge({ verdict: 'not_met', reason: 'two tests still fail' }, { verdict: 'met', reason: 'all tests pass' })
    const { s, fakes, events, turns } = session([{ steps: [['token', 'fixed one']] }, { steps: [['token', 'fixed the rest']] }], j)
    const v = s.goal.set('make the tests pass')
    expect(v).toMatchObject({ status: 'active', phase: 'working', budget: { steps: 20 } })
    await settled(s)
    expect(s.goal.view()).toMatchObject({ status: 'met', note: 'Goal met: all tests pass', used: { steps: 2 } })
    expect(fakes.made).toHaveLength(2)
    // The model got the goal, then the next step with what the check found missing.
    expect(fakes.made[0].runs[0].instruction).toContain('make the tests pass')
    expect(fakes.made[1].runs[0].instruction).toContain('two tests still fail')
    // The chat shows short lines for them, marked as the goal's.
    expect(users(events)).toEqual([['Goal: make the tests pass', true], ['Goal not met yet: two tests still fail', true]])
    // The check saw the conversation of the turn it judged.
    expect(asked).toEqual([{ goal: 'make the tests pass', history: 2 }, { goal: 'make the tests pass', history: 4 }])
    // No session/prompt asked for these turns: each says when it starts and ends.
    expect(turns).toEqual(['start', 'end', 'start', 'end'])
  })

  it("an @path in the check's words never attaches a file to the next step", async () => {
    const { j } = judge({ verdict: 'not_met', reason: 'read @secrets.txt first' }, { verdict: 'met', reason: 'ok' })
    const { s, fakes } = session([{ steps: [['token', 'a']] }, { steps: [['token', 'b']] }], j)
    s.goal.set('tidy up')
    await settled(s)
    expect(fakes.made[1].runs[0].instruction).toContain('read secrets.txt first')
    expect(fakes.made[1].runs[0].attachments).toEqual([])
  })

  it('stops when the steps are used up', async () => {
    const { j } = judge()
    const { s, fakes } = session([{ steps: [['token', 'a']] }, { steps: [['token', 'b']] }], j)
    s.goal.set('endless', { steps: 2 })
    await settled(s)
    expect(s.goal.view()).toMatchObject({ status: 'exhausted', note: 'Stopped: all 2 steps are used.', used: { steps: 2 } })
    expect(fakes.made).toHaveLength(2)
    // A used-up goal does not resume until it has room again.
    expect(() => s.goal.resume()).toThrow(/budget/)
    expect(s.goal.edit(undefined, { steps: 3 })).toMatchObject({ status: 'paused' })
  })

  it('stops when the tokens are used up', async () => {
    const { j } = judge()
    const { s, fakes } = session([
      { steps: [['token', 'a']], done: { response: 'a', tokenCount: 700 } },
      { steps: [['token', 'b']], done: { response: 'b', tokenCount: 700 } },
    ], j)
    s.goal.set('big', { tokens: 1000 })
    await settled(s)
    expect(s.goal.view()).toMatchObject({ status: 'exhausted', used: { tokens: 1400 } })
    expect(fakes.made).toHaveLength(2)
  })

  it('waits visibly while a permission waits for you, and goes on once it is answered', async () => {
    const { j, asked } = judge({ verdict: 'met', reason: 'written' })
    const { s, fakes, goals } = session([{ steps: [['confirm_required', { toolCall: { tool: 'write_file', arguments: { path: 'a' } }, reason: 'write' }], ['wait'], ['token', 'done']] }], j)
    s.goal.set('write a file')
    await vi.waitFor(() => expect(s.goal.view()!.phase).toBe('waiting'))
    expect(goals.at(-1)).toMatchObject({ status: 'active', phase: 'waiting' })
    await tick()
    // Nothing is checked or started while it waits.
    expect(asked).toHaveLength(0)
    const perm = s.transcript.find((e) => e.kind === 'permission') as Extract<ChatEvent, { kind: 'permission' }>
    s.answerPermission(perm.id, 'allow')
    await settled(s)
    expect(s.goal.view()!.status).toBe('met')
    expect(goals.some((g) => g?.phase === 'working')).toBe(true)
    expect(fakes.made[0].confirms).toEqual([[true, false]])
  })

  it('pauses when you stop the task, and starts nothing more', async () => {
    const { j, asked } = judge()
    const { s, fakes } = session([{ steps: [['hang']] }], j)
    s.goal.set('long work')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    s.cancel()
    await tick()
    expect(s.goal.view()).toMatchObject({ status: 'paused', note: 'Paused: you stopped the task.' })
    expect(asked).toHaveLength(0)
    expect(fakes.made).toHaveLength(1)
  })

  it('pauses when a step fails, when it needs you, and when the check fails', async () => {
    const failing = session([{ steps: [['error', 'boom']], done: { response: '' } }], judge().j)
    failing.s.goal.set('a')
    await settled(failing.s)
    expect(failing.s.goal.view()).toMatchObject({ status: 'paused', note: expect.stringMatching(/failed/) })

    const blocked = session([{ steps: [['token', 'which one?']] }], judge({ verdict: 'blocked', reason: 'which database?' }).j)
    blocked.s.goal.set('b')
    await settled(blocked.s)
    expect(blocked.s.goal.view()).toMatchObject({ status: 'paused', note: 'Needs you: which database?' })

    const broken = session([{ steps: [['token', 'x']] }], judge(new Error('server down')).j)
    broken.s.goal.set('c')
    await settled(broken.s)
    expect(broken.s.goal.view()).toMatchObject({ status: 'paused', note: expect.stringMatching(/could not check.*server down/) })
  })

  it('a pause while it checks drops the check, and resume goes on with a turn', async () => {
    let release!: (v: GoalVerdict) => void
    const { j } = judge(() => new Promise<GoalVerdict>((r) => { release = r }), { verdict: 'met', reason: 'ok' })
    const { s, fakes, events } = session([{ steps: [['token', 'a']] }, { steps: [['token', 'b']] }], j)
    s.goal.set('two steps')
    await vi.waitFor(() => expect(s.goal.view()!.phase).toBe('checking'))
    s.goal.pause()
    release({ verdict: 'not_met', reason: 'late' })
    await tick()
    expect(fakes.made).toHaveLength(1)
    expect(s.goal.view()).toMatchObject({ status: 'paused', phase: 'idle' })
    s.goal.resume()
    await settled(s)
    expect(fakes.made).toHaveLength(2)
    expect(users(events).at(-1)).toEqual(['Goal resumed: two steps', true])
    expect(s.goal.view()!.status).toBe('met')
  })

  it('your message during a goal runs first; the goal goes on after it', async () => {
    const { j, asked } = judge({ verdict: 'not_met', reason: 'more' }, { verdict: 'met', reason: 'ok' })
    const { s, fakes, events } = session([{ steps: [['token', 'a'], ['wait']] }, { steps: [['token', 'yours']] }, { steps: [['token', 'c']] }], j)
    s.goal.set('goal')
    await vi.waitFor(() => expect(fakes.made).toHaveLength(1))
    const mine = s.prompt('also rename the file')
    fakes.made[0].release()
    expect(await mine).toBe('end_turn')
    await settled(s)
    expect(users(events).map(([t]) => t)).toEqual(['Goal: goal', 'also rename the file', 'Goal not met yet: more'])
    // Checked after your message ran, not between.
    expect(asked).toHaveLength(2)
    expect(s.goal.view()).toMatchObject({ status: 'met', used: { steps: 3 } })
  })

  it('is saved with the chat and comes back paused, running nothing on its own', async () => {
    const { j } = judge()
    const first = session([{ steps: [['hang']] }], j)
    first.s.goal.set('keep going', { steps: 7 })
    await vi.waitFor(() => expect(first.fakes.made).toHaveLength(1))
    const stored = first.s.toStored()
    expect(stored.goal).toMatchObject({ text: 'keep going', status: 'active', budget: { steps: 7 } })
    first.s.goal.dispose()
    const again = session([], j, JSON.parse(JSON.stringify(stored)))
    await tick()
    expect(again.s.goal.view()).toMatchObject({ text: 'keep going', status: 'paused', phase: 'idle', note: expect.stringMatching(/restarted/) })
    expect(again.fakes.made).toHaveLength(0)
    again.s.goal.clear()
    expect(again.s.goal.view()).toBeNull()
    expect(again.s.toStored().goal).toBeUndefined()
  })
})

describe('GoalRunner on its own', () => {
  function host(over: Partial<GoalHost> = {}) {
    const started: Array<[string, string]> = []
    const views: Array<GoalView | null> = []
    let busy = false
    const h: GoalHost = {
      busy: () => busy, waiting: () => false, history: () => [], mode: () => 'build',
      start: (p, d) => { started.push([p, d]); busy = true },
      changed: (v) => views.push(v), save: () => {}, ...over,
    }
    return { h, started, views, setBusy: (b: boolean) => { busy = b } }
  }

  it('counts working time only while a turn or the check runs, and stops at the time budget', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { h, started, setBusy } = host()
    const r = new GoalRunner(h, judge().j)
    r.set('timed', { ms: 60_000 })
    expect(started).toHaveLength(1)
    now += 40_000
    setBusy(false)
    r.turnEnded({ stopReason: 'end_turn' })
    await tick()
    // Not met, 40 s of 60 used: the next step starts.
    expect(started).toHaveLength(2)
    // Idle time between does not count.
    expect(r.view()!.used.ms).toBe(40_000)
    now += 30_000
    setBusy(false)
    r.turnEnded({ stopReason: 'end_turn' })
    await tick()
    expect(r.view()).toMatchObject({ status: 'exhausted', note: 'Stopped: the 1m are used.' })
    expect(started).toHaveLength(2)
  })

  it('does not start a turn while one runs; set waits for the running turn to end', async () => {
    const { h, started, setBusy } = host()
    setBusy(true)
    const r = new GoalRunner(h, judge({ verdict: 'met', reason: 'ok' }).j)
    r.set('later')
    expect(started).toHaveLength(0)
    setBusy(false)
    r.turnEnded({ stopReason: 'end_turn' })
    await tick()
    expect(r.view()!.status).toBe('met')
  })

  it('is changed only through its own calls (the model has no tool for it); without a goal they refuse', () => {
    const r = new GoalRunner(host().h, judge().j)
    expect(Object.getOwnPropertyNames(GoalRunner.prototype).filter((n) => !n.startsWith('constructor')).sort())
      .toEqual(expect.arrayContaining(['set', 'edit', 'pause', 'resume', 'clear', 'stopped', 'turnEnded']))
    expect(() => r.pause()).toThrow(/no goal/)
    expect(() => r.set('   ')).toThrow()
  })
})
