// Automations: tasks LocalCode runs on a schedule while the desktop app is open. Their times are
// local wall-clock times (summer time included), a time missed while LocalCode was closed is caught
// up once, a run never allows silently what its list does not name, and a page that reloads during
// a run sees it running, gets its open question again and hears its end.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

// Local times are Berlin's here, with its summer time; one test switches to New York.
process.env.TZ = 'Europe/Berlin'
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-automations-'))
const { nextRun, parseSchedule, scheduleText } = await import('../../src/automations/schedule')
const store = await import('../../src/automations/store')
const { Scheduler, dueAutomations, ClockLock, LATE_MS } = await import('../../src/automations/scheduler')
const { allowsWithoutAsking, runTitle } = await import('../../src/automations/run')
const { parseAddArgs, runAutomationsCli, parseLocalDateTime } = await import('../../src/automations/cli')
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { loadChat } = await import('../../src/core/chatStore')
const { Presence } = await import('../../src/hub/presence')

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime()
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString())
let cwd = ''

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'lc-automations-work-'))
  rmSync(store.automationsFile(), { force: true })
})

describe('schedule', () => {
  it('checks what it is given', () => {
    expect(parseSchedule({ kind: 'daily', time: '9:00' })).toHaveProperty('error')
    expect(parseSchedule({ kind: 'daily', time: '24:00' })).toHaveProperty('error')
    expect(parseSchedule({ kind: 'daily', time: '09:05' })).toEqual({ kind: 'daily', time: '09:05' })
    expect(parseSchedule({ kind: 'hours', every: 0 })).toHaveProperty('error')
    expect(parseSchedule({ kind: 'hours', every: 25 })).toHaveProperty('error')
    expect(parseSchedule({ kind: 'hours', every: 1.5 })).toHaveProperty('error')
    expect(parseSchedule({ kind: 'cron', expr: '* * * * *' })).toHaveProperty('error')
    expect(parseSchedule('0 9 * * *')).toHaveProperty('error')
    expect(parseSchedule({ kind: 'once', at: 'tomorrow' })).toHaveProperty('error')
  })

  it('runs daily at the local time, the next day once today is past', () => {
    const s = { kind: 'daily' as const, time: '09:00' }
    expect(nextRun(s, local(2026, 12, 2, 8, 0))).toBe(local(2026, 12, 2, 9, 0))
    expect(nextRun(s, local(2026, 12, 2, 9, 0))).toBe(local(2026, 12, 3, 9, 0))
  })

  it('skips the weekend on weekdays', () => {
    const s = { kind: 'weekdays' as const, time: '09:00' }
    // 2026-12-04 is a Friday.
    expect(nextRun(s, local(2026, 12, 4, 10, 0))).toBe(local(2026, 12, 7, 9, 0))
    expect(new Date(nextRun(s, local(2026, 12, 5, 12, 0))!).getDay()).toBe(1)
  })

  it('runs a time the spring change skips when the clock passes it, and a time the autumn change repeats once', () => {
    const s = { kind: 'daily' as const, time: '02:30' }
    // 2026-03-29: Berlin goes from 02:00 to 03:00; 02:30 does not exist and runs at 03:30 summer time.
    const spring = nextRun(s, local(2026, 3, 29, 0, 0))!
    expect(iso(spring)).toBe('2026-03-29T01:30:00.000Z')
    // 2026-10-25: 02:00 to 03:00 comes twice. It runs once, then the next day.
    const autumn = nextRun(s, local(2026, 10, 25, 0, 0))!
    const after = nextRun(s, autumn)!
    expect(new Date(after).getDate()).toBe(26)
    expect(after - autumn).toBe(25 * 3_600_000)
  })

  it('keeps 09:00 local across the change, so a day is 23 or 25 hours then', () => {
    const s = { kind: 'daily' as const, time: '09:00' }
    const before = nextRun(s, local(2026, 3, 28, 8, 0))!
    expect(nextRun(s, before)! - before).toBe(23 * 3_600_000)
    expect(new Date(nextRun(s, before)!).getHours()).toBe(9)
  })

  it('follows the time zone of the computer', () => {
    const at = Date.UTC(2026, 11, 2, 12, 0)
    const s = { kind: 'daily' as const, time: '09:00' }
    const berlin = nextRun(s, at)
    process.env.TZ = 'America/New_York'
    try {
      const ny = nextRun(s, at)
      expect(iso(berlin)).toBe('2026-12-03T08:00:00.000Z')
      expect(iso(ny)).toBe('2026-12-02T14:00:00.000Z')
    } finally {
      process.env.TZ = 'Europe/Berlin'
    }
  })

  it('counts every N hours in real hours, across the summer time change too', () => {
    const from = local(2026, 3, 29, 0, 0)
    const s = { kind: 'hours' as const, every: 4, from }
    expect(nextRun(s, from)).toBe(from + 4 * 3_600_000)
    expect(nextRun(s, from + 5 * 3_600_000)).toBe(from + 8 * 3_600_000)
    expect(nextRun(s, from - 1)).toBe(from)
  })

  it('runs once, then never again', () => {
    const at = local(2026, 12, 24, 18, 0)
    expect(nextRun({ kind: 'once', at }, at - 1)).toBe(at)
    expect(nextRun({ kind: 'once', at }, at)).toBeNull()
    expect(scheduleText({ kind: 'once', at })).toBe('Once on 2026-12-24 18:00')
    expect(scheduleText({ kind: 'hours', every: 1, from: 0 })).toBe('Every hour')
  })
})

describe('the store', () => {
  const daily = { kind: 'daily', time: '09:00' }

  it('adds, edits and removes; a new schedule counts from now', () => {
    const t0 = local(2026, 12, 1, 12, 0)
    const a = store.addAutomation({ name: 'Nightly', cwd, prompt: 'check the build', schedule: daily, allow: ['edit', ' npm test ', 'edit'] }, t0)
    expect(a).toMatchObject({ name: 'Nightly', mode: 'build', enabled: true, allow: ['edit', 'npm test'], handled: t0 })
    const t1 = t0 + 3_600_000
    const b = store.editAutomation(a.id, { schedule: { kind: 'weekdays', time: '08:00' } }, t1)
    expect(b).toMatchObject({ handled: t1, prompt: 'check the build' })
    const c = store.editAutomation(a.id, { name: 'Morning' }, t1 + 1)
    expect(c.handled).toBe(t1)
    expect(store.removeAutomation(a.id)).toBe(true)
    expect(store.readAutomations().automations).toEqual([])
  })

  it('refuses what it cannot run, in a sentence', () => {
    const add = (o: object) => () => store.addAutomation({ name: 'x', cwd, prompt: 'p', schedule: daily, ...o })
    expect(add({ cwd: 'relative/path' })).toThrow(/absolute/)
    expect(add({ cwd: join(cwd, 'gone') })).toThrow(/does not exist/)
    expect(add({ prompt: '  ' })).toThrow(/prompt is required/)
    expect(add({ prompt: '/compact' })).toThrow(/cannot run as an automation/)
    expect(add({ prompt: '/goal ship it' })).toThrow(/cannot run as an automation/)
    expect(add({ schedule: { kind: 'once', at: Date.now() - 1000 } })).toThrow(/passed/)
    expect(add({ mode: 'debug' })).toThrow(/build or plan/)
    expect(add({ name: 'bad\u001b[2Jname' })).toThrow(/control/)
    expect(add({ allow: 'edit' })).toThrow(/list/)
    // /review and your own commands are fine.
    expect(add({ prompt: '/review' })()).toMatchObject({ prompt: '/review' })
    expect(() => store.addAutomation({ name: 'X', cwd, prompt: 'p', schedule: daily })).toThrow(/named X already/)
  })

  it('never writes over a file it cannot read', () => {
    writeFileSync(store.automationsFile(), '{ broken', 'utf-8')
    expect(store.readAutomations().error).toMatch(/not valid/)
    expect(() => store.addAutomation({ name: 'x', cwd, prompt: 'p', schedule: daily })).toThrow(/not valid/)
    expect(readFileSync(store.automationsFile(), 'utf-8')).toBe('{ broken')
  })

  it('keeps the newest runs, and ends runs a closed LocalCode left marked as running', () => {
    const a = store.addAutomation({ name: 'r', cwd, prompt: 'p', schedule: daily })
    for (let i = 0; i < store.RUNS_KEPT + 5; i++) store.startRunRecord(a.id, { at: i, chatId: null, result: 'done', by: 'manual' })
    const stale = store.startRunRecord(a.id, { at: 99, chatId: 'c_x', result: 'running', by: 'schedule', pid: 999_999_99 })!
    const mine = store.startRunRecord(a.id, { at: 100, chatId: 'c_y', result: 'running', by: 'schedule', pid: process.pid })!
    store.closeStaleRuns(new Set([mine.id]))
    const runs = store.readAutomations().automations[0].runs
    expect(runs).toHaveLength(store.RUNS_KEPT)
    expect(runs.find((r) => r.id === stale.id)).toMatchObject({ result: 'cancelled', note: 'LocalCode stopped during the run.' })
    expect(runs.find((r) => r.id === mine.id)).toMatchObject({ result: 'running' })
  })
})

describe('the clock', () => {
  const at9 = (d: number) => local(2026, 12, d, 9, 0)

  it('catches up a time missed while LocalCode was closed once, however many passed', () => {
    const a = store.addAutomation({ name: 'daily', cwd, prompt: 'p', schedule: { kind: 'daily', time: '09:00' } }, at9(1) - 3_600_000)
    // Three days later: three times passed; it runs once, marked as a late run of the first.
    const due = dueAutomations(store.readAutomations().automations, at9(4) + 3_600_000)
    expect(due).toHaveLength(1)
    expect(due[0]).toMatchObject({ slot: at9(1), missed: true })
    // On time: not missed.
    expect(dueAutomations([{ ...a, handled: at9(4) - 1 }], at9(4) + 1000)[0]).toMatchObject({ missed: false })
    expect(dueAutomations([{ ...a, handled: at9(4) - 1 }], at9(4) + LATE_MS + 1)[0]).toMatchObject({ missed: true })
    // Off: nothing.
    expect(dueAutomations([{ ...a, enabled: false }], at9(4) + 1000)).toEqual([])
  })

  it('runs what is due once, marks it, and waits for the next time', () => {
    store.addAutomation({ name: 'hourly', cwd, prompt: 'p', schedule: { kind: 'hours', every: 1, from: 0 } }, 0)
    let now = 10 * 3_600_000 + 60_000
    const timers: Array<{ fn: () => void; ms: number }> = []
    const runs: any[] = []
    const clock = new Scheduler({
      lock: false, now: () => now,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
      clearTimer: () => {},
      run: (due) => { runs.push(due); store.markHandled(due.automation.id, now) },
    })
    clock.start()
    expect(runs).toHaveLength(1)
    expect(runs[0].missed).toBe(true)
    // The next look is due before the next full hour.
    expect(timers.at(-1)!.ms).toBeLessThanOrEqual(30_000)
    timers.at(-1)!.fn()
    expect(runs).toHaveLength(1)
    now = 11 * 3_600_000 + 1000
    timers.at(-1)!.fn()
    expect(runs).toHaveLength(2)
    expect(runs[1].missed).toBe(false)
    clock.stop()
  })

  it('is kept by one process only: a second clock waits while the first holds the lock', () => {
    const one = new ClockLock()
    const two = new ClockLock()
    expect(one.take()).toBe(true)
    expect(two.take()).toBe(false)
    one.release()
    expect(two.take()).toBe(true)
    two.release()
  })
})

describe('what a run may do without asking', () => {
  const ev = (tool: string, args: Record<string, unknown>, extra: object = {}) =>
    ({ kind: 'permission', id: 't1', tool, args, reason: 'r', dangerous: false, ...extra }) as any

  it('allows only what its list names, never a dangerous command, never another agent', () => {
    expect(allowsWithoutAsking([], ev('write_file', { path: 'a' }))).toBe(false)
    expect(allowsWithoutAsking(['edit'], ev('write_file', { path: 'a' }))).toBe(true)
    expect(allowsWithoutAsking(['edit'], ev('run_shell', { command: 'npm test' }))).toBe(false)
    expect(allowsWithoutAsking(['npm test'], ev('run_shell', { command: 'npm test' }))).toBe(true)
    expect(allowsWithoutAsking(['npm test'], ev('run_shell', { command: 'npm test && rm -rf /' }))).toBe(false)
    expect(allowsWithoutAsking(['shell'], ev('run_shell', { command: 'rm -rf build' }, { dangerous: true }))).toBe(false)
    expect(allowsWithoutAsking(['edit'], ev('write_file', { path: 'a' }, { from: 'other-agent' }))).toBe(false)
  })

  it('names the chat after the automation and the time', () => {
    expect(runTitle('Nightly', local(2026, 12, 2, 9, 5))).toBe('Automation: Nightly, 2026-12-02 09:05')
  })
})

describe('localcode automations', () => {
  const io = () => {
    const o = { out: '', err: '' }
    return { o, io: { out: (s: string) => { o.out += s }, err: (s: string) => { o.err += s } } }
  }

  it('reads add arguments, and says what is wrong', () => {
    expect(parseAddArgs(['Nightly', 'review', '--prompt', 'review it', '--daily', '09:00', '--allow', 'edit', '--mode', 'plan'], cwd)).toEqual({
      input: { name: 'Nightly review', cwd, prompt: 'review it', schedule: { kind: 'daily', time: '09:00' }, mode: 'plan', allow: ['edit'], enabled: true },
    })
    expect(parseAddArgs(['x', '--prompt', 'p', '--every', '4h'], cwd)).toMatchObject({ input: { schedule: { kind: 'hours', every: 4 } } })
    expect(parseAddArgs(['x', '--prompt', 'p'], cwd)).toEqual({ error: expect.stringMatching(/when it runs/) })
    expect(parseAddArgs(['x', '--prompt', 'p', '--daily', '09:00', '--every', '2'], cwd)).toEqual({ error: expect.stringMatching(/one of/) })
    expect(parseAddArgs(['--prompt', 'p', '--daily', '09:00'], cwd)).toEqual({ error: expect.stringMatching(/name/) })
    expect(parseAddArgs(['x', '--prompt', 'p', '--cron', '* * *'], cwd)).toEqual({ error: 'Unknown option --cron.' })
    expect(parseLocalDateTime('2026-02-31 10:00')).toBeNaN()
    expect(parseLocalDateTime('2026-12-24 18:00')).toBe(local(2026, 12, 24, 18, 0))
  })

  it('adds, lists and removes', async () => {
    const a = io()
    expect(await runAutomationsCli(['add', 'Nightly', '--prompt', 'p', '--daily', '09:00', '--cwd', cwd], a.io, { cwd })).toBe(0)
    expect(a.o.out).toMatch(/^Added Nightly: Daily at 09:00, next /)
    const l = io()
    expect(await runAutomationsCli(['list'], l.io, { cwd })).toBe(0)
    expect(l.o.out).toMatch(/Nightly\s+Daily at 09:00\s+next \d{4}-\d\d-\d\d 09:00\s+not run yet/)
    const r = io()
    expect(await runAutomationsCli(['remove', 'nightly'], r.io, { cwd })).toBe(0)
    expect(store.readAutomations().automations).toEqual([])
    expect(await runAutomationsCli(['remove', 'nightly'], io().io, { cwd })).toBe(1)
    expect(await runAutomationsCli(['frobnicate'], io().io, { cwd })).toBe(2)
  })

  it('runs one now: what it may do runs, the rest is denied and said, and the chat stays', async () => {
    const write = { tool: 'write_file', arguments: { path: 'a.txt', content: 'x' } }
    const shell = { tool: 'run_shell', arguments: { command: 'npm publish' } }
    const fakes = fakeRuntimes({
      steps: [
        ['confirm_required', { toolCall: write, reason: 'r', dangerous: false }], ['wait'],
        ['tool_call', { toolCall: write }], ['tool_result', { toolCall: write, result: { success: true, output: 'ok' } }],
        ['confirm_required', { toolCall: shell, reason: 'r', dangerous: false }], ['wait'],
        ['token', 'Done.'],
      ],
    })
    const a = store.addAutomation({ name: 'Release', cwd, prompt: 'ship it', schedule: { kind: 'daily', time: '09:00' }, allow: ['edit'] })
    const r = io()
    const code = await runAutomationsCli(['run', 'Release'], r.io, { cwd, createRuntime: fakes.create })
    expect(code).toBe(1)
    expect(fakes.made[0].confirms.map((c) => c[0])).toEqual([true, false])
    expect(r.o.err).toMatch(/Not allowed without asking: .*npm publish/)
    const run = store.readAutomations().automations.find((x) => x.id === a.id)!.runs[0]
    expect(run).toMatchObject({ result: 'done', by: 'cli', note: expect.stringMatching(/Not allowed/) })
    expect(run).not.toHaveProperty('pid')
    const chat = loadChat(run.chatId!)!
    expect(chat.title).toMatch(/^Automation: Release, /)
    expect(chat.transcript.some((e) => e.kind === 'notice' && /Runs without asking: edit/.test(e.text))).toBe(true)
  })
})

// ── over ACP ─────────────────────────────────────────────────────────────────

const servers: Array<{ shutdown(): void }> = []
const presences: Array<{ close(): Promise<void> }> = []
afterEach(async () => {
  for (const s of servers.splice(0)) s.shutdown()
  await Promise.all(presences.splice(0).map((p) => p.close()))
})

const until = async (pred: () => boolean, ms = 8000) => {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 15))
  }
}

const write = { tool: 'write_file', arguments: { path: 'a.txt', content: 'x' } }
const shell = { tool: 'run_shell', arguments: { command: 'npm publish' } }
const asksFor = (...calls: Array<{ tool: string; arguments: Record<string, unknown> }>): FakeScript => ({
  steps: [
    ...calls.flatMap((call) => [
      ['confirm_required', { toolCall: call, reason: 'r', dangerous: false }],
      ['wait'],
      ['tool_call', { toolCall: call }],
      ['tool_result', { toolCall: call, result: { success: true, output: 'ok' } }],
    ] as FakeScript['steps']),
    ['token', 'All done.'],
  ],
})

function agent(scripts: FakeScript[], clock?: any) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const made: FakeRuntime[] = []
  const fakes = fakeRuntimes(...scripts)
  const presence = new Presence({ enabled: () => false })
  presences.push(presence)
  servers.push(startAcpServer(toServer, toClient, {
    presence,
    automationClock: clock ?? false,
    createSession: (o) => new ChatSession({ ...o, createRuntime: (p) => { const r = fakes.create(); made.push(r); return r } }),
  }))
  const page = (answer: (q: any) => unknown = () => new Promise(() => {})) => {
    const peer = new RpcPeer(toClient, toServer)
    const seen: Array<{ method: string; params: any }> = []
    const asked: any[] = []
    for (const m of ['_localcode/turn', '_localcode/automations/run', '_localcode/automations/changed', 'session/update']) {
      peer.onNotification(m, (p: any) => seen.push({ method: m, params: p }))
    }
    peer.onRequest('session/request_permission', (q: any) => { asked.push(q); return answer(q) })
    const runs = () => seen.filter((x) => x.method === '_localcode/automations/run').map((x) => x.params)
    return { peer, seen, asked, runs }
  }
  return { page, made }
}

describe('automations over ACP', () => {
  it('saves, lists and refuses bad input in a sentence', async () => {
    const { page } = agent([])
    const p = page()
    await p.peer.request('initialize', { protocolVersion: 1 })
    const saved: any = await p.peer.request('_localcode/automations/save', { name: 'Docs', cwd, prompt: 'update docs', schedule: { kind: 'weekdays', time: '07:30' }, allow: ['edit'] })
    expect(saved.automation).toMatchObject({ name: 'Docs', when: 'Weekdays at 07:30', running: null, enabled: true })
    expect(typeof saved.automation.next).toBe('number')
    expect(saved.automation).not.toHaveProperty('handled')
    await expect(p.peer.request('_localcode/automations/save', { name: 'x', cwd: 'nope', prompt: 'p', schedule: { kind: 'daily', time: '09:00' } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/absolute/) })
    const off: any = await p.peer.request('_localcode/automations/set', { id: saved.automation.id, enabled: false })
    expect(off.automation).toMatchObject({ enabled: false, next: null })
    const list: any = await p.peer.request('_localcode/automations/list')
    expect(list).toMatchObject({ clock: false, automations: [{ name: 'Docs' }] })
    await p.peer.request('_localcode/automations/delete', { id: saved.automation.id })
    await expect(p.peer.request('_localcode/automations/run', { id: saved.automation.id })).rejects.toMatchObject({ code: -32002 })
    await expect(p.peer.request('_localcode/automations/run', { id: '../../etc/passwd' })).rejects.toMatchObject({ message: 'id is required' })
  })

  it('runs now in a new chat: what it may do runs at once, the rest asks you and is never allowed silently', async () => {
    const { page, made } = agent([asksFor(write, shell)])
    const p = page(() => ({ outcome: { outcome: 'selected', optionId: 'deny' } }))
    await p.peer.request('initialize', { protocolVersion: 1 })
    const { automation: a }: any = await p.peer.request('_localcode/automations/save', { name: 'Ship', cwd, prompt: 'ship it', schedule: { kind: 'daily', time: '09:00' }, allow: ['edit'] })
    const { chatId }: any = await p.peer.request('_localcode/automations/run', { id: a.id })
    await until(() => p.runs().some((r) => r.state === 'end'))
    const [startN, endN] = p.runs()
    expect(startN).toMatchObject({ automationId: a.id, chatId, state: 'start', chat: { id: chatId, title: expect.stringMatching(/^Automation: Ship, /), kind: 'code' } })
    expect(endN).toMatchObject({ state: 'end', result: 'done' })
    // The summary came before the turn started, so a client knows the chat by then.
    const order = p.seen.filter((x) => x.method !== 'session/update').map((x) => x.method === '_localcode/turn' ? `turn:${x.params.state}` : x.method === '_localcode/automations/run' ? `run:${x.params.state}` : 'changed')
    expect(order.indexOf('run:start')).toBeLessThan(order.indexOf('turn:start'))
    expect(order.indexOf('turn:end')).toBeLessThan(order.indexOf('run:end'))
    // edit ran without a question; the shell command was asked, and denied by you.
    expect(p.asked).toHaveLength(1)
    expect(made[0].confirms.map((c) => c[0])).toEqual([true, false])
    const msg = p.seen.find((x) => x.method === 'session/update' && x.params.update.sessionUpdate === 'user_message_chunk')!
    expect(msg.params.update).toMatchObject({ content: { text: 'ship it' }, _meta: { localcode: { queued: true } } })
    const list: any = await p.peer.request('_localcode/automations/list')
    expect(list.automations[0].runs[0]).toMatchObject({ chatId, result: 'done', by: 'manual' })
    expect(list.automations[0].running).toBeNull()
    // The chat is a chat like any other, in the list, kept on disk.
    const chats: any[] = await p.peer.request('_localcode/chats/list')
    expect(chats.find((c) => c.id === chatId)).toMatchObject({ title: startN.chat.title })
  })

  it('a page that reloads during a run sees it running, answers its question and hears its end', async () => {
    const { page, made } = agent([asksFor(shell)])
    const old = page()
    await old.peer.request('initialize', { protocolVersion: 1 })
    const { automation: a }: any = await old.peer.request('_localcode/automations/save', { name: 'Long', cwd, prompt: 'go', schedule: { kind: 'daily', time: '09:00' } })
    const { chatId }: any = await old.peer.request('_localcode/automations/run', { id: a.id })
    await until(() => old.asked.length === 1)

    const fresh = page(() => ({ outcome: { outcome: 'selected', optionId: 'allow' } }))
    await fresh.peer.request('initialize', { protocolVersion: 1 })
    const list: any = await fresh.peer.request('_localcode/automations/list')
    expect(list.automations[0].running).toMatchObject({ chatId })
    const chats: any[] = await fresh.peer.request('_localcode/chats/list')
    expect(chats.find((c) => c.id === chatId)).toMatchObject({ running: true, waiting: true })
    await until(() => fresh.runs().some((r) => r.state === 'end'))
    expect(fresh.asked).toHaveLength(1)
    expect(made[0].confirms[0][0]).toBe(true)
    expect(fresh.runs().at(-1)).toMatchObject({ chatId, result: 'done' })
    expect(fresh.seen.some((x) => x.method === '_localcode/turn' && x.params.state === 'end' && x.params.sessionId === chatId)).toBe(true)
    const after: any = await fresh.peer.request('_localcode/automations/list')
    expect(after.automations[0].running).toBeNull()
  })

  it('refuses a second Run now while one runs', async () => {
    const { page } = agent([asksFor(shell)])
    const p = page()
    await p.peer.request('initialize', { protocolVersion: 1 })
    const { automation: a }: any = await p.peer.request('_localcode/automations/save', { name: 'Once', cwd, prompt: 'go', schedule: { kind: 'daily', time: '09:00' } })
    await p.peer.request('_localcode/automations/run', { id: a.id })
    await expect(p.peer.request('_localcode/automations/run', { id: a.id })).rejects.toMatchObject({ message: 'Once is running already.' })
  })

  it('starts the clock for the desktop app only, and catches up a missed time once, saying so', async () => {
    const t0 = local(2026, 12, 1, 8, 0)
    store.addAutomation({ name: 'Morning', cwd, prompt: 'morning check', schedule: { kind: 'daily', time: '09:00' } }, t0)
    // LocalCode was closed for two days.
    const now = local(2026, 12, 3, 12, 0)
    const timers: Array<() => void> = []
    const { page } = agent([{ steps: [['token', 'ok']] }], { lock: false, now: () => now, setTimer: (fn: () => void) => { timers.push(fn); return timers.length }, clearTimer: () => {} })
    const other = page()
    await other.peer.request('initialize', { protocolVersion: 1, clientInfo: { name: 'zed' } })
    expect(((await other.peer.request('_localcode/automations/list')) as any).clock).toBe(false)
    expect(other.runs()).toEqual([])

    const app = page()
    await app.peer.request('initialize', { protocolVersion: 1, clientInfo: { name: 'localcode-desktop' } })
    await until(() => app.runs().some((r) => r.state === 'end'))
    const start = app.runs()[0]
    expect(start).toMatchObject({ state: 'start', missed: local(2026, 12, 1, 9, 0) })
    // Only once, however often the clock looks.
    timers.at(-1)!()
    timers.at(-1)!()
    expect(app.runs().filter((r) => r.state === 'start')).toHaveLength(1)
    const list: any = await app.peer.request('_localcode/automations/list')
    expect(list.clock).toBe(true)
    expect(list.automations[0].next).toBe(local(2026, 12, 4, 9, 0))
    const chat = loadChat(start.chatId)!
    expect(chat.transcript.some((e) => e.kind === 'notice' && /was due at 2026-12-01 09:00, while LocalCode was not running, and ran once now/.test(e.text))).toBe(true)
  })

  it('records a run whose folder is gone as failed, without a chat', async () => {
    const gone = mkdtempSync(join(tmpdir(), 'lc-automations-gone-'))
    const a = store.addAutomation({ name: 'Gone', cwd: gone, prompt: 'p', schedule: { kind: 'daily', time: '09:00' } })
    rmSync(gone, { recursive: true, force: true })
    expect(existsSync(gone)).toBe(false)
    const { page } = agent([])
    const p = page()
    await p.peer.request('initialize', { protocolVersion: 1 })
    await expect(p.peer.request('_localcode/automations/run', { id: a.id })).rejects.toMatchObject({ message: expect.stringMatching(/is gone/) })
    expect(store.readAutomations().automations[0].runs[0]).toMatchObject({ result: 'failed', chatId: null })
  })
})
