import React, { useEffect, useState } from 'react'
import { Box, Text } from 'ink'
import { theme } from '../shared/theme'
import type { VoiceView } from '../hooks/voiceCommand'

// Dictation (/voice), one row above the prompt while it records or transcribes:
//
//   ◆ voice   recording 0:07 with sox              /voice stops · /voice cancel drops
//
// The knot is blue like a running step.

/** Rows the line takes: one while dictation runs. */
export function voiceRows(view: VoiceView | null): number {
  return view ? 1 : 0
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export const VoiceLine: React.FC<{ view: VoiceView | null; width: number }> = ({ view, width }) => {
  const [now, setNow] = useState(() => Date.now())
  const recording = view?.phase === 'recording'
  useEffect(() => {
    if (!recording) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [recording])
  if (!view) return null
  const state = recording ? `recording ${clock(now - view.startedAt)} with ${view.recorder}` : 'transcribing…'
  const keys = recording ? '/voice stops · /voice cancel drops' : '/voice cancel stops'
  return (
    <Box width={width} flexShrink={0}>
      <Box flexShrink={0}>
        <Text color={theme.primary}>◆ </Text>
        <Text color={theme.textFaint}>voice  </Text>
      </Box>
      <Box flexGrow={1} minWidth={0}>
        <Text color={theme.text} wrap="truncate-end">{state}</Text>
      </Box>
      <Box flexShrink={0} marginLeft={2}>
        <Text color={theme.textFaint} wrap="truncate-end">{keys}</Text>
      </Box>
    </Box>
  )
}
