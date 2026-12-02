import React from 'react'
import { Text } from 'ink'
import { Fieldset } from './Fieldset'
import { ListRow } from './ListRow'
import { theme } from '../shared/theme'

export interface PickerCommand {
  cmd: string
  description: string
}

/** Rows the list shows at most; a longer one (models, sessions) scrolls with the selection. */
export const PICKER_ROWS = 7

interface Props {
  commands: PickerCommand[]
  selectedIdx: number
  width: number
  /** The frame's title: "commands", or what the candidates are ("models", "themes"). */
  title?: string
  /** The mouse points at a command (its index in `commands`). */
  onHover?: (index: number) => void
  /** A command was clicked. */
  onPick?: (index: number) => void
}

/** The first row shown so the selection stays in view. */
export function pickerTop(count: number, selected: number, rows = PICKER_ROWS): number {
  if (count <= rows) return 0
  return Math.max(0, Math.min(count - rows, selected - rows + 1))
}

/**
 * The slash-command list. Two aligned columns — command, then what it does —
 * one row each; descriptions are cut, never wrapped.
 */
export const CommandPicker: React.FC<Props> = ({ commands, selectedIdx, width, title = 'commands', onHover, onPick }) => {
  const top = pickerTop(commands.length, selectedIdx)
  const shown = commands.slice(top, top + PICKER_ROWS)
  const cmdW = Math.max(...shown.map((c) => c.cmd.trimEnd().length)) + 3
  // A list that scrolls says where in it you are.
  const right = commands.length > PICKER_ROWS ? [{ text: `${Math.min(selectedIdx, commands.length - 1) + 1} of ${commands.length}`, color: theme.textFaint }] : []
  return (
    <Fieldset width={width} color={theme.borderSubtle} title={[{ text: title, color: theme.primary }]} right={right}>
      {shown.map((cmd, j) => {
        const i = top + j
        const sel = i === selectedIdx
        return (
          <ListRow key={cmd.cmd} selected={sel} onHover={() => onHover?.(i)} onClick={() => onPick?.(i)}>
            <Text color={sel ? theme.textBright : theme.textMuted} bold={sel}>
              {cmd.cmd.trimEnd().padEnd(cmdW)}
            </Text>
            <Text color={sel ? theme.textMuted : theme.textFaint}>{cmd.description}</Text>
          </ListRow>
        )
      })}
    </Fieldset>
  )
}
