import React from 'react'
import { Box, Text } from 'ink'
import { theme } from '../shared/theme'
import { mix, useColorTween, useProgress } from '../shared/anim'
import type { BoardView, ThreadRecord, ThreadStatus } from '../agent/threads'
import { KNOT, STATUS_WORD } from '../hooks/threadsCommand'

// The coordinator's view (/threads), above the prompt, hanging off the thread:
//
//   ◇ threads  Add a feature and its tests             1 running · 1 queued
//     ├─ ● 1  Feature    localcode/feature     read a.txt
//     └─ ○ 2  Tests      queued
//
// Blue knots work, brass ones wait for you, green ones are done, red ones
// failed, faint ones wait in line or were stopped. Once every thread ended the
// branches fold into the header line until you look at them with /threads.

/** Thread rows shown at most; the rest fold into one row. */
export const THREAD_ROWS = 4

/** Rows the view takes. */
export function threadsRows(view: BoardView | null): number {
  if (!view) return 0
  if (view.state === 'done' || view.state === 'planning' || view.state === 'proposed') return 1
  const n = view.threads.length
  return 1 + Math.min(n, THREAD_ROWS) + (n > THREAD_ROWS ? 1 : 0)
}

const knotColor = (s: ThreadStatus): string => {
  if (s === 'running' || s === 'starting') return theme.primary
  if (s === 'waiting') return theme.warn
  if (s === 'done') return theme.success
  if (s === 'failed') return theme.error
  return theme.textFaint
}

/** The header's right side: how many run, wait, queue, ended. */
export function threadsSummary(view: BoardView): string {
  if (view.state === 'planning') return 'planning'
  if (view.state === 'proposed') return `plan of ${view.plan?.length ?? 0} · /threads start`
  const n = (s: ThreadStatus[]) => view.threads.filter((t) => s.includes(t.status)).length
  const parts = [
    n(['starting', 'running']) && `${n(['starting', 'running'])} running`,
    n(['waiting']) && `${n(['waiting'])} ${n(['waiting']) === 1 ? 'waits' : 'wait'} for you`,
    n(['queued']) && `${n(['queued'])} queued${view.paused ? ' (paused)' : ''}`,
    n(['done']) && `${n(['done'])} done`,
    n(['failed', 'cancelled', 'stopped']) && `${n(['failed', 'cancelled', 'stopped'])} stopped`,
  ].filter(Boolean)
  return view.state === 'done' ? `${parts.join(' · ')} · /threads to review` : parts.join(' · ')
}

const Row: React.FC<{ t: ThreadRecord; last: boolean; width: number }> = ({ t, last, width }) => {
  const color = useColorTween(knotColor(t.status), 450)
  const right = t.status === 'running' || t.status === 'starting' ? (t.lastStep ?? STATUS_WORD[t.status]) : STATUS_WORD[t.status]
  return (
    <Box width={width} flexShrink={0}>
      <Box flexShrink={0}>
        <Text color={theme.thread}>{'  '}{last ? '└─' : '├─'} </Text>
        <Text color={color}>{KNOT[t.status]} </Text>
        <Text color={theme.textFaint}>{String(t.index).padEnd(3)}</Text>
      </Box>
      <Box flexGrow={1} minWidth={0}>
        <Text color={t.status === 'cancelled' || t.status === 'stopped' ? theme.textDim : theme.text} wrap="truncate-end">
          {t.title}
          {t.branch ? <Text color={theme.textFaint}>{`  ${t.branch}`}</Text> : null}
        </Text>
      </Box>
      <Box flexShrink={0} marginLeft={2}>
        <Text color={t.status === 'waiting' ? theme.warn : theme.textFaint} wrap="truncate-end">{right.length > 36 ? `${right.slice(0, 35)}…` : right}</Text>
      </Box>
    </Box>
  )
}

export const ThreadsLine: React.FC<{ view: BoardView | null; width: number }> = ({ view, width }) => {
  const key = view ? `${view.state}:${view.threads.map((t) => t.status).join(',')}` : ''
  const glow = 1 - useProgress(key, 500)
  const waiting = !!view?.threads.some((t) => t.status === 'waiting')
  const knot = useColorTween(!view ? theme.textFaint : waiting || view.state === 'proposed' ? theme.warn : view.state === 'done' ? theme.success : theme.primary, 450)
  if (!view) return null
  const open = threadsRows(view) > 1
  const shown = open ? view.threads.slice(0, THREAD_ROWS) : []
  const more = open ? view.threads.length - shown.length : 0
  return (
    <Box flexDirection="column" width={width} flexShrink={0}>
      <Box width={width} flexShrink={0}>
        <Box flexShrink={0}>
          <Text color={mix(knot, theme.textBright, glow * 0.4)}>◇ </Text>
          <Text color={theme.textFaint}>threads  </Text>
        </Box>
        <Box flexGrow={1} minWidth={0}>
          <Text color={theme.text} wrap="truncate-end">{view.goal}</Text>
        </Box>
        <Box flexShrink={0} marginLeft={2}>
          <Text color={waiting || view.state === 'proposed' ? theme.warn : theme.textMuted} wrap="truncate-end">{threadsSummary(view)}</Text>
        </Box>
      </Box>
      {shown.map((t, i) => <Row key={t.index} t={t} last={i === shown.length - 1 && more === 0} width={width} />)}
      {more > 0 && (
        <Text color={theme.textFaint}>{'  '}└─ {more} more · /threads</Text>
      )}
    </Box>
  )
}
