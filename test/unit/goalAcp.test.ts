import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'
import type { GoalJudge, GoalVerdict } from '../../src/core/goal'

// ConfigManager fixes its directory at import time, so the home must be set
// before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-acp-goal-'))
const { startAcpServer } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { loadChat } = await import('../../src/core/chatStore')

type Update = { sessionId: string; update: { sessionUpdate: string; [k: string]: any } }
type GoalNote = { sessionId: string; goal: any }

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

function setup(scripts: FakeScript[], verdicts: GoalVerdict[] = []) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const made: FakeRuntime[][] = []
  const judge: GoalJudge = { check: async () => verdicts.shift() ?? { verdict: 'not_met', reason: 'more' } }
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => {
      const fakes = fakeRuntimes(...scripts)
      made.push(fakes.made)
      return new ChatSession({ ...o, createRuntime: fakes.create, compactor: null, goalJudge: judge })
    },
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  const updates: Update[] = []
  const goals: GoalNote[] = []
  const turns: Array<{ sessionId: string; state: string }> = []
  client.onNotification('session/update', (p: Update) => updates.push(p))
  client.onNotification('_localcode/goal', (p: GoalNote) => goals.push(p))
  client.onNotification('_localcode/turn', (p: { sessionId: string; state: string }) => turns.push(p))
  return { client, updates, goals, turns, made, server }
}

const users = (updates: Update[]) => updates
  .filter((u) => u.update.sessionUpdate === 'user_message_chunk')
  .map((u) => [u.update.content.text, u.update._meta?.localcode])
const tick = () => new Promise((r) => setTimeout(r, 20))

describe('ACP goal', () => {
  it('set starts the goal, its turns are announced and marked, and the client hears each change', async () => {
    const { client, updates, goals, turns, made } = setup(
      [{ steps: [['token', 'one']] }, { steps: [['token', 'two']] }],
      [{ verdict: 'not_met', reason: 'half done' }, { verdict: 'met', reason: 'all done' }],
    )
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const r: any = await client.request('_localcode/goal/set', { sessionId: s.sessionId, text: 'finish it', budget: { steps: 5 } })
    expect(r.goal).toMatchObject({ text: 'finish it', status: 'active', budget: { steps: 5 } })
    await vi.waitFor(() => expect(goals.at(-1)?.goal?.status).toBe('met'))
    expect(goals.at(-1)).toMatchObject({ sessionId: s.sessionId, goal: { note: 'Goal met: all done', used: { steps: 2 } } })
    // Phases went by: working, checking.
    expect(goals.map((g) => g.goal?.phase)).toEqual(expect.arrayContaining(['working', 'checking']))
    expect(made[0]).toHaveLength(2)
    expect(users(updates)).toEqual([
      ['Goal: finish it', { queued: true, goal: true }],
      ['Goal not met yet: half done', { queued: true, goal: true }],
    ])
    expect(turns.map((t) => t.state)).toEqual(['start', 'end', 'start', 'end'])
    const got: any = await client.request('_localcode/goal/get', { sessionId: s.sessionId })
    expect(got.goal.status).toBe('met')
  })

  it('/goal in the composer sets it, and the chat keeps the command and its answer first', async () => {
    const { client, updates, made } = setup([{ steps: [['token', 'work']] }], [{ verdict: 'met', reason: 'ok' }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    const r: any = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/goal tidy the readme --steps 3' }] })
    expect(r.stopReason).toBe('end_turn')
    await vi.waitFor(() => expect(made[0]).toHaveLength(1))
    const answer = updates.find((u) => u.update.sessionUpdate === 'agent_message_chunk')
    expect(answer?.update.content.text).toBe('Goal set: tidy the readme\n\nBudget: 3 steps. After each step a short check asks whether it is reached; /goal pause stops it.')
    const shown: any = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/goal' }] })
    expect(shown.stopReason).toBe('end_turn')
    const bad: any = await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/goal x --steps 0' }] })
    expect(bad.stopReason).toBe('end_turn')
    expect(updates.filter((u) => u.update.sessionUpdate === 'agent_message_chunk').map((u) => u.update.content.text).join('\n')).toMatch(/whole number/)
    // The command menu offers it.
    const menu = updates.find((u) => u.update.sessionUpdate === 'available_commands_update')
    expect(menu?.update.availableCommands.some((c: any) => c.name === 'goal')).toBe(true)
  })

  it('pause, resume, edit and clear; a stop pauses it', async () => {
    const { client, goals, made } = setup([{ steps: [['hang']] }, { steps: [['hang']] }])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await client.request('_localcode/goal/set', { sessionId: s.sessionId, text: 'long' })
    await vi.waitFor(() => expect(made[0]).toHaveLength(1))
    client.notify('session/cancel', { sessionId: s.sessionId })
    await vi.waitFor(() => expect(goals.at(-1)?.goal).toMatchObject({ status: 'paused', note: 'Paused: you stopped the task.' }))
    const edited: any = await client.request('_localcode/goal/edit', { sessionId: s.sessionId, text: 'longer', budget: { steps: 4, tokens: 5000 } })
    expect(edited.goal).toMatchObject({ text: 'longer', status: 'paused', budget: { steps: 4, tokens: 5000 } })
    const resumed: any = await client.request('_localcode/goal/resume', { sessionId: s.sessionId })
    expect(resumed.goal.status).toBe('active')
    await vi.waitFor(() => expect(made[0]).toHaveLength(2))
    const paused: any = await client.request('_localcode/goal/pause', { sessionId: s.sessionId })
    expect(paused.goal).toMatchObject({ status: 'paused', phase: 'working' })
    const cleared: any = await client.request('_localcode/goal/clear', { sessionId: s.sessionId })
    expect(cleared.goal).toBeNull()
    expect(goals.at(-1)).toEqual({ sessionId: s.sessionId, goal: null })
    client.notify('session/cancel', { sessionId: s.sessionId })
  })

  it('refuses bad input, unknown chats and chats with other agents', async () => {
    const { client } = setup([])
    const s: any = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await expect(client.request('_localcode/goal/set', { sessionId: s.sessionId, text: '  ' })).rejects.toMatchObject({ message: 'text is required' })
    await expect(client.request('_localcode/goal/set', { sessionId: s.sessionId, text: 'x', budget: { steps: 500 } })).rejects.toMatchObject({ message: expect.stringMatching(/Steps/) })
    await expect(client.request('_localcode/goal/set', { sessionId: s.sessionId, text: 'x', budget: { ms: 'soon' } })).rejects.toMatchObject({ message: expect.stringMatching(/Time/) })
    await expect(client.request('_localcode/goal/pause', { sessionId: s.sessionId })).rejects.toMatchObject({ message: 'There is no goal in this chat.' })
    await expect(client.request('_localcode/goal/get', { sessionId: 'c_nothinghere' })).rejects.toMatchObject({ code: -32002 })
    await expect(client.request('_localcode/goal/get', { sessionId: 'a_000000000000' })).rejects.toMatchObject({ message: expect.stringMatching(/other agents/) })
  })

  it('a goal is saved with the chat and loads paused, with its notification', async () => {
    const first = setup([{ steps: [['hang']] }])
    const s: any = await first.client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
    await first.client.request('_localcode/goal/set', { sessionId: s.sessionId, text: 'survive a restart' })
    await vi.waitFor(() => expect(first.made[0]).toHaveLength(1))
    first.server.shutdown()
    expect(loadChat(s.sessionId)?.goal).toMatchObject({ text: 'survive a restart', status: 'active' })

    const second = setup([])
    await second.client.request('session/load', { sessionId: s.sessionId, cwd: process.cwd(), mcpServers: [] })
    await tick()
    expect(second.goals.at(-1)).toMatchObject({ sessionId: s.sessionId, goal: { status: 'paused', note: expect.stringMatching(/restarted/) } })
    expect(second.made[0]).toHaveLength(0)
    // Replayed, the goal's message keeps its mark and its number.
    expect(users(second.updates)).toEqual([['Goal: survive a restart', { turn: 0, goal: true }]])
  })
})
