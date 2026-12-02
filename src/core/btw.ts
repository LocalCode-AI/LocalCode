// /btw: a quick side question about the chat. The model sees the conversation
// so far and the question, but gets no tools, and neither the question nor its
// answer joins the chat: the history the model sees for the next task and the
// transcript stay as they were. Follow-up side questions see the earlier ones
// of the same chat (the last few, cut short), so "and why?" works.
//
// Shared by the TUI (src/hooks/useBtw.ts) and the ACP server (src/acp/btw.ts).

import { ConfigManager } from '../config/ConfigManager'
import { LLMRouter } from '../llm/LLMRouter'
import type { ChatMode } from './events'
import type { Message } from '../shared/types'
import { parseThinking } from '../shared/utils'

/** One side question and what came back. */
export interface BtwExchange { question: string; answer: string }

/** Side questions a chat remembers for its follow-ups. */
export const BTW_KEEP = 10
/** Earlier side questions the model sees with a new one. */
export const BTW_SEND = 5
/** Characters of an earlier answer the model sees again. */
export const BTW_ANSWER_MAX = 2000
/** Longest side question taken. */
export const BTW_QUESTION_MAX = 4000

export const BTW_SYSTEM_PROMPT = [
  'You answer a quick side question about the conversation below, while the main task may still be going on.',
  'You have no tools in this answer: do not call any, do not write tool calls, and do not offer to run, read or change anything.',
  'Answer from what the conversation already shows. Be brief and direct: a few sentences, a short list or a small code snippet.',
  'When the conversation does not tell, say so in one sentence.',
].join('\n')

const PREFIX = 'Side question (answer it briefly, this is not a new task): '

/** "/btw <question>": the question ('' when none was given); null when `text` is no /btw. */
export function btwQuestion(text: string): string | null {
  const m = /^\/btw(?:\s+([\s\S]*))?$/.exec(text.trim())
  return m ? (m[1] ?? '').trim() : null
}

/** The question as the model gets it: control characters out, at most BTW_QUESTION_MAX characters. */
export function cleanQuestion(q: string): string {
  // eslint-disable-next-line no-control-regex
  return q.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, BTW_QUESTION_MAX)
}

/** Neighbours of the same role become one message: some chat templates want them alternating. */
function merged(messages: Message[]): Message[] {
  const out: Message[] = []
  for (const m of messages) {
    const last = out.at(-1)
    if (last && last.role === m.role && m.role !== 'system' && !last.tool_calls && !m.tool_calls && !last.tool_call_id && !m.tool_call_id) {
      out[out.length - 1] = { ...last, content: `${last.content}\n\n${m.content}`, ...(last.images || m.images ? { images: [...(last.images ?? []), ...(m.images ?? [])] } : {}) }
    } else {
      out.push({ ...m })
    }
  }
  return out
}

/**
 * What the model gets for a side question: the side-question instructions, the
 * conversation, the last few side questions with their answers (cut short),
 * then the question. Native tool calls in the conversation become text, since
 * this request offers no tools.
 */
export function btwMessages(context: Message[], earlier: BtwExchange[], question: string): Message[] {
  const conversation: Message[] = context
    .filter((m) => m.role !== 'system')
    .map((m): Message => {
      if (m.role === 'tool') return { role: 'user', content: `Tool result:\n${m.content}` }
      if (m.tool_calls?.length) {
        const calls = m.tool_calls.map((c) => `{"tool": ${JSON.stringify(c.name)}, "arguments": ${c.arguments || '{}'}}`).join('\n')
        return { role: 'assistant', content: [m.content, calls].filter(Boolean).join('\n') }
      }
      return { role: m.role, content: m.content, ...(m.images ? { images: m.images } : {}) }
    })
  const asides: Message[] = earlier.slice(-BTW_SEND).flatMap((x): Message[] => [
    { role: 'user', content: PREFIX + x.question },
    { role: 'assistant', content: x.answer.length > BTW_ANSWER_MAX ? x.answer.slice(0, BTW_ANSWER_MAX) + '…' : x.answer },
  ])
  return merged([
    { role: 'system', content: BTW_SYSTEM_PROMPT },
    ...conversation,
    ...asides,
    { role: 'user', content: PREFIX + question },
  ])
}

/** The answer as the user reads it: without the model's thinking. */
export function visibleAnswer(raw: string): string {
  return parseThinking(raw).response.trim()
}

/** Asks the model; `onText` gets the visible answer so far. Returns the raw reply. Tests pass a fake. */
export type BtwAsker = (messages: Message[], onText: (soFar: string) => void, signal: AbortSignal) => Promise<string>

/** The real one: the chat's model (per mode), thinking off where the server can turn it off, no tools. */
export function modelAsker(mode: ChatMode): BtwAsker {
  return async (messages, onText, signal) => {
    const llm = LLMRouter.forMode(ConfigManager.getInstance().get().llm, mode)
    let raw = ''
    const result = await LLMRouter.stream(messages, { ...llm, thinking: 'off' }, (t) => {
      raw += t
      onText(visibleAnswer(raw))
    }, signal)
    return result.response || raw
  }
}

export class BtwError extends Error {}

/**
 * One side question: asks, streams the visible answer to `onText`, and returns
 * the answer. Throws BtwError when there is no question or no answer; an abort
 * rejects with the signal's reason.
 */
export async function askBtw(o: {
  context: Message[]
  earlier: BtwExchange[]
  question: string
  ask: BtwAsker
  onText?: (soFar: string) => void
  signal: AbortSignal
}): Promise<string> {
  const question = cleanQuestion(o.question)
  if (!question) throw new BtwError('Ask a question after /btw, for example: /btw what does this function return?')
  let last = ''
  const raw = await o.ask(btwMessages(o.context, o.earlier, question), (soFar) => {
    if (o.signal.aborted || soFar === last) return
    last = soFar
    o.onText?.(soFar)
  }, o.signal)
  if (o.signal.aborted) throw new BtwError('Stopped.')
  const answer = visibleAnswer(raw)
  if (!answer) throw new BtwError('The model gave no answer.')
  return answer
}

/** A chat's side questions, newest last, at most BTW_KEEP. */
export class BtwLog {
  private items: BtwExchange[] = []

  get all(): BtwExchange[] { return [...this.items] }

  add(x: BtwExchange): void {
    this.items.push({ question: x.question, answer: x.answer })
    if (this.items.length > BTW_KEEP) this.items.splice(0, this.items.length - BTW_KEEP)
  }

  clear(): void { this.items = [] }
}
