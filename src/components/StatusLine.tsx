import React, { useEffect, useRef, useState } from 'react'
import { Box, Text } from 'ink'
import { theme } from '../shared/theme'
import {
  StatusInfo,
  StatusLineConfig,
  Segment,
  builtinStatus,
  statusPayload,
  runStatusCommand,
} from '../shared/statusLine'

interface Props {
  width: number
  config: StatusLineConfig
  info: StatusInfo
}

/** A change waits this long, so a burst of updates (streaming) runs the command once. */
const DEBOUNCE_MS = 300

// Getters: the theme can change while the app runs (/theme).
const TONE: Record<Segment['tone'], string> = {
  get value() { return theme.textMuted },
  get label() { return theme.textFaint },
  get warn() { return theme.warn },
  get error() { return theme.error },
}

/**
 * The row under the prompt's hints: the built-in line, or the first line your
 * statusLine command printed. The command runs again when what it is told
 * changes, never two at a time, and a slow one is stopped (shared/statusLine).
 */
export const StatusLine: React.FC<Props> = ({ width, config, info }) => {
  const line = useCommandLine(config, info)
  const builtin = !config.command
  return (
    <Box width={width} paddingX={1} flexShrink={0}>
      <Text wrap="truncate-end">
        {builtin ? (
          builtinStatus(info).map((s, i) => (
            <Text key={i} color={TONE[s.tone]}>{s.text}</Text>
          ))
        ) : line === undefined ? (
          <Text color={theme.textGhost}> </Text>
        ) : line === null ? (
          <Text color={theme.textFaint}>status line command printed nothing</Text>
        ) : (
          <Text color={theme.textMuted}>{line}</Text>
        )}
      </Text>
    </Box>
  )
}

/** The command's line: undefined until its first run is done, null when it showed nothing. */
function useCommandLine(config: StatusLineConfig, info: StatusInfo): string | null | undefined {
  const [line, setLine] = useState<string | null | undefined>(undefined)
  const payload = statusPayload(info)
  const key = config.command ? `${config.command}\n${config.timeoutMs}\n${JSON.stringify(payload)}` : ''
  const running = useRef(false)
  const want = useRef<{ key: string; command: string; payload: Record<string, unknown> } | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    if (!config.command) {
      setLine(undefined)
      return
    }
    want.current = { key, command: config.command, payload }
    const t = setTimeout(function run() {
      if (running.current || !want.current) return
      const job = want.current
      want.current = null
      running.current = true
      runStatusCommand(job.command, job.payload, { cwd: info.cwd, timeoutMs: config.timeoutMs })
        .then((out) => {
          if (alive.current) setLine(out)
        })
        .finally(() => {
          running.current = false
          // Something changed while it ran: once more, with the newest state.
          if (alive.current && want.current) run()
        })
    }, DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [key])

  return line
}
