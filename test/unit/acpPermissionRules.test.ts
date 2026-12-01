import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'
import { fakeRuntimes, type FakeRuntime, type FakeScript } from './fakeRuntime'

// ConfigManager fixes its directory at import time, so the home must be set
// before anything from src/ loads.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-acp-rules-'))
const { startAcpServer, permissionOptions } = await import('../../src/acp/server')
const { RpcPeer } = await import('../../src/acp/rpc')
const { ChatSession } = await import('../../src/core/ChatSession')
const { ConfigManager } = await import('../../src/config/ConfigManager')

const servers: Array<{ shutdown(): void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })
beforeEach(() => ConfigManager.getInstance().set({ permissions: undefined }))

function setup(...perSession: FakeScript[][]) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const made: FakeRuntime[][] = []
  const server = startAcpServer(toServer, toClient, {
    createSession: (o) => {
      const fakes = fakeRuntimes(...(perSession[made.length] ?? []))
      made.push(fakes.made)
      return new ChatSession({ ...o, createRuntime: fakes.create })
    },
  })
  servers.push(server)
  const client = new RpcPeer(toClient, toServer)
  client.onNotification('session/update', () => {})
  return { client, made }
}

const toolCall = { tool: 'run_shell', arguments: { command: 'npm test' } }
const ruleScript = (extra: Record<string, unknown> = {}): FakeScript => ({
  steps: [
    ['confirm_required', { toolCall, reason: 'Shell: npm test', dangerous: false, rule: 'shell(npm test)', ...extra }],
    ['wait'],
    ['tool_call', { toolCall }],
    ['tool_result', { toolCall, result: { success: true, output: 'ok' } }],
  ],
  done: { response: 'ok', aborted: false },
})

async function ask(script: FakeScript, answer: string) {
  const { client, made } = setup([script])
  const asked: any[] = []
  client.onRequest('session/request_permission', (p: any) => {
    asked.push(p)
    return { outcome: { outcome: 'selected', optionId: answer } }
  })
  const s: any = await client.request('session/new', { cwd: process.cwd() })
  await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'test' }] })
  return { options: asked[0]?.options ?? [], confirms: made[0][0].confirms }
}

describe('"Always allow <command>" over ACP', () => {
  it('is offered next to the folder, and the answer reaches the runtime', async () => {
    const { options, confirms } = await ask(ruleScript(), 'rule')
    expect(options).toEqual([
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'rule', name: 'Always allow npm test', kind: 'allow_always' },
      { optionId: 'always', name: 'Always in this folder', kind: 'allow_always' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ])
    expect(confirms).toEqual([[true, false, true]])
  })

  it('is not offered when the card asks every time; choosing it anyway allows once and stores nothing', async () => {
    const { options, confirms } = await ask(ruleScript({ once: true }), 'rule')
    expect(options.map((o: any) => o.optionId)).toEqual(['allow', 'deny'])
    expect(confirms).toEqual([[true, false]])
  })

  it('a rule nobody offered is never stored', async () => {
    const plain: FakeScript = { ...ruleScript(), steps: [['confirm_required', { toolCall, reason: 'x', dangerous: false }], ...ruleScript().steps.slice(1)] }
    const { confirms } = await ask(plain, 'rule')
    expect(confirms).toEqual([[true, false]])
  })

  it('an answer that is no option at all denies', async () => {
    const { confirms } = await ask(ruleScript(), 'sure')
    expect(confirms).toEqual([[false, false]])
  })

  it('a long command is cut on the button', () => {
    const long = `shell(${'x'.repeat(80)})`
    const name = permissionOptions({ rule: long })[1].name
    expect(name.length).toBeLessThanOrEqual('Always allow '.length + 48)
    expect(name.endsWith('…')).toBe(true)
  })
})

describe('_localcode/settings: permissions', () => {
  const entry = (v: any) => v.settings.find((x: any) => x.id === 'permissions')

  it('lists the user\'s rules and takes a whole new set', async () => {
    ConfigManager.getInstance().set({ permissions: { allow: ['shell(npm test)'] } })
    const { client } = setup()
    const got = entry(await client.request('_localcode/settings/get'))
    expect(got).toMatchObject({ kind: 'action', group: 'Agent', value: '1 rule', rules: { allow: ['shell(npm test)'], ask: [], deny: [] } })
    const set = entry(await client.request('_localcode/settings/set', {
      id: 'permissions', value: { allow: ['shell(npm test)', ' edit(src/**) '], deny: ['shell(rm -rf:*)'] },
    }))
    expect(set.rules).toEqual({ allow: ['shell(npm test)', 'edit(src/**)'], ask: [], deny: ['shell(rm -rf:*)'] })
    expect(set.value).toBe('3 rules')
    expect(ConfigManager.getInstance().get().permissions?.deny).toEqual(['shell(rm -rf:*)'])
  })

  it('refuses what is not a rule and keeps the old set', async () => {
    ConfigManager.getInstance().set({ permissions: { allow: ['web'] } })
    const { client } = setup()
    for (const value of [{ allow: ['shell('] }, { allow: 'web' }, null, ['web'], { deny: ['git(main)'] }]) {
      await expect(client.request('_localcode/settings/set', { id: 'permissions', value })).rejects.toMatchObject({ code: -32602 })
    }
    expect(entry(await client.request('_localcode/settings/get')).rules.allow).toEqual(['web'])
  })

  it('the old "dangerous commands" setting is gone', async () => {
    const { client } = setup()
    const got: any = await client.request('_localcode/settings/get')
    expect(got.settings.find((x: any) => x.id === 'dangerous')).toBeUndefined()
    await expect(client.request('_localcode/settings/set', { id: 'dangerous', value: 'allow' })).rejects.toMatchObject({ code: -32602 })
  })
})
