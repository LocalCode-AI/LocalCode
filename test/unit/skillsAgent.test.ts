import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager resolves its config path at import time, so the home must exist first.
vi.hoisted(() => {
  const fs = require('fs'), os = require('os'), path = require('path')
  process.env.LOCALCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-skagent-boot-'))
})

import { activateSkill, expandSkillCommand, BUILTIN_COMMANDS } from '../../src/skills/skills'
import { executeTool } from '../../src/agent/tools'
import { AgentRuntime, PLAN_ALLOWED_TOOLS } from '../../src/agent/AgentRuntime'
import { ConfigManager } from '../../src/config/ConfigManager'
import { LLMRouter } from '../../src/llm/LLMRouter'

let home: string
let proj: string

function put(root: string, name: string, desc: string, body = 'Do the thing.', extra?: Record<string, string>) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`)
  for (const [f, c] of Object.entries(extra ?? {})) {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), c)
  }
  return dir
}
const userRoot = () => join(home, '.localcode', 'skills')

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lc-skagent-home-'))
  proj = mkdtempSync(join(tmpdir(), 'lc-skagent-proj-'))
  process.env.LOCALCODE_HOME = home
})

async function fakeLlm(replies: string[] = [], contextLength?: number) {
  const bodies: any[] = []
  const server = createServer((req, res) => {
    // LM Studio's model info, asked for the context window.
    if (req.method === 'GET') {
      res.writeHead(contextLength ? 200 : 404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ loaded_context_length: contextLength }))
      return
    }
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      bodies.push(JSON.parse(raw))
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const content = replies[bodies.length - 1] ?? 'DONE: ok'
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, bodies, close: () => server.close() }
}

async function systemPromptFor(cwd: string, mode: 'build' | 'plan' = 'build', given?: Awaited<ReturnType<typeof fakeLlm>>): Promise<string> {
  const srv = given ?? await fakeLlm()
  ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'text' } })
  const agent = new AgentRuntime()
  const done = new Promise((r) => agent.on('done', r))
  const asked = srv.bodies.length
  await agent.run('fix the parser please', cwd, [], mode)
  await done
  if (!given) srv.close()
  return srv.bodies[asked].messages[0].content
}

describe('skills in the agent', () => {
  it('prompt has catalog', async () => {
    put(userRoot(), 'a', 'Does A.')
    const p = await systemPromptFor(proj)
    expect(p).toContain('<available_skills>')
    expect(p).toContain('## Skills')
    expect(p).toContain('"use_skill"')
    expect(await systemPromptFor(proj, 'plan')).toContain('<available_skills>')

    process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-skagent-none-'))
    const none = await systemPromptFor(proj)
    expect(none).not.toContain('<available_skills>')
    expect(none).not.toContain('## Skills')
    expect(none).not.toContain('use_skill')
  })

  it('use_skill tool', async () => {
    const dir = put(userRoot(), 'a', 'Does A.', 'Step one.', { 'scripts/run.sh': 'echo', 'notes.md': 'n' })
    const r = await executeTool({ tool: 'use_skill', arguments: { name: 'a' } }, proj)
    expect(r.success).toBe(true)
    expect(r.output).toBe(
      `<skill_content name="a">\nStep one.\n</skill_content>\n\nSkill folder: ${dir}\nFiles in it: notes.md, scripts/run.sh`)
    const bad = await executeTool({ tool: 'use_skill', arguments: { name: 'x' } }, proj)
    expect(bad.success).toBe(false)
    expect(bad.error).toBe('No skill named "x". Available: a')
  })

  it('files in it: none', () => {
    put(userRoot(), 'a', 'Does A.')
    const r = activateSkill('a', proj)
    expect(r.ok && r.text.endsWith('Files in it: none')).toBe(true)
  })

  it('use_skill is read-only', async () => {
    expect(PLAN_ALLOWED_TOOLS.has('use_skill')).toBe(true)
    put(userRoot(), 'a', 'Does A.')
    const srv = await fakeLlm(['{"tool": "use_skill", "arguments": {"name": "a"}}'])
    ConfigManager.getInstance().set({ llm: { provider: 'lmstudio', model: 'm', baseURL: srv.url, toolMode: 'text' } })
    const agent = new AgentRuntime()
    const events: string[] = []
    agent.on('confirm_required', () => { events.push('confirm'); agent.confirm(false) })
    agent.on('tool_result', ({ result }: any) => events.push(result.success ? 'ok' : 'fail'))
    const done = new Promise((r) => agent.on('done', r))
    await agent.run('start', proj, [], 'build')
    await done
    srv.close()
    expect(events).toEqual(['ok'])
  })

  it('builtin wins', () => {
    put(userRoot(), 'undo', 'Shadow.')
    put(userRoot(), 'review-pr', 'Reviews.')
    expect(expandSkillCommand('/undo', proj, BUILTIN_COMMANDS)).toBeNull()
    expect(expandSkillCommand('hello', proj, BUILTIN_COMMANDS)).toBeNull()
    expect(expandSkillCommand('/nope', proj, BUILTIN_COMMANDS)).toBeNull()
    const x = expandSkillCommand('/review-pr check auth', proj, BUILTIN_COMMANDS)!
    expect(x.skill).toBe('review-pr')
    expect(x.content).toMatch(/^<skill_content name="review-pr">[\s\S]*\n\nUse the skill above for this task: check auth$/)
    expect(expandSkillCommand('/review-pr', proj, BUILTIN_COMMANDS)!.content).toMatch(/for this task\.$/)
  })

  it('the catalog shrinks to fit a small context window once it is known', async () => {
    for (let i = 0; i < 30; i++) put(userRoot(), `sk-${i}`, `Skill ${i} `.padEnd(500, 'x'))
    const srv = await fakeLlm([], 2048)
    try {
      // The catalog runs up to the next section (the hub's, when it is on).
      const catalogOf = (prompt: string) => {
        const start = prompt.indexOf('<available_skills>')
        const end = prompt.indexOf('\n\n## ', start)
        return prompt.slice(start, end < 0 ? undefined : end)
      }
      // Unknown window: the 8000-char default.
      const full = catalogOf(await systemPromptFor(proj, 'build', srv))
      expect(full.length).toBeGreaterThan(4000)
      expect(full.length).toBeLessThanOrEqual(8000)
      // Once the app or the ACP server has asked: 2048 tokens leave about 800 chars.
      expect(await LLMRouter.contextLength({ provider: 'lmstudio', model: 'm', baseURL: srv.url })).toBe(2048)
      const small = catalogOf(await systemPromptFor(proj, 'build', srv))
      expect(small.length).toBeLessThan(1200)
      expect(small).toContain('<more_skills>')
      for (let i = 0; i < 30; i++) expect(small).toContain(`sk-${i}`)
    } finally {
      srv.close()
    }
  })

  it('untrusted project', async () => {
    put(join(proj, '.localcode', 'skills'), 'proj-only', 'Project skill.')
    const r = await executeTool({ tool: 'use_skill', arguments: { name: 'proj-only' } }, proj)
    expect(r.success).toBe(false)
    expect(await systemPromptFor(proj)).not.toContain('proj-only')
    ConfigManager.getInstance().trustPath(proj)
    expect(await systemPromptFor(proj)).toContain('proj-only')
  })
})
