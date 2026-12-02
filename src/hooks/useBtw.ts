// /btw in the TUI: a side question about the chat, answered in a card over the
// prompt (src/components/BtwCard.tsx). Nothing of it joins the chat; the card's
// earlier questions can be paged back to, and follow-ups see them (src/core/btw.ts).

import { useRef, useState } from 'react'
import type { AgentMessage, Message } from '../shared/types'
import { BtwError, BtwLog, askBtw, cleanQuestion, type BtwAsker } from '../core/btw'

export interface BtwEntry {
  question: string
  answer: string
  status: 'asking' | 'done' | 'error'
  error?: string
}

export interface BtwView {
  entries: BtwEntry[]
  /** The entry the card shows. */
  index: number
}

/**
 * The conversation as a side question sees it in the TUI: the history, and
 * while a task runs, its message and the steps so far.
 */
export function tuiSideContext(conv: Message[], messages: AgentMessage[], running: boolean, steps: Message[]): Message[] {
  if (!running) return conv
  const own = [...messages].reverse().find((m) => m.type === 'text' && m.content.startsWith('> ') && !m.content.startsWith('> ['))
  return [...conv, ...(own ? [{ role: 'user' as const, content: own.content.slice(2) }] : []), ...steps]
}

export function useBtw(o: { context: () => Message[]; asker: () => BtwAsker }) {
  const [view, setView] = useState<BtwView | null>(null)
  const viewRef = useRef<BtwView | null>(null)
  const logRef = useRef(new BtwLog())
  /** Every side question asked this session, for paging; kept while the card is closed. */
  const entriesRef = useRef<BtwEntry[]>([])
  const runRef = useRef<AbortController | null>(null)

  const show = (v: BtwView | null) => {
    viewRef.current = v
    setView(v)
  }
  const update = (i: number, patch: Partial<BtwEntry>) => {
    const entries = entriesRef.current
    if (!entries[i]) return
    entries[i] = { ...entries[i], ...patch }
    entriesRef.current = [...entries]
    if (viewRef.current) show({ entries: entriesRef.current, index: viewRef.current.index })
  }

  /** Opens the card on a new side question, or on the last ones with none. */
  const ask = (raw: string) => {
    const question = cleanQuestion(raw)
    if (!question) {
      if (entriesRef.current.length) show({ entries: entriesRef.current, index: entriesRef.current.length - 1 })
      else show({ entries: [{ question: '', answer: '', status: 'error', error: 'Ask a question after /btw, for example: /btw what does this function return?' }], index: 0 })
      return
    }
    // One at a time: a new question stops the one still being answered.
    runRef.current?.abort()
    const ctl = new AbortController()
    runRef.current = ctl
    const i = entriesRef.current.length
    entriesRef.current = [...entriesRef.current, { question, answer: '', status: 'asking' }]
    show({ entries: entriesRef.current, index: i })
    void askBtw({
      context: o.context(), earlier: logRef.current.all, question, ask: o.asker(), signal: ctl.signal,
      onText: (soFar) => update(i, { answer: soFar }),
    }).then(
      (answer) => {
        logRef.current.add({ question, answer })
        update(i, { answer, status: 'done' })
      },
      (e) => {
        if (ctl.signal.aborted) return update(i, { status: 'error', error: 'Stopped.' })
        update(i, { status: 'error', error: e instanceof BtwError ? e.message : `The model could not answer: ${(e as Error)?.message ?? String(e)}` })
      },
    ).finally(() => { if (runRef.current === ctl) runRef.current = null })
  }

  /** esc: the card goes, and an answer still coming stops. */
  const close = () => {
    runRef.current?.abort()
    runRef.current = null
    show(null)
  }

  const page = (dir: -1 | 1) => {
    const v = viewRef.current
    if (!v) return
    const index = Math.max(0, Math.min(v.entries.length - 1, v.index + dir))
    if (index !== v.index) show({ ...v, index })
  }

  /** /new, /clear: a new chat starts without the old side questions. */
  const reset = () => {
    close()
    entriesRef.current = []
    logRef.current.clear()
  }

  return { view, ask, close, page, reset }
}
