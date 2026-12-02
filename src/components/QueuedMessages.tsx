import React from 'react'
import { Box, Text } from 'ink'
import { theme, ICON } from '../shared/theme'
import { mix, useGlow, useTween } from '../shared/anim'
import { useHitbox } from '../shared/mouse'
import type { TuiQueue } from '../hooks/useSlashCommands'

// What waits under the transcript, just above the prompt:
//
//   ◇ steer    use the other file                 next step
//   ◇ queued   and update the readme
//   paused  ↵ send   ↑ edit   ctrl+c clear
//
// A hollow knot is a message not on the thread yet: it moves onto it (◆) when
// the model gets it. A click on a queued one takes it back to the prompt.

/** Rows the list takes: one per message, and one more for the paused line. */
export function queuedRows(q: TuiQueue): number {
  const n = q.items.length + q.steers.length
  return n === 0 ? 0 : n + (q.paused ? 1 : 0)
}

const Row: React.FC<{
  kind: 'steer' | 'queued'
  text: string
  width: number
  note?: string
  onClick?: () => void
}> = ({ kind, text, width, note, onClick }) => {
  const [ref, hovered] = useHitbox({ onClick, disabled: !onClick })
  const hover = useTween(hovered ? 1 : 0, 140)
  // A message that just joined glows in, then settles to its quiet colour.
  const glow = useGlow(true, 700)
  const knot = kind === 'steer' ? theme.primary : theme.textDim
  const body = mix(mix(theme.textDim, theme.text, hover), theme.textBright, glow * 0.6)
  const label = kind === 'steer' ? 'steer ' : 'queued'
  const line = text.replace(/\s+/g, ' ').trim()
  return (
    <Box ref={ref} width={width}>
      <Box flexShrink={0}>
        <Text color={mix(knot, theme.primaryBright, glow * 0.5)}>◇ </Text>
        <Text color={theme.textFaint}>{label}   </Text>
      </Box>
      <Box flexGrow={1} minWidth={0}>
        <Text color={body} wrap="truncate-end">{line}</Text>
      </Box>
      {note && (
        <Box flexShrink={0} marginLeft={2}>
          <Text color={theme.textFaint}>{note}</Text>
        </Box>
      )}
    </Box>
  )
}

export const QueuedMessages: React.FC<{
  queue: TuiQueue
  width: number
  /** A queued message was clicked: take it back to the prompt. */
  onTakeBack?: (index: number) => void
}> = ({ queue, width, onTakeBack }) => {
  if (queuedRows(queue) === 0) return null
  return (
    <Box flexDirection="column" flexShrink={0} width={width}>
      {queue.steers.map((t, i) => (
        <Row key={`s${i}`} kind="steer" text={t} width={width} note="next step" />
      ))}
      {queue.items.map((t, i) => (
        <Row key={`q${i}`} kind="queued" text={t} width={width} onClick={onTakeBack ? () => onTakeBack(i) : undefined} />
      ))}
      {queue.paused && (
        <Text wrap="truncate-end">
          <Text color={theme.warn}>paused  </Text>
          <Text color={theme.textBright}>{ICON.enter}</Text>
          <Text color={theme.textMuted}> send   </Text>
          <Text color={theme.textBright}>{ICON.up}</Text>
          <Text color={theme.textMuted}> edit   </Text>
          <Text color={theme.textBright}>ctrl+c</Text>
          <Text color={theme.textMuted}> clear</Text>
        </Text>
      )}
    </Box>
  )
}
