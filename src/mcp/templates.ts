// Ready-made MCP servers the user can add with one command (/mcp add browser,
// or "Add browser" in the desktop app). A template is only a config entry: it
// is written to the user's config.json after they saw the exact command and
// said yes, and from then on it is one of their own servers like any other.
// Nothing is installed or started before that yes; every tool call of the
// server asks first, like every MCP tool (manager.ts).

import { ConfigManager } from '../config/ConfigManager'
import { describeServer, SERVER_NAME, type StdioServerConfig } from './config'

/**
 * The Playwright MCP version the browser template runs, pinned so an update
 * of the package never changes what runs without the user seeing it. Checked
 * on npm: @playwright/mcp by Microsoft, Apache-2.0, needs Node.js 20 or newer.
 */
export const PLAYWRIGHT_MCP_VERSION = '0.0.86'

export interface McpTemplate {
  /** What follows /mcp add, and the server's name in config.json. */
  id: string
  title: string
  /** One line: what the agent can do with it. */
  description: string
  config: StdioServerConfig
  /** Who makes it and under which license. */
  license: string
  /** Where to read about it. */
  homepage: string
  /** What has to be on the computer for it to start. */
  needs: string
  /** What happens on the first start, said before the user agrees. */
  firstStart: string
}

export const MCP_TEMPLATES: McpTemplate[] = [
  {
    id: 'browser',
    title: 'Browser (Playwright)',
    description: 'Lets the agent open web pages, click, type and read them in a real browser',
    // --isolated: the browser profile stays in memory, so nothing it visits is kept on disk,
    // and several chats can each use a browser at the same time.
    config: { command: 'npx', args: [`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`, '--isolated'] },
    license: 'Microsoft, Apache-2.0',
    homepage: 'https://github.com/microsoft/playwright-mcp',
    needs: 'Node.js 20 or newer (npx) and Chrome; the server offers to install a browser if none is found',
    firstStart: 'npx downloads the package the first time it starts',
  },
]

/** The template with this id (any case), or undefined. */
export function findTemplate(id: string): McpTemplate | undefined {
  const key = id.trim().toLowerCase()
  return MCP_TEMPLATES.find((t) => t.id === key)
}

/** The exact command line a template runs, as the user sees it before agreeing. */
export const templateCommand = (t: McpTemplate) => describeServer(t.config)

/** A template as the desktop app shows it; `added` once one of the user's servers has its name. */
export interface McpTemplateView {
  id: string
  title: string
  description: string
  command: string
  license: string
  homepage: string
  needs: string
  firstStart: string
  added: boolean
}

const cm = () => ConfigManager.getInstance()
const userServers = (): Record<string, unknown> => {
  const s = cm().get().mcpServers
  return s && typeof s === 'object' && !Array.isArray(s) ? s : {}
}

export function templateViews(): McpTemplateView[] {
  const mine = userServers()
  return MCP_TEMPLATES.map((t) => ({
    id: t.id,
    title: t.title,
    description: t.description,
    command: templateCommand(t),
    license: t.license,
    homepage: t.homepage,
    needs: t.needs,
    firstStart: t.firstStart,
    added: Object.prototype.hasOwnProperty.call(mine, t.id),
  }))
}

/**
 * Writes the template into the user's config.json. Only after the user agreed:
 * the caller asks first. An existing server of that name is never replaced.
 */
export function addTemplate(id: string): { ok: true; template: McpTemplate } | { error: string } {
  const t = findTemplate(id)
  if (!t) return { error: `No template called "${id.trim().slice(0, 40)}". /mcp add lists them.` }
  const mine = userServers()
  if (Object.prototype.hasOwnProperty.call(mine, t.id)) return { error: `You already have an MCP server called ${t.id}. /mcp shows it.` }
  cm().set({ mcpServers: { ...mine, [t.id]: { command: t.config.command, args: [...(t.config.args ?? [])] } } })
  return { ok: true, template: t }
}

/** Removes one of the user's own servers from config.json (a project's servers live in its files). */
export function removeUserServer(name: string): { ok: true } | { error: string } {
  const mine = userServers()
  if (!SERVER_NAME.test(name) || !Object.prototype.hasOwnProperty.call(mine, name)) {
    return { error: `No MCP server of yours called ${name.slice(0, 48)}. A project's servers are in its .mcp.json.` }
  }
  const { [name]: _gone, ...rest } = mine
  const mcp = cm().get().mcp ?? {}
  const disabled = (mcp.disabled ?? []).filter((k: string) => k !== `user:${name}`)
  cm().set({ mcpServers: rest, mcp: { ...mcp, disabled } })
  return { ok: true }
}

/** What /mcp add says before it asks: the server, the exact command, who makes it, what it needs. */
export function templateLines(t: McpTemplate): string[] {
  return [
    `**${t.title}**`,
    `  ${t.description}.`,
    '',
    `  Runs:     ${templateCommand(t)}`,
    `  From:     ${t.license}, ${t.homepage}`,
    `  Needs:    ${t.needs}`,
    `  First:    ${t.firstStart}`,
    '',
    `  It is added as your MCP server "${t.id}" and starts once you allow it.`,
    '  Every browser step asks you first, like every MCP tool.',
  ]
}

/** /mcp add without a name: the templates there are. */
export function templateList(): string[] {
  const views = templateViews()
  const w = Math.max(10, ...views.map((v) => v.id.length)) + 2
  return [
    '**Ready-made MCP servers**',
    ...views.map((v) => `  ${v.id.padEnd(w)}${v.description}${v.added ? '  (added)' : ''}`),
    '',
    '  /mcp add <name> shows the exact command and asks before it adds one.',
  ]
}
