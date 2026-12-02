// /mcp add <template> and /mcp remove <name> in the terminal. Adding shows the
// exact command first and asks on the approval card (allow or deny only);
// nothing is written, installed or started before that yes. Removing one of
// your servers asks too. The rest of /mcp stays in mcp/manager.ts.

import { mcp } from '../mcp/manager'
import { addTemplate, findTemplate, removeUserServer, templateCommand, templateLines, templateList } from '../mcp/templates'

export interface McpAddDeps {
  cwd: string
  /** A block of output in the chat (the thread's command row). */
  say: (title: string, lines: string[]) => void
  error: (text: string) => void
  /** The approval card with allow and deny only; resolves with the answer. */
  ask: (question: string) => Promise<boolean>
}

/** Handles /mcp add and /mcp remove; false for every other /mcp (the caller goes on). */
export async function mcpAddCommand(args: string, d: McpAddDeps): Promise<boolean> {
  const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean)
  const name = rest.join(' ')
  if (sub === 'add') {
    if (!name) {
      d.say('mcp add', templateList())
      return true
    }
    const t = findTemplate(name)
    if (!t) {
      d.error(`No ready-made MCP server called "${name.slice(0, 40)}". /mcp add lists them.`)
      return true
    }
    d.say(`mcp add ${t.id}`, templateLines(t))
    const yes = await d.ask(`Add MCP server ${t.id} and start ${templateCommand(t)}?`)
    if (!yes) {
      d.say(`mcp add ${t.id}`, ['  Not added. Nothing was installed or started.'])
      return true
    }
    const r = addTemplate(t.id)
    if ('error' in r) {
      d.error(r.error)
      return true
    }
    mcp.ensure(d.cwd)
    d.say(`mcp add ${t.id}`, [`  Added. It is starting; /mcp shows when its tools are ready. /mcp off ${t.id} turns it off, /mcp remove ${t.id} removes it.`])
    return true
  }
  if (sub === 'remove') {
    if (!name) {
      d.error('Usage: /mcp remove <name>')
      return true
    }
    const yes = await d.ask(`Remove your MCP server ${name.slice(0, 48)} from config.json?`)
    if (!yes) return true
    const r = removeUserServer(name)
    if ('error' in r) {
      d.error(r.error)
      return true
    }
    mcp.ensure(d.cwd)
    d.say('mcp remove', [`  Removed ${name}. It no longer runs.`])
    return true
  }
  return false
}
