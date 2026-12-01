// The `localcode agents` CLI against a hub hosted in this process. Spawns the
// built dist (npm run build first); skipped when it is missing.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { HubClient } from '../../src/hub/client'
import { AGENTS_SKILL } from '../../src/hub/skillText'
import { parseSkillFile } from '../../src/skills/skills'
import type { AgentInfo, Delivery } from '../../src/hub/types'

const ENTRY = join(__dirname, '..', '..', 'dist', 'localcode.js')
const saved = process.env.LOCALCODE_HOME
let home = ''
let clients: HubClient[] = []

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'lc-cli-')); process.env.LOCALCODE_HOME = home })
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()))
  clients = []
  if (saved === undefined) delete process.env.LOCALCODE_HOME; else process.env.LOCALCODE_HOME = saved
  rmSync(home, { recursive: true, force: true })
})

function cli(...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return cliEnv({}, ...args)
}

function cliEnv(extra: Record<string, string>, ...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env, LOCALCODE_HOME: home, USERPROFILE: home, HOME: home, ...extra }
    const child = spawn(process.execPath, [ENTRY, 'agents', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

/** Hosts a hub and registers a fake agent; with `answer` it replies to every delivery. */
async function fakeAgent(name: string, answer?: (d: Delivery) => string): Promise<{ client: HubClient; id: string; got: Delivery[] }> {
  const client = await HubClient.connect()
  clients.push(client)
  const id = await client.register({ name, kind: 'localcode', cwd: '/work/' + name, state: 'idle' })
  const got: Delivery[] = []
  client.on('deliver', (d: Delivery, reply: (r: unknown) => void) => {
    got.push(d)
    reply({ accepted: true })
    if (answer) {
      const text = answer(d)
      void (async () => {
        await client.update(id, { state: 'working' })
        await client.answer(id, text)
        await client.complete(d.deliveryId, { answer: text })
        await client.update(id, { state: 'done' })
      })()
    }
  })
  return { client, id, got }
}

describe.skipIf(!existsSync(ENTRY))('localcode agents', () => {
  it('list prints a table and --json the AgentInfo array', async () => {
    const a = await fakeAgent('Alpha')
    const table = await cli('list')
    expect(table.code).toBe(0)
    expect(table.out).toMatch(new RegExp(a.id + String.raw`\s+Alpha\s+localcode\s+idle\s+/work/Alpha`))
    const json = await cli('list', '--json')
    const list = JSON.parse(json.out) as AgentInfo[]
    expect(list.map((x) => x.name)).toEqual(['Alpha'])
  }, 20000)

  it('send --wait returns the answer, and without --wait says Sent', async () => {
    await fakeAgent('Alpha', (d) => `echo ${d.from}: ${d.text}`)
    const r = await cli('send', 'alpha', 'hello', 'there', '--wait', '--from', 'tester')
    expect(r.code).toBe(0)
    expect(r.out).toBe('echo tester: hello there\n')
    const plain = await cli('send', 'Alpha', 'hi', '--from', 'tester')
    expect(plain.code).toBe(0)
    expect(plain.out).toBe('Sent to Alpha.\n')
  }, 20000)

  it('send --from you is refused: the name is kept for the person', async () => {
    const a = await fakeAgent('Alpha')
    const r = await cli('send', 'alpha', 'hi', '--from', 'You')
    expect(r.code).toBe(1)
    expect(r.err).toBe('"you" is kept for the person at this computer. Pick another sender name.\n')
    expect(a.got).toEqual([])
  }, 20000)

  it('read and wait print the answer', async () => {
    const a = await fakeAgent('Alpha', () => 'the answer')
    await cli('send', a.id, 'q', '--wait', '--from', 'tester')
    expect((await cli('read', 'alpha')).out).toBe('the answer\n')
    expect((await cli('wait', 'alpha', '--timeout', '5')).out).toBe('the answer\n')
  }, 20000)

  it('wait timeout exits 3 with a message', async () => {
    await fakeAgent('Slow') // accepts nothing, never answers
    const r = await cli('send', 'slow', 'hi', '--wait', '--timeout', '1', '--from', 'tester')
    expect(r.code).toBe(3)
    expect(r.err).toContain('No answer within 1 s.')
  }, 20000)

  it('an ambiguous name exits 2 and lists the matches; an unknown one exits 2', async () => {
    const a = await fakeAgent('Twin')
    const b = await fakeAgent('twin')
    const r = await cli('send', 'TWIN', 'hi', '--from', 'tester')
    expect(r.code).toBe(2)
    expect(r.err).toContain(a.id)
    expect(r.err).toContain(b.id)
    expect((await cli('read', 'nobody')).code).toBe(2)
  }, 20000)

  it('without a hub it exits 1 and does not start one', async () => {
    const r = await cli('list')
    expect(r.code).toBe(1)
    expect(r.err).toContain('No LocalCode session is running.')
  }, 20000)

  it('install-skill --dir writes only there, a valid skill', async () => {
    const dir = join(home, 'custom')
    const r = await cli('install-skill', '--dir', dir)
    expect(r.code).toBe(0)
    const file = join(dir, 'localcode-agents', 'SKILL.md')
    expect(r.out).toContain(file)
    const text = readFileSync(file, 'utf8')
    const parsed = parseSkillFile(text, 'localcode-agents')
    expect('error' in parsed).toBe(false)
    if (!('error' in parsed)) {
      expect(parsed.name).toBe('localcode-agents')
      expect(parsed.warnings).toEqual([])
    }
    expect(existsSync(join(home, '.agents'))).toBe(false)
  }, 20000)

  it('install-skill writes only where the parent folder exists (.agents always)', async () => {
    mkdirSync(join(home, '.claude'))
    const r = await cli('install-skill')
    expect(r.code).toBe(0)
    expect(existsSync(join(home, '.claude', 'skills', 'localcode-agents', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(home, '.agents', 'skills', 'localcode-agents', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(home, '.codex'))).toBe(false)
  }, 20000)
})

describe.skipIf(!existsSync(ENTRY))('localcode agents, edge cases', () => {
  it('uses LOCALCODE_AGENT_NAME as the sender, and --from over it', async () => {
    const a = await fakeAgent('Alpha', (d) => d.from)
    expect((await cliEnv({ LOCALCODE_AGENT_NAME: 'codex' }, 'send', 'alpha', 'hi', '--wait')).out).toBe('codex\n')
    expect((await cliEnv({ LOCALCODE_AGENT_NAME: 'codex' }, 'send', 'alpha', 'hi', '--wait', '--from', 'me')).out).toBe('me\n')
    expect(a.got.length).toBe(2)
  }, 20000)

  it('sends text that starts with dashes, and everything after --', async () => {
    await fakeAgent('Alpha', (d) => d.text)
    expect((await cli('send', 'alpha', '--foo', 'bar', '--wait', '--from', 't')).out).toBe('--foo bar\n')
    expect((await cli('send', 'alpha', '--wait', '--from', 't', '--', '--wait', '--x')).out).toBe('--wait --x\n')
  }, 20000)

  it('a hub that dies mid-call ends the command with exit 1', async () => {
    const a = await fakeAgent('Slow') // accepts nothing, never answers
    const run = cli('send', 'slow', 'hi', '--wait', '--timeout', '60', '--from', 't')
    await new Promise((r) => setTimeout(r, 1500))
    await a.client.close()
    const r = await run
    expect(r.code).toBe(1)
    expect(r.err.length).toBeGreaterThan(0)
  }, 30000)

  it('wait without an answer says so', async () => {
    const a = await fakeAgent('Alpha')
    await a.client.update(a.id, { state: 'done' })
    const r = await cli('wait', 'alpha', '--timeout', '5')
    expect(r.code).toBe(0)
    expect(r.out).toBe('No answer yet (done).\n')
  }, 20000)

  const skillFile = (dir: string) => join(dir, 'localcode-agents', 'SKILL.md')

  it('install-skill says "Up to date" for an identical file', async () => {
    const dir = join(home, 'custom')
    await cli('install-skill', '--dir', dir)
    const r = await cli('install-skill', '--dir', dir)
    expect(r.code).toBe(0)
    expect(r.out).toBe(`Up to date ${skillFile(dir)}\n`)
  }, 20000)

  it('install-skill keeps a changed file, and --force replaces it with a .bak', async () => {
    const dir = join(home, 'custom')
    await cli('install-skill', '--dir', dir)
    writeFileSync(skillFile(dir), 'my edit')
    const kept = await cli('install-skill', '--dir', dir)
    expect(kept.out).toBe(`Kept ${skillFile(dir)} (it differs, use --force to replace)\n`)
    expect(readFileSync(skillFile(dir), 'utf8')).toBe('my edit')
    const forced = await cli('install-skill', '--dir', dir, '--force')
    expect(forced.out).toBe(`Replaced ${skillFile(dir)} (old copy in SKILL.md.bak)\n`)
    expect(readFileSync(skillFile(dir) + '.bak', 'utf8')).toBe('my edit')
    expect(readFileSync(skillFile(dir), 'utf8')).toBe(AGENTS_SKILL)
  }, 20000)
})

describe('skill text', () => {
  it('has no em or en dashes', () => {
    expect(AGENTS_SKILL).not.toMatch(/[–—]/)
  })
})
