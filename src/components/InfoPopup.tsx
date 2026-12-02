import React from 'react'
import { Box, Text } from 'ink'
import { theme } from '../shared/theme'
import { Fieldset } from './Fieldset'
import { splitMarked } from '../hooks/searchCommand'

interface InfoPopupProps {
  title: string
  content: string
  scroll: number
  /** Most rows the popup may take, frame included. */
  maxRows: number
  termCols: number
}

/** Rows the frame costs: the top and bottom border (labels sit in them). */
export const INFO_FRAME_ROWS = 2

function renderLine(line: string, i: number, termCols: number): React.ReactElement {
  const maxW = termCols - 8
  if (!line.trim()) return <Text key={i}> </Text>

  // Unified diff lines (/diff): added, removed, hunk and file headers.
  if (/^diff --git /.test(line)) {
    return <Text key={i} color={theme.textBright} bold wrap="truncate-end">{line.slice(11)}</Text>
  }
  if (/^(\+\+\+|---|index |new file|deleted file)/.test(line)) {
    return <Text key={i} color={theme.textFaint} wrap="truncate-end">{line.slice(0, maxW)}</Text>
  }
  if (/^@@/.test(line)) return <Text key={i} color={theme.primary} wrap="truncate-end">{line.slice(0, maxW)}</Text>
  if (/^\+/.test(line)) return <Text key={i} color={theme.diffAddFg} wrap="truncate-end">{line.slice(0, maxW)}</Text>
  if (/^-/.test(line)) return <Text key={i} color={theme.diffDelFg} wrap="truncate-end">{line.slice(0, maxW)}</Text>

  // /context: the bar, each part in its own texture, the free rest a ghost line.
  const bar = /^ {2}([█▓▒░▆▃]*)(─*)(?: {2}(\d+)%)?$/.exec(line)
  if (bar && (bar[1] || bar[2])) {
    const share = bar[3] ? Number(bar[3]) : 0
    const fill = share >= 95 ? theme.error : share >= 80 ? theme.warn : theme.primary
    return (
      <Text key={i} wrap="truncate-end">
        {'  '}
        <Text color={fill}>{bar[1]}</Text>
        <Text color={theme.textGhost}>{bar[2]}</Text>
        {bar[3] ? <Text color={theme.textFaint}>  {bar[3]}%</Text> : null}
      </Text>
    )
  }
  // /usage: a row hanging off the thread, "├─ Wed 2 Dec  ━━━━━━──────  3.1k  82k in": the
  // value drawn as a heavy line along a ghost of the thread, the number bright, the rest quiet.
  const row = /^ {2}([├└]─) (.+? +)(━*─*) {2}( *\S+(?: \S+)?)((?: {2}.*)?)$/.exec(line)
  if (row && row[3]) {
    const fill = /^━*/.exec(row[3])![0]
    return (
      <Text key={i} wrap="truncate-end">
        <Text color={theme.thread}>{`  ${row[1]} `}</Text>
        <Text color={theme.textDim}>{row[2]}</Text>
        <Text color={theme.primary}>{fill}</Text>
        <Text color={theme.textGhost}>{row[3].slice(fill.length)}</Text>
        <Text color={theme.textBright}>{`  ${row[4]}`}</Text>
        <Text color={theme.textFaint}>{row[5]}</Text>
      </Text>
    )
  }
  // /context: a part hanging off the thread, "├─ ▓ Project rules ····· 1.2k  LOCALCODE.md".
  const part = /^ {2}([├└]─) (\S) (.+?) (·+) +(\S+)((?: {2}.*)?)$/.exec(line)
  if (part) {
    return (
      <Text key={i} wrap="truncate-end">
        <Text color={theme.thread}>{`  ${part[1]} `}</Text>
        <Text color={part[2] === '─' ? theme.textGhost : theme.primary}>{part[2]} </Text>
        <Text color={theme.textDim}>{part[3]} </Text>
        <Text color={theme.textGhost}>{part[4]}</Text>
        <Text color={theme.textBright}>{line.slice(line.indexOf(part[4]) + part[4].length, line.length - part[6].length)}</Text>
        <Text color={theme.textFaint}>{part[6]}</Text>
      </Text>
    )
  }

  // /search: a chat as a knot with its title and place, the found place hanging under it on the
  // thread, the words lit up the way ctrl+f lights them up.
  const chat = /^ {2}■ (.+?)(?: {2}(.*))?$/.exec(line)
  if (chat) {
    return (
      <Text key={i} wrap="truncate-end">
        <Text color={theme.primary}>{'  ■ '}</Text>
        <Text color={theme.textBright}>{chat[1]}</Text>
        {chat[2] ? <Text color={theme.textFaint}>{`  ${chat[2]}`}</Text> : null}
      </Text>
    )
  }
  const found = /^ {2}│(?: (\S+ *)(.*))?$/.exec(line)
  if (found) {
    return (
      <Text key={i} wrap="truncate-end">
        <Text color={theme.thread}>{'  │ '}</Text>
        {found[1] ? <Text color={theme.textFaint}>{found[1]}</Text> : null}
        {splitMarked(found[2] ?? '').map((part, j) => part.hit
          ? <Text key={j} color={theme.primaryBright} bold>{part.text}</Text>
          : <Text key={j} color={theme.textMuted}>{part.text}</Text>)}
      </Text>
    )
  }

  if (/^\*\*.+\*\*$/.test(line.trim())) {
    return <Text key={i} color={theme.textBright} bold wrap="truncate-end">{line.replace(/\*\*/g, '')}</Text>
  }

  const isKv = /^\s{2}\S.*\s:\s/.test(line)
  if (isKv) {
    const ci = line.indexOf(' : ')
    return (
      <Box key={i}>
        <Text wrap="truncate-end">
          <Text color={theme.textDim}>{line.slice(0, ci)} </Text>
          <Text color={theme.textGhost}>: </Text>
          <Text color={theme.textBright}>{line.slice(ci + 3)}</Text>
        </Text>
      </Box>
    )
  }

  if (/^\s{2}[/$!\\]/.test(line)) {
    const si = line.search(/\s{2,}/)
    const cmd  = si > 0 ? line.slice(0, si) : line
    const desc = si > 0 ? line.slice(si).trim() : ''
    return (
      <Box key={i}>
        <Text wrap="truncate-end">
          <Text color={theme.primary}>{cmd}</Text>
          {desc ? <Text color={theme.textFaint}>  {desc}</Text> : null}
        </Text>
      </Box>
    )
  }

  if (/^\s{2}\S/.test(line)) {
    return <Text key={i} color={theme.textMuted} wrap="truncate-end">{line.slice(0, maxW)}</Text>
  }

  return <Text key={i} color={theme.text} wrap="truncate-end">{line.slice(0, maxW)}</Text>
}

export const InfoPopup: React.FC<InfoPopupProps> = ({ title, content, scroll, maxRows, termCols }) => {
  const lines = content.split('\n')
  // As tall as the content, but never taller than the space it was given.
  const bodyH = Math.max(1, Math.min(lines.length, maxRows - INFO_FRAME_ROWS))
  const clamped = Math.min(scroll, Math.max(0, lines.length - bodyH))
  const visible = lines.slice(clamped, clamped + bodyH)
  const scrolls = lines.length > bodyH
  const position = scrolls ? `${clamped + 1}–${clamped + visible.length} of ${lines.length}` : ''

  return (
    <Fieldset
      width={termCols}
      color={theme.borderSubtle}
      title={[{ text: title.toLowerCase(), color: theme.primary }]}
      right={position ? [{ text: position, color: theme.textFaint }] : []}
      footer={[
        ...(scrolls
          ? [
              { text: '↑↓ PgUp PgDn', color: theme.textMuted },
              { text: ' scroll   ', color: theme.textFaint },
            ]
          : []),
        { text: 'esc', color: theme.textMuted },
        { text: ' close', color: theme.textFaint },
      ]}
    >
      {visible.map((line, i) => renderLine(line, i, termCols))}
    </Fieldset>
  )
}
