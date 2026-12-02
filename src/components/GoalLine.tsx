import React from 'react'
import { Box, Text } from 'ink'
import { theme } from '../shared/theme'
import { mix, useColorTween, useProgress } from '../shared/anim'
import { budgetText, goalStateWord, type GoalView } from '../core/goal'

// The chat's goal (/goal), one row above the prompt:
//
//   ◆ goal   make all tests pass                 working · step 3 of 20 · 4m of 30m
//
// The knot sits on the thread like the steps do: blue while the goal works,
// brass when it waits for you (paused, or a permission), green once it is met,
// faint when its budget is used up.

/** Rows the line takes: one while there is a goal. */
export function goalRows(goal: GoalView | null): number {
  return goal ? 1 : 0
}

function knotColor(g: GoalView): string {
  if (g.status === 'met') return theme.success
  if (g.status === 'exhausted') return theme.textDim
  if (g.status === 'paused' || g.phase === 'waiting') return theme.warn
  return theme.primary
}

export const GoalLine: React.FC<{ goal: GoalView | null; width: number }> = ({ goal, width }) => {
  // Each change of state glows in briefly, then settles.
  const key = goal ? `${goal.status}:${goal.phase}` : ''
  const glow = 1 - useProgress(key, 500)
  const knot = useColorTween(goal ? knotColor(goal) : theme.textFaint, 450)
  if (!goal) return null
  const state = goalStateWord(goal)
  const right = `${state} · ${budgetText(goal)}`
  const stateColor = goal.status === 'met' ? theme.success : goal.status === 'paused' || goal.phase === 'waiting' ? theme.warn : theme.textMuted
  return (
    <Box width={width} flexShrink={0}>
      <Box flexShrink={0}>
        <Text color={mix(knot, theme.textBright, glow * 0.4)}>◆ </Text>
        <Text color={theme.textFaint}>goal   </Text>
      </Box>
      <Box flexGrow={1} minWidth={0}>
        <Text color={goal.status === 'exhausted' ? theme.textDim : theme.text} wrap="truncate-end">{goal.text}</Text>
      </Box>
      <Box flexShrink={0} marginLeft={2}>
        <Text wrap="truncate-end">
          <Text color={stateColor}>{state}</Text>
          <Text color={theme.textFaint}>{right.slice(state.length)}</Text>
        </Text>
      </Box>
    </Box>
  )
}
