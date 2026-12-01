import React, { useMemo, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { Fieldset } from './Fieldset'
import { ListRow } from './ListRow'
import { theme, ICON } from '../shared/theme'
import { stripControl, truncEnd } from '../shared/utils'
import type { FilePlan } from '../agent/fileHistory'
import type { RewindMode } from '../core/rewind'

/** One of your messages, newest first. */
export interface RewindItem { id: string; text: string }

/** What going back to a message would do to the files (paths relative to the folder). */
export interface RewindFiles { tracked: boolean; files: FilePlan[]; incomplete: boolean }

interface Props {
  width: number
  items: RewindItem[]
  preview: (id: string) => RewindFiles
  /** overwrite: files changed since LocalCode did go back too (the card named them). */
  onApply: (id: string, mode: RewindMode, overwrite: boolean) => void
  onCancel: () => void
}

const MAX_VISIBLE = 8
/** Files listed by name before "and N more". */
const MAX_FILES = 4

const OPTIONS: Record<RewindMode, { label: string; hint: string }> = {
  all: { label: 'Chat and files', hint: 'the message and what followed go, files back to before it' },
  chat: { label: 'Chat only', hint: 'files stay as they are now' },
  files: { label: 'Files only', hint: 'the chat stays as it is' },
}

const hints = (enter: string, esc: string) => [
  { text: '↑↓', color: theme.textMuted },
  { text: ' select   ', color: theme.textFaint },
  { text: 'enter', color: theme.textMuted },
  { text: ` ${enter}   `, color: theme.textFaint },
  { text: 'esc', color: theme.textMuted },
  { text: ` ${esc}`, color: theme.textFaint },
]

/** One line of a message: its first line, white space folded. */
const oneLine = (s: string) => stripControl(s.replace(/\s+/g, ' ')).trim()

/** A path as the card shows it: no escape sequences from a file name reach the terminal. */
const shown = (f: FilePlan) => stripControl(f.path)

const names = (files: FilePlan[]) =>
  files.slice(0, MAX_FILES).map(shown).join(', ') + (files.length > MAX_FILES ? ` and ${files.length - MAX_FILES} more` : '')

/**
 * /rewind (or esc esc): pick one of your messages, newest first, then how far
 * to go back: the chat and the files, the chat only, or the files only.
 * Files you changed after LocalCode are named before they are overwritten.
 */
export const RewindPicker: React.FC<Props> = ({ width: widthProp, items, preview, onApply, onCancel }) => {
  const width = Math.max(36, widthProp)
  const [sel, setSel] = useState(0)
  const [picked, setPicked] = useState<RewindItem | null>(null)
  const [opt, setOpt] = useState(0)

  const files = useMemo(() => (picked ? preview(picked.id) : null), [picked])
  const moving = files ? files.files.filter((f) => f.action !== 'none') : []
  const modes: RewindMode[] = files?.tracked && moving.length ? ['all', 'chat', 'files'] : ['chat']
  const changed = moving.filter((f) => f.changed && f.action !== 'unavailable')

  const top = Math.max(0, Math.min(sel - MAX_VISIBLE + 1, items.length - MAX_VISIBLE))
  const visible = items.slice(top, top + MAX_VISIBLE)

  useInput((_ch, key) => {
    if (picked) {
      if (key.escape) { setPicked(null); setOpt(0); return }
      if (key.upArrow) return setOpt((i) => Math.max(0, i - 1))
      if (key.downArrow) return setOpt((i) => Math.min(modes.length - 1, i + 1))
      if (key.return) onApply(picked.id, modes[Math.min(opt, modes.length - 1)], true)
      return
    }
    if (key.escape) return onCancel()
    if (key.upArrow) return setSel((i) => Math.max(0, i - 1))
    if (key.downArrow) return setSel((i) => Math.min(items.length - 1, i + 1))
    if (key.return && items[sel]) setPicked(items[sel])
  })

  if (picked && files) {
    const o = Math.min(opt, modes.length - 1)
    const labelW = 16
    return (
      <Fieldset
        width={width}
        color={theme.borderSubtle}
        title={[{ text: 'rewind', color: theme.primary }]}
        right={[{ text: 'to before this message', color: theme.textFaint }]}
        footer={hints('rewind', 'back')}
      >
        <Text wrap="truncate-end">
          <Text color={theme.primary}>{ICON.you} </Text>
          <Text color={theme.text}>{truncEnd(oneLine(picked.text), width - 8)}</Text>
        </Text>
        <Text color={theme.thread}>{'─'.repeat(Math.max(0, width - 4))}</Text>
        {modes.map((m, i) => (
          <ListRow key={m} selected={i === o} onHover={() => setOpt(i)} onClick={() => onApply(picked.id, m, true)}>
            <Text color={i === o ? theme.textBright : theme.textMuted} bold={i === o}>{OPTIONS[m].label.padEnd(labelW)}</Text>
            <Text color={theme.textFaint}>{truncEnd(OPTIONS[m].hint, Math.max(0, width - labelW - 8))}</Text>
          </ListRow>
        ))}
        <Box marginTop={1} flexDirection="column">
          {!files.tracked ? (
            <Text color={theme.textDim}>No file checkpoints for this message, so only the chat can go back.</Text>
          ) : moving.length === 0 ? (
            <Text color={theme.textDim}>No files changed since this message.</Text>
          ) : (
            <>
              <Text color={theme.textDim} wrap="truncate-end">
                files  {truncEnd(moving.map((f) => `${f.action === 'remove' ? 'remove' : f.action === 'restore' ? 'restore' : 'cannot restore'} ${shown(f)}`).join(' · '), width - 11)}
              </Text>
              {changed.length > 0 && modes[o] !== 'chat' ? (
                <Text color={theme.warn} wrap="truncate-end">
                  {ICON.danger} {truncEnd(`You changed ${names(changed)} since LocalCode did. Going back loses those changes.`, width - 8)}
                </Text>
              ) : null}
              {files.incomplete ? <Text color={theme.textDim}>Some changes are too old to restore.</Text> : null}
            </>
          )}
        </Box>
      </Fieldset>
    )
  }

  return (
    <Fieldset
      width={width}
      color={theme.borderSubtle}
      title={[{ text: 'rewind', color: theme.primary }]}
      right={[{ text: 'your messages, newest first', color: theme.textFaint }]}
      footer={hints('choose', 'close')}
    >
      {items.length === 0 ? (
        <Text color={theme.textDim}>No messages of yours to go back to yet.</Text>
      ) : (
        visible.map((it, i) => {
          const isSel = top + i === sel
          const n = items.length - (top + i)
          return (
            <ListRow key={it.id} selected={isSel} onHover={() => setSel(top + i)} onClick={() => setPicked(it)}>
              <Text color={theme.textFaint}>{String(n).padStart(2, '0')}  </Text>
              <Text color={isSel ? theme.textBright : theme.textMuted} bold={isSel}>{truncEnd(oneLine(it.text), width - 12)}</Text>
            </ListRow>
          )
        })
      )}
      {items.length > MAX_VISIBLE && (
        <Text color={theme.textFaint}>
          {top + visible.length} of {items.length}
        </Text>
      )}
    </Fieldset>
  )
}
