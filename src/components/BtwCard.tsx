import React, { useEffect, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { Fieldset } from './Fieldset'
import { Working } from './Working'
import { theme, ICON } from '../shared/theme'
import { stripControl, truncEnd } from '../shared/utils'
import type { BtwView } from '../hooks/useBtw'

interface Props {
  width: number
  /** Rows the answer may take before it scrolls. */
  maxRows: number
  view: BtwView
  onPage: (dir: -1 | 1) => void
  onClose: () => void
}

/** Lines of `text` folded to `width` columns, control characters out. */
function wrapped(text: string, width: number): string[] {
  const out: string[] = []
  for (const raw of stripControl(text.replace(/\t/g, '  ').replace(/\r/g, '')).split('\n')) {
    let line = raw
    if (!line) { out.push(''); continue }
    while (line.length > width) {
      const cut = line.lastIndexOf(' ', width)
      const at = cut > width / 2 ? cut : width
      out.push(line.slice(0, at))
      line = line.slice(at).replace(/^ /, '')
    }
    out.push(line)
  }
  return out
}

/**
 * /btw: a side question and its answer in a card over the prompt. The chat
 * does not keep either. ←→ pages through this session's side questions,
 * ↑↓ scrolls a long answer, esc closes (and stops an answer still coming).
 */
export const BtwCard: React.FC<Props> = ({ width: widthProp, maxRows, view, onPage, onClose }) => {
  const width = Math.max(36, widthProp)
  const entry = view.entries[view.index]
  const inner = width - 4
  const lines = entry ? wrapped(entry.answer, inner) : []
  const rows = Math.max(3, maxRows)
  const [scroll, setScroll] = useState(0)
  const [startedAt, setStartedAt] = useState(Date.now())
  // Another entry starts at its top; a streaming answer follows its end.
  useEffect(() => { setScroll(0); setStartedAt(Date.now()) }, [view.index])
  const top = entry?.status === 'asking' ? Math.max(0, lines.length - rows) : Math.min(scroll, Math.max(0, lines.length - rows))

  useInput((_ch, key) => {
    if (key.escape) return onClose()
    if (key.leftArrow) return onPage(-1)
    if (key.rightArrow) return onPage(1)
    if (key.upArrow) return setScroll(() => Math.max(0, top - 1))
    if (key.downArrow) return setScroll(() => Math.min(Math.max(0, lines.length - rows), top + 1))
  })

  const many = view.entries.length > 1
  const footer = [
    ...(many ? [{ text: '←→', color: theme.textMuted }, { text: ' earlier, later   ', color: theme.textFaint }] : []),
    ...(lines.length > rows ? [{ text: '↑↓', color: theme.textMuted }, { text: ' scroll   ', color: theme.textFaint }] : []),
    { text: 'esc', color: theme.textMuted },
    { text: ' close', color: theme.textFaint },
  ]

  return (
    <Fieldset
      width={width}
      color={theme.borderSubtle}
      title={[{ text: 'btw', color: theme.primary }]}
      right={[{ text: many ? `${view.index + 1} of ${view.entries.length}` : 'not kept in the chat', color: theme.textFaint }]}
      footer={footer}
    >
      {entry?.question ? (
        <Text wrap="truncate-end">
          <Text color={theme.primary}>{ICON.you} </Text>
          <Text color={theme.text}>{truncEnd(stripControl(entry.question.replace(/\s+/g, ' ')), inner - 2)}</Text>
        </Text>
      ) : null}
      {entry?.question ? <Text color={theme.thread}>{'─'.repeat(Math.max(0, inner))}</Text> : null}
      {entry?.status === 'asking' && !entry.answer ? (
        <Working label="Thinking" startedAt={startedAt} />
      ) : (
        <Box flexDirection="column">
          {lines.slice(top, top + rows).map((l, i) => (
            <Text key={top + i} color={theme.text}>{l || ' '}</Text>
          ))}
          {entry?.status === 'error' ? (
            <Text color={entry.error === 'Stopped.' ? theme.textDim : theme.error} wrap="wrap">{stripControl(entry.error ?? '')}</Text>
          ) : null}
        </Box>
      )}
    </Fieldset>
  )
}
