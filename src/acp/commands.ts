// Slash commands an ACP client gets from the agent itself. They act on the
// session (or the workspace) instead of going to the model as a prompt.

import { writeFileSync } from 'fs'
import { basename, join } from 'path'
import { checkpoints, displayPath } from '../agent/checkpoints'
import { INSTRUCTIONS_TEMPLATE, projectInstructionsPath } from '../agent/projectInstructions'
import { ConfigManager } from '../config/ConfigManager'
import type { ChatSession } from '../core/ChatSession'
import type { StopReason } from '../core/events'
import { LLMRouter } from '../llm/LLMRouter'
import { COMPACT_SUMMARY_PROMPT, REVIEW_PROMPT } from '../shared/prompts'
import { parseThinking } from '../shared/utils'

const REVIEW_TITLE = 'Review uncommitted changes'

export interface AcpCommand { name: string; description: string; input?: { hint: string } }

export const ACP_COMMANDS: AcpCommand[] = [
  { name: 'undo', description: 'Undo the last file change, or every change of the last task', input: { hint: 'all to undo the whole last task' } },
  { name: 'compact', description: 'Summarize the conversation to free up context' },
  { name: 'review', description: 'Review the uncommitted changes' },
  { name: 'init', description: 'Create LOCALCODE.md with project instructions' },
]

export type SlashCommand = 'undo' | 'undo all' | 'compact' | 'review' | 'init'

const COMMANDS: Record<string, SlashCommand> = {
  '/undo': 'undo',
  '/undo all': 'undo all',
  '/compact': 'compact',
  '/review': 'review',
  '/init': 'init',
}

/** The command a prompt is, or null when it is a normal prompt. */
export function parseSlashCommand(text: string): SlashCommand | null {
  return COMMANDS[text.trim().replace(/\s+/g, ' ')] ?? null
}

export interface CommandContext {
  session: ChatSession
  /** Show text to the user as the agent's answer, and keep it in the chat. Called once per command. */
  say(text: string): void
  /** Aborted when the client cancels the turn. */
  signal: AbortSignal
}

export async function runSlashCommand(cmd: SlashCommand, ctx: CommandContext): Promise<StopReason> {
  switch (cmd) {
    // The chat shows and keeps "/review"; only the agent gets the long prompt.
    case 'review': return ctx.session.prompt(REVIEW_PROMPT, { display: '/review', title: REVIEW_TITLE })
    case 'undo':
    case 'undo all': ctx.say(await undo(cmd === 'undo all', ctx.session)); return 'end_turn'
    case 'init': ctx.say(init(ctx.session.cwd)); return 'end_turn'
    case 'compact': return compact(ctx)
  }
}

/** Only this chat's changes: other chats in the same process have their own. */
async function undo(all: boolean, session: ChatSession): Promise<string> {
  const cwd = session.cwd
  const undone = all ? await checkpoints.undoTask(session.id) : await checkpoints.undoLast(session.id)
  if (undone.length === 0) return 'Nothing to undo. No file changes are recorded in this session.'
  const title = all ? 'Undid all changes of the last task:' : 'Undid the last change:'
  return [title, ...undone.map((u) => `  ${u.action === 'removed' ? 'removed ' : 'restored'}  ${displayPath(u.path, cwd)}`)].join('\n')
}

function init(cwd: string): string {
  const existing = projectInstructionsPath(cwd)
  if (existing) return `${basename(existing)} already exists in this folder. Edit it to change the project instructions.`
  try {
    writeFileSync(join(cwd, 'LOCALCODE.md'), INSTRUCTIONS_TEMPLATE, 'utf8')
  } catch (err) {
    return `Could not create LOCALCODE.md: ${(err as Error).message}`
  }
  return [
    'Created LOCALCODE.md.',
    'Project instructions, sent to the model with every task.',
    'Fill in commands, conventions and what to avoid; keep it short.',
    'Preferences for all projects go in ~/.localcode/LOCALCODE.md.',
  ].join('\n')
}

/** Replace the history the model sees with a summary of the conversation. */
async function compact(ctx: CommandContext): Promise<StopReason> {
  const { session } = ctx
  if (session.busy) {
    ctx.say('Wait for the current turn to end, then compact.')
    return 'end_turn'
  }
  const summary = session.transcript
    .map((e) => {
      if (e.kind === 'user') return `User: ${e.text}`
      if (e.kind === 'text') return e.delta.trim() ? `Assistant: ${e.delta.trim()}` : null
      if (e.kind === 'tool_call') return `  [${e.tool}]`
      return null
    })
    .filter(Boolean)
    .join('\n')
  if (!summary) {
    ctx.say('Nothing to compact.')
    return 'end_turn'
  }
  let compacted = ''
  try {
    const result = await LLMRouter.stream(
      [{ role: 'system', content: COMPACT_SUMMARY_PROMPT }, { role: 'user', content: summary }],
      LLMRouter.forMode(ConfigManager.getInstance().get().llm, session.mode),
      (t) => { compacted += t },
      ctx.signal,
    )
    compacted = result.response || compacted
  } catch (err) {
    if (ctx.signal.aborted) return 'cancelled'
    ctx.say(`Could not compact: ${(err as Error).message}`)
    return 'end_turn'
  }
  if (ctx.signal.aborted) return 'cancelled'
  const text = parseThinking(compacted).response.trim()
  if (!text) {
    // Keep the history: an empty summary would make the agent forget everything.
    ctx.say('Could not compact: the model returned no summary.')
    return 'end_turn'
  }
  session.replaceHistory([{ role: 'assistant', content: `Summary of the conversation so far:\n${text}` }])
  ctx.say(`[Compacted]\n${text}`)
  return 'end_turn'
}
