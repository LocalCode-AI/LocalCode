import React from 'react'
import { Box, Text } from 'ink'
import { Fieldset } from './Fieldset'
import { theme } from '../shared/theme'
import type { FindState } from '../shared/transcriptFind'

/**
 * ctrl+f: the find bar, in the prompt's place while it is open (the prompt
 * keeps what you typed). Same frame as the prompt, titled "find"; the right
 * side counts where you are among the entries that match.
 *
 *   ┌─ find ───────────────────────────────── 2 of 5 ─┐
 *   │ ▍retry logic                                     │
 *   └───────────────────────────────────── this chat ─┘
 */
export const FindBar: React.FC<{
  width: number
  state: FindState
  /** Entries that match, and which one is shown (-1: none yet). */
  count: number
  at: number
}> = ({ width, state, count, at }) => {
  const q = state.query
  const typing = state.phase === 'typing'
  const before = q.value.slice(0, q.cursor)
  const under = q.value.slice(q.cursor, q.cursor + 1) || ' '
  const after = q.value.slice(q.cursor + 1)
  const right = !q.value.trim()
    ? []
    : count === 0
      ? [{ text: 'no match', color: theme.warn }]
      : [{ text: at >= 0 ? `${at + 1} of ${count}` : `${count} found`, color: theme.textMuted }]
  return (
    <Fieldset
      width={width}
      color={theme.border}
      title={[{ text: 'find', color: theme.primary }]}
      right={right}
      footer={[{ text: 'this chat', color: theme.textFaint }]}
    >
      <Box>
        <Box flexShrink={0} width={2}>
          <Text color={typing ? theme.primary : theme.textFaint}>▍</Text>
        </Box>
        <Box flexGrow={1} minWidth={0}>
          <Text wrap="truncate-end">
            {q.value ? (
              <>
                <Text color={theme.textBright}>{before}</Text>
                {typing ? <Text inverse>{under}</Text> : <Text color={theme.textBright}>{under === ' ' ? '' : under}</Text>}
                <Text color={theme.textBright}>{after}</Text>
              </>
            ) : (
              <>
                <Text inverse>F</Text>
                <Text color={theme.textFaint}>ind in this chat</Text>
              </>
            )}
          </Text>
        </Box>
      </Box>
    </Fieldset>
  )
}
