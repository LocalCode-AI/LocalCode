import React, { useMemo, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { Fieldset } from './Fieldset'
import { ListRow } from './ListRow'
import { editKey, EditorState } from '../shared/lineEditor'
import { searchHistory, matchRow } from '../shared/historySearch'
import { theme, ICON } from '../shared/theme'

interface Props {
  width: number
  /** Rows the panel may use. */
  maxRows: number
  /** Your earlier prompts, newest first. */
  history: string[]
  /** Enter: this prompt goes into the input (not sent). */
  onPick: (text: string) => void
  onCancel: () => void
}

/** Frame, query row and the line under it. */
const CHROME_ROWS = 4

/**
 * Ctrl+R: your earlier prompts from every chat, filtered as you type. ↑ ↓ or
 * ctrl+r again move through the matches, enter puts one into the prompt, esc
 * goes back to what you had.
 */
export const HistorySearch: React.FC<Props> = ({ width, maxRows, history, onPick, onCancel }) => {
  const [query, setQuery] = useState<EditorState>({ value: '', cursor: 0 })
  const [selected, setSelected] = useState(0)
  const matches = useMemo(() => searchHistory(history, query.value), [history, query.value])
  const total = useMemo(() => searchHistory(history, '').length, [history])

  const visible = Math.max(3, Math.min(10, maxRows - CHROME_ROWS))
  const sel = Math.min(selected, Math.max(0, matches.length - 1))
  const top = Math.max(0, Math.min(sel - visible + 1, matches.length - visible))
  const shown = matches.slice(top, top + visible)
  const pick = (i: number) => {
    const m = matches[i]
    if (m) onPick(m.text)
  }

  useInput((input, key) => {
    if (key.escape) return onCancel()
    // ctrl+r again: the next (older) match, as in a shell.
    if (key.ctrl && input === 'r') return setSelected((i) => Math.min(Math.max(0, matches.length - 1), i + 1))
    if (key.ctrl && input === 's') return setSelected((i) => Math.max(0, i - 1))
    const r = editKey(query, input, key, 1000)
    if (r.kind === 'submit') return pick(sel)
    if (r.kind === 'edge') {
      // ↑ goes to older prompts, which are further down the list.
      return setSelected((i) => (r.dir < 0 ? Math.min(Math.max(0, matches.length - 1), i + 1) : Math.max(0, i - 1)))
    }
    if (r.kind === 'edit') {
      // One line only: a pasted line break would be a search for nothing.
      const value = r.state.value.replace(/\n/g, ' ')
      setQuery({ value, cursor: Math.min(r.state.cursor, value.length) })
      if (value !== query.value) setSelected(0)
    }
  })

  const textW = Math.max(8, width - 8)
  const before = query.value.slice(0, query.cursor)
  const under = query.value.slice(query.cursor, query.cursor + 1) || ' '
  const after = query.value.slice(query.cursor + 1)

  return (
    <Fieldset
      width={width}
      color={theme.borderSubtle}
      title={[{ text: 'history', color: theme.primary }]}
      right={[{ text: query.value ? `${matches.length} of ${total}` : `${total} prompt${total === 1 ? '' : 's'}`, color: theme.textFaint }]}
      footer={[
        { text: '↑↓', color: theme.textMuted },
        { text: ' select   ', color: theme.textFaint },
        { text: 'enter', color: theme.textMuted },
        { text: ' use   ', color: theme.textFaint },
        { text: 'esc', color: theme.textMuted },
        { text: ' close', color: theme.textFaint },
      ]}
    >
      <Text wrap="truncate-end">
        <Text color={theme.primary}>{ICON.caret}</Text>
        {query.value ? (
          <>
            <Text color={theme.textBright}>{before}</Text>
            <Text inverse>{under}</Text>
            <Text color={theme.textBright}>{after}</Text>
          </>
        ) : (
          <>
            <Text inverse>S</Text>
            <Text color={theme.textFaint}>earch your earlier prompts</Text>
          </>
        )}
      </Text>
      <Text color={theme.thread}>{'─'.repeat(Math.max(0, width - 4))}</Text>
      {shown.length === 0 ? (
        <Text color={theme.textFaint} wrap="truncate-end">
          {total === 0 ? 'No prompts yet. The ones you send are kept here.' : `Nothing matches “${query.value}”.`}
        </Text>
      ) : (
        shown.map((m, i) => {
          const isSel = top + i === sel
          const row = matchRow(m, textW)
          return (
            <ListRow key={`${top + i}:${m.text}`} selected={isSel} onHover={() => setSelected(top + i)} onClick={() => pick(top + i)}>
              <Text color={isSel ? theme.textBright : theme.textMuted}>{row.before}</Text>
              <Text color={theme.primaryBright} bold>{row.hit}</Text>
              <Text color={isSel ? theme.textBright : theme.textMuted}>{row.after}</Text>
            </ListRow>
          )
        })
      )}
    </Fieldset>
  )
}
