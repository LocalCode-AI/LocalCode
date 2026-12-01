import React from 'react'
import { Box, Text } from 'ink'
import { theme, ICON } from '../shared/theme'
import type { Hunk } from '../agent/hunks'

// The permission card's diff when a change has several hunks: each one under a
// knot that is filled while it is taken and hollow when it is left out. The
// focused hunk carries the caret; space flips it, the arrows move.

type Row =
  | { kind: 'head'; hunk: number }
  | { kind: 'context' | 'removed' | 'added'; hunk: number; text: string; lineNo: number }

const TAKEN = '●'
const LEFT_OUT = '○'

function rowsOf(hunks: Hunk[]): Row[] {
  const rows: Row[] = []
  hunks.forEach((h, i) => {
    rows.push({ kind: 'head', hunk: i })
    const firstCtx = h.oldStart - h.before.length
    h.before.forEach((text, k) => rows.push({ kind: 'context', hunk: i, text, lineNo: firstCtx + k }))
    h.oldLines.forEach((text, k) => rows.push({ kind: 'removed', hunk: i, text, lineNo: h.oldStart + k }))
    h.newLines.forEach((text, k) => rows.push({ kind: 'added', hunk: i, text, lineNo: h.newStart + k }))
    const afterAt = h.oldStart + h.oldLines.length
    h.after.forEach((text, k) => rows.push({ kind: 'context', hunk: i, text, lineNo: afterAt + k }))
  })
  return rows
}

/** Rows the list takes at most (for sizing the card). */
export const hunkListRows = (hunks: Hunk[]): number => rowsOf(hunks).length

/** "change 2 of 3, lines 8 to 9" */
function where(h: Hunk): string {
  const n = Math.max(h.oldLines.length, 1)
  return n > 1 ? `lines ${h.oldStart} to ${h.oldStart + n - 1}` : `line ${h.oldStart}`
}

interface Props {
  hunks: Hunk[]
  /** Taken (true) or left out, per hunk. */
  on: boolean[]
  focus: number
  /** Rows available; the list scrolls to keep the focused hunk in view. */
  maxLines: number
}

export const HunkList: React.FC<Props> = ({ hunks, on, focus, maxLines }) => {
  const rows = rowsOf(hunks)
  const cap = Math.max(4, maxLines)
  let start = 0
  let end = rows.length
  if (rows.length > cap) {
    // Show the focused hunk from its head down, as far as it fits (the row
    // before the head turns into the "more above" note).
    const head = rows.findIndex((r) => r.kind === 'head' && r.hunk === focus)
    start = Math.max(0, Math.min(head - 1, rows.length - cap))
    end = start + cap
  }
  const above = start
  const below = rows.length - end
  // One row each for the "more above / below" notes.
  const shown = rows.slice(start + (above ? 1 : 0), end - (below ? 1 : 0))
  const gutterW = Math.max(4, ...shown.map((r) => (r.kind === 'head' ? 0 : String(r.lineNo).length)))
  const more = (n: number, dir: string) => (
    <Text color={theme.textFaint}>{' '.repeat(gutterW + 1)}{ICON.ellipsis} {n} more line{n !== 1 ? 's' : ''} {dir}</Text>
  )

  return (
    <Box flexDirection="column" flexShrink={0} paddingLeft={1}>
      {above > 0 && more(above + 1, 'above')}
      {shown.map((r, i) => {
        const taken = on[r.hunk] !== false
        if (r.kind === 'head') {
          const focused = r.hunk === focus
          return (
            <Box key={i}>
              <Text color={focused ? theme.primaryBright : theme.textGhost}>{focused ? ICON.selected : ICON.unselected}</Text>
              <Text color={taken ? theme.primaryBright : theme.textFaint}>{taken ? TAKEN : LEFT_OUT} </Text>
              <Text color={focused ? theme.textBright : taken ? theme.text : theme.textFaint}>change {r.hunk + 1} of {hunks.length}</Text>
              <Text color={theme.textFaint}>  {where(hunks[r.hunk])}{taken ? '' : ', left out'}</Text>
            </Box>
          )
        }
        const num = String(r.lineNo).padStart(gutterW)
        const text = r.text.replace(/\r$/, '')
        if (r.kind === 'context') {
          return (
            <Box key={i}>
              <Text color={theme.textGhost}>{num} </Text>
              <Text color={taken ? theme.textDim : theme.textGhost} wrap="truncate-end">  {text}</Text>
            </Box>
          )
        }
        const sign = r.kind === 'removed' ? '-' : '+'
        if (!taken) {
          // Left out: quiet, struck through, no tint.
          return (
            <Box key={i}>
              <Text color={theme.textGhost}>{num} </Text>
              <Text color={theme.textFaint} strikethrough wrap="truncate-end">{sign} {text || ' '}</Text>
            </Box>
          )
        }
        return (
          <Box key={i}>
            <Text color={theme.textFaint}>{num} </Text>
            <Text
              backgroundColor={r.kind === 'removed' ? theme.diffDelBg : theme.diffAddBg}
              color={r.kind === 'removed' ? theme.diffDelFg : theme.diffAddFg}
              wrap="truncate-end"
            >{sign} {text || ' '}</Text>
          </Box>
        )
      })}
      {below > 0 && more(below + 1, 'below')}
    </Box>
  )
}
