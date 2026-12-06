// Your own subagents, for the desktop app (Skills page, Subagents):
//   _localcode/subagents/list   {cwd?}                                           the built-in ones, yours and the project's
//   _localcode/subagents/save   {name, description, tools, model?, prompt, overwrite?}  writes ~/.localcode/agents/<name>.md
//   _localcode/subagents/delete {name}                                           removes one of yours
// The files are the same the agent reads (agent/subagents.ts), so one made here works in the
// terminal too. Only your own folder is written; a project's subagents are edited in the project.

import * as fs from 'fs'
import * as path from 'path'
import { localcodeHome } from '../shared/home'
import { BUILTIN_SUBAGENTS, discoverSubagents, EXPLORE_TOOLS, parseSubagentFile, type SubagentDef } from '../agent/subagents'
import { RPC, type RpcPeer } from './rpc'

const bad = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

export interface SubagentView {
  name: string
  description: string
  /** look: only reading tools; all: the agent's tools; or the tools named. */
  tools: 'look' | 'all' | string[]
  model?: string
  prompt?: string
  source: 'builtin' | 'user' | 'project'
  file?: string
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x))

export function subagentView(d: SubagentDef): SubagentView {
  const tools = d.tools === 'all' ? 'all' : sameSet(d.tools, EXPLORE_TOOLS) ? 'look' : [...d.tools].sort()
  return {
    name: d.name, description: d.description, tools, source: d.source,
    ...(d.model ? { model: d.model } : {}), ...(d.prompt ? { prompt: d.prompt } : {}), ...(d.file ? { file: d.file } : {}),
  }
}

const dir = () => path.join(localcodeHome(), 'agents')
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim()

/** The file for a subagent, as the agent reads it. */
export function subagentFile(input: { name: string; description: string; tools: 'look' | 'all' | string[]; model?: string; prompt: string }): string {
  const lines = ['---', `name: ${input.name}`, `description: ${oneLine(input.description)}`]
  if (input.tools === 'all') lines.push('tools: all')
  else if (Array.isArray(input.tools)) lines.push(`tools: ${input.tools.join(', ')}`)
  if (input.model?.trim()) lines.push(`model: ${oneLine(input.model)}`)
  lines.push('---', '', input.prompt.trim(), '')
  return lines.join('\n')
}

export function saveSubagent(p: any): SubagentView {
  const name = typeof p?.name === 'string' ? p.name.trim().toLowerCase() : ''
  const tools = p?.tools === 'all' || p?.tools === 'look' ? p.tools
    : Array.isArray(p?.tools) && p.tools.every((t: unknown) => typeof t === 'string') ? p.tools.map((t: string) => t.trim()).filter(Boolean) : null
  if (!tools) throw bad('tools is look, all or a list of tool names')
  const input = {
    name, tools,
    description: typeof p?.description === 'string' ? p.description : '',
    model: typeof p?.model === 'string' ? p.model : undefined,
    prompt: typeof p?.prompt === 'string' ? p.prompt : '',
  }
  if (!input.prompt.trim()) throw bad('Write what the subagent should do.')
  const text = subagentFile(input)
  // The agent's own reading decides: a file it would skip is not written.
  const parsed = parseSubagentFile(text, `${name}.md`, 'user')
  if ('error' in parsed) throw bad(`This subagent cannot be saved: ${parsed.error}.`)
  const file = path.join(dir(), `${parsed.def.name}.md`)
  if (fs.existsSync(file) && p?.overwrite !== true) throw bad(`You have a subagent called ${parsed.def.name} already.`)
  fs.mkdirSync(dir(), { recursive: true })
  fs.writeFileSync(file, text, 'utf-8')
  return subagentView({ ...parsed.def, file })
}

export function deleteSubagent(p: any): void {
  const name = typeof p?.name === 'string' ? p.name.trim().toLowerCase() : ''
  if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(name)) throw bad('No such subagent.')
  const file = path.join(dir(), `${name}.md`)
  if (!fs.existsSync(file)) throw bad(`You have no subagent called ${name}.`)
  fs.rmSync(file)
}

export function registerSubagents(peer: RpcPeer): void {
  peer.onRequest('_localcode/subagents/list', (p: any) => {
    const cwd = typeof p?.cwd === 'string' && path.isAbsolute(p.cwd) ? p.cwd : null
    const found = discoverSubagents(cwd)
    return {
      agents: [...BUILTIN_SUBAGENTS, ...found.agents].map(subagentView),
      skipped: found.skipped,
      folder: dir(),
    }
  })
  peer.onRequest('_localcode/subagents/save', (p: any) => saveSubagent(p))
  peer.onRequest('_localcode/subagents/delete', (p: any) => { deleteSubagent(p); return {} })
}
