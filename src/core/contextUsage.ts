// /context: what fills the model's context window. The next request is put
// together the way AgentRuntime does it (system prompt, project rules, skills,
// tool descriptions with MCP, the conversation, the files that go along) and
// each part is measured in characters, about four to a token. The server's own
// count of the last request is shown next to it when there is one.
//
// Shared by the TUI (/context), the ACP command /context and the desktop
// app's `_localcode/context`.

import { CHAT_TOOLS, PLAN_ALLOWED_TOOLS, type AgentMode } from '../agent/AgentRuntime'
import { globalInstructions, loadInstructions } from '../agent/projectInstructions'
import { toolsFor } from '../agent/toolSchemas'
import { ConfigManager } from '../config/ConfigManager'
import { HUB_TOOLS } from '../hub/tools'
import { LLMRouter } from '../llm/LLMRouter'
import { mcp, mcpPromptSection, mcpSchemas, type OfferedTool } from '../mcp/manager'
import { globalRegistry } from '../plugins/registry.js'
import { chatSystemPrompt, systemPrompt } from '../shared/prompts'
import { prefs } from '../shared/settings'
import type { Attachment, Message } from '../shared/types'
import { formatTokens } from '../shared/utils'
import { catalogBudget, enabledSkills, skillCatalog } from '../skills/skills'
import { availableSubagents, subagentCatalog, taskSchema } from '../agent/subagents'

/** About four characters make a token for English text and code. */
export const CHARS_PER_TOKEN = 4
/** What an image costs, roughly: it depends on the model and the image's size. */
export const IMAGE_TOKENS = 800

export type ContextPartId = 'system' | 'rules' | 'skills' | 'tools' | 'history' | 'attachments'

export interface ContextPart {
  id: ContextPartId
  label: string
  /** Estimated tokens. */
  tokens: number
  /** What it is made of, in a few words ("LOCALCODE.md, CLAUDE.md", "28 tools, 4 from MCP"); empty when nothing. */
  detail: string
}

export interface ContextReport {
  parts: ContextPart[]
  /** The parts added up: about what the next request takes. */
  total: number
  /** The model's context window, null when the server does not say. */
  limit: number | null
  /** Tokens the last request used as the server counted them; 0 when there was none yet (or after a compaction). */
  lastRequest: number
  /** Native tool calling (true), tools described in the prompt (false), not known yet (null). */
  native: boolean | null
}

export interface ContextInput {
  /** The project folder; null for a chat without one. */
  cwd: string | null
  mode: AgentMode
  /** The conversation the model sees. */
  history: readonly Message[]
  /** Files attached for the next prompt. */
  pending?: readonly Attachment[]
  limit: number | null
  lastRequest: number
  /** Known tool mode; null asks LLMRouter what it has found so far. */
  native?: boolean | null
}

export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN)

const FILE_BLOCK = /<file path="[^"]*">[\s\S]*?<\/file>/g

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** The parts the next request is made of, measured. Reads the disk (rules, skills) but asks no server. */
export function contextReport(input: ContextInput): ContextReport {
  const cfg = ConfigManager.getInstance().get()
  const llm = LLMRouter.forMode(cfg.llm, input.mode)
  const chat = input.cwd === null
  const planMode = input.mode === 'plan'
  const hub = prefs(cfg).hub
  const toolMode = llm.toolMode ?? 'auto'
  const native = input.native ?? (toolMode === 'text' ? false : toolMode === 'native' ? true : LLMRouter.knownToolSupport(llm))
  // Unknown: measured as native, the smaller of the two.
  const asNative = native !== false

  // A chat has no project rules, only your notes for every project.
  const rules = chat ? globalInstructions() : loadInstructions(input.cwd!)
  const skillList = enabledSkills(chat ? null : input.cwd)
  const skills = skillCatalog(skillList, catalogBudget(input.limit ?? LLMRouter.knownContextLength(llm)))
  const registryTools = planMode || chat ? [] : globalRegistry.listTools()
  const mcpTools: OfferedTool[] = planMode || chat ? [] : mcp.tools(input.cwd!).tools

  // The task tool and the list of subagents, as a code chat's run offers them.
  const subagents = chat ? [] : availableSubagents(input.cwd)
  const subagentList = subagents.length ? { subagents: subagentCatalog(subagents) } : {}
  const prompt = (nat: boolean, instructions: string, sk: string) => chat
    ? chatSystemPrompt({ native: nat, skills: sk, hub, preferences: instructions })
    : systemPrompt(input.mode, { native: nat, instructions, skills: sk, hub, ...subagentList })
  const full = prompt(asNative, rules.text, skills).length
  const rulesChars = Math.max(0, full - prompt(asNative, '', skills).length)
  const skillsChars = Math.max(0, full - prompt(asNative, rules.text, '').length)

  // The same choice of tools as AgentRuntime makes for this run.
  const chatAllows = (name: string) => CHAT_TOOLS.has(name) && (hub || !HUB_TOOLS.has(name))
  const schemas = [...toolsFor(
    (name) => (name !== 'use_skill' || !!skills) && (hub || !HUB_TOOLS.has(name)) && (!planMode || PLAN_ALLOWED_TOOLS.has(name))
      && (!chat || chatAllows(name)),
    registryTools,
  ), ...mcpSchemas(mcpTools), ...(subagents.length ? [taskSchema(subagents)] : [])]
  const pluginSection = registryTools.length
    ? '\n\n### Plugin Tools\n' + registryTools.map((t) => `- **${t.name}**: ${t.description}\n  {"tool": "${t.name}", "arguments": {}}`).join('\n')
    : ''
  // Native: the schemas go with the request. Text mode: the tool list is part of the prompt,
  // plugin and MCP tools after it.
  const protocol = asNative ? 0 : Math.max(0, full - prompt(true, rules.text, skills).length)
  const extra = asNative || chat ? 0 : pluginSection.length + mcpPromptSection(mcpTools).length
  const toolsChars = asNative ? JSON.stringify(schemas).length : protocol + extra
  const systemChars = Math.max(0, full - rulesChars - skillsChars - protocol)

  // Files and images that went with earlier prompts count as attachments, the rest as the conversation.
  let historyChars = 0
  let attachedChars = 0
  let images = 0
  let files = 0
  for (const m of input.history) {
    let content = m.content ?? ''
    if (m.role === 'user') {
      content = content.replace(FILE_BLOCK, (block) => {
        attachedChars += block.length
        files++
        return ''
      })
    }
    historyChars += content.length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0)
    images += m.images?.length ?? 0
  }
  for (const a of input.pending ?? []) {
    if (a.type === 'image') images++
    else {
      attachedChars += `<file path="${a.name}">\n${a.data}\n</file>`.length
      files++
    }
  }
  const messages = input.history.filter((m) => m.role === 'user' || m.role === 'assistant').length

  const parts: ContextPart[] = [
    { id: 'system', label: 'System prompt', tokens: Math.ceil(systemChars / CHARS_PER_TOKEN), detail: chat ? 'chat' : `${input.mode} mode` },
    { id: 'rules', label: 'Project rules', tokens: Math.ceil(rulesChars / CHARS_PER_TOKEN), detail: rules.sources.join(', ') },
    { id: 'skills', label: 'Skills', tokens: Math.ceil(skillsChars / CHARS_PER_TOKEN), detail: skillList.length ? plural(skillList.length, 'skill') : '' },
    {
      id: 'tools', label: 'Tools', tokens: Math.ceil(toolsChars / CHARS_PER_TOKEN),
      detail: `${plural(schemas.length, 'tool')}${mcpTools.length ? `, ${mcpTools.length} from MCP` : ''}${native === null ? '' : native ? ', native' : ', in the prompt'}`,
    },
    { id: 'history', label: 'Conversation', tokens: Math.ceil(historyChars / CHARS_PER_TOKEN), detail: messages ? plural(messages, 'message') : '' },
    {
      id: 'attachments', label: 'Attachments', tokens: Math.ceil(attachedChars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS,
      detail: [files ? plural(files, 'file') : '', images ? plural(images, 'image') : ''].filter(Boolean).join(', '),
    },
  ]
  const total = parts.reduce((n, p) => n + p.tokens, 0)
  return { parts, total, limit: input.limit && input.limit > 0 ? input.limit : null, lastRequest: Math.max(0, input.lastRequest), native }
}

/** A share of the window: 0 to 1, null without a known window. */
export function contextShare(r: ContextReport): number | null {
  return r.limit ? Math.min(1, r.total / r.limit) : null
}

/** One texture per part, so the bar reads in one colour (and without colour). */
export const PART_GLYPHS: Record<ContextPartId, string> = {
  system: '█', rules: '▓', skills: '▒', tools: '░', history: '▆', attachments: '▃',
}
/** The empty rest of the bar. */
export const FREE_GLYPH = '─'

/**
 * The bar, `width` cells: each part as many cells as its share of the window
 * (of the total without one), at least one cell when it is not empty.
 */
export function contextBar(r: ContextReport, width: number): string {
  const cells = Math.max(8, width)
  const scale = r.limit ?? Math.max(1, r.total)
  const shown = r.parts.filter((p) => p.tokens > 0)
  const want = shown.map((p) => Math.max(1, Math.round((p.tokens / scale) * cells)))
  // A full window: the parts give up cells, the largest first, until they fit.
  let over = want.reduce((a, b) => a + b, 0) - cells
  while (over > 0) {
    const i = want.indexOf(Math.max(...want))
    if (want[i] <= 1) break
    want[i]--
    over--
  }
  const bar = shown.map((p, i) => PART_GLYPHS[p.id].repeat(want[i])).join('')
  return bar.slice(0, cells) + FREE_GLYPH.repeat(Math.max(0, cells - bar.length))
}

const pct = (n: number) => `${Math.round(n * 100)}%`

/** The headline: "~9.8k of 32k tokens (31%)", or the estimate alone without a window. */
export function contextHeadline(r: ContextReport): string {
  const share = contextShare(r)
  return r.limit ? `~${formatTokens(r.total)} of ${formatTokens(r.limit)} tokens (${pct(share!)})` : `~${formatTokens(r.total)} tokens`
}

const NOTE = 'Estimated at about 4 characters a token.'

/** What the last request used, as the server counted it; null when there was none. */
function lastRequestLine(r: ContextReport): string | null {
  return r.lastRequest > 0 ? `Last request: ${formatTokens(r.lastRequest)} tokens, as the model server counted them.` : null
}

/**
 * The TUI view: a headline, the bar, and the parts hanging off the thread
 * ("├─ ▓ Project rules ······· 1.2k  LOCALCODE.md"), at most `width` cells wide.
 */
export function contextLines(r: ContextReport, width: number): string[] {
  const w = Math.max(40, Math.min(width, 76))
  const share = contextShare(r)
  const barW = w - 2 - 6
  const lines = [`**Context  ${contextHeadline(r)}**`, '', `  ${contextBar(r, barW)}  ${share === null ? '' : pct(share)}`.trimEnd(), '']
  const labelW = 18
  const valueW = 6
  const rows = [...r.parts.map((p) => ({ glyph: PART_GLYPHS[p.id], label: p.label, value: formatTokens(p.tokens), detail: p.detail }))]
  if (r.limit) rows.push({ glyph: FREE_GLYPH, label: 'Free', value: formatTokens(Math.max(0, r.limit - r.total)), detail: '' })
  rows.forEach((row, i) => {
    const branch = i === rows.length - 1 ? '└─' : '├─'
    const dots = '·'.repeat(Math.max(2, labelW - row.label.length))
    lines.push(`  ${branch} ${row.glyph} ${row.label} ${dots} ${row.value.padStart(valueW)}${row.detail ? `  ${row.detail}` : ''}`)
  })
  lines.push('')
  const last = lastRequestLine(r)
  if (last) lines.push(`  ${last}`)
  lines.push(`  ${NOTE}${r.limit ? '' : ' The model server does not say how large its window is.'}`)
  return lines
}

/** Plain text for an ACP client's chat (/context): no colours, a bar in text. */
export function contextText(r: ContextReport): string {
  const share = contextShare(r)
  const lines = [`Context: ${contextHeadline(r)}`, `${contextBar(r, 32)}${share === null ? '' : `  ${pct(share)}`}`, '']
  for (const p of r.parts) lines.push(`${PART_GLYPHS[p.id]} ${p.label}: ${formatTokens(p.tokens)}${p.detail ? ` (${p.detail})` : ''}`)
  if (r.limit) lines.push(`${FREE_GLYPH} Free: ${formatTokens(Math.max(0, r.limit - r.total))}`)
  lines.push('')
  const last = lastRequestLine(r)
  if (last) lines.push(last)
  lines.push(NOTE)
  return lines.join('\n')
}
