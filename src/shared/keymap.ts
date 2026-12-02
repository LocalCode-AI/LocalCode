// Single source of truth for keyboard control.
//
// Two things live here:
//   1. resolveUiMode() — decides which *one* mode owns the keyboard right now.
//      Previously app.tsx inferred this from ad-hoc boolean combinations, which
//      let two handlers claim the same key (e.g. `esc` cleared the input before
//      the confirm dialog ever saw it). Modes are now exclusive and ordered.
//   2. HELP_GROUPS / footerHints() — what we tell the user they can press.
//      Footer labels stay terse so the hint row never wraps; `?` shows the full
//      list.

import { Mode } from './theme'

/** Exactly one of these owns the keyboard at any moment. */
export type UiMode =
  | 'popup'    // ConnectPopup / ModelPicker / FilePicker (they handle their own input)
  | 'help'     // ? overlay
  | 'info'     // /help, /doctor etc. output panel
  | 'confirm'  // tool-approval dialog
  | 'find'     // ctrl+f: the find bar in the prompt's place
  | 'picker'   // slash-command picker open
  | 'chat'     // normal editing

/** The flags app.tsx already tracks, in priority order of resolution. */
export interface UiModeFlags {
  popupOpen: boolean
  /** ctrl+f: finding text in the chat. */
  findOpen?: boolean
  helpOpen: boolean
  infoOpen: boolean
  confirmOpen: boolean
  pickerOpen: boolean
}

/**
 * Resolve which mode owns the keyboard. Order matters: the first match wins,
 * so every keypress lands in exactly one handler.
 */
export function resolveUiMode(f: UiModeFlags): UiMode {
  if (f.popupOpen) return 'popup'
  if (f.helpOpen) return 'help'
  if (f.infoOpen) return 'info'
  if (f.confirmOpen) return 'confirm'
  // A permission card that comes up while you search is answered first.
  if (f.findOpen) return 'find'
  if (f.pickerOpen) return 'picker'
  return 'chat'
}

/**
 * A permission card can open while you type (another agent's message started
 * the turn). For this long after it opens, keys still go to the prompt, so the
 * "t" in "the" never trusts a folder. LOCALCODE_CARD_GUARD_MS, read only when
 * set, lengthens it (the TUI tests, so a slow machine cannot outrun it).
 */
export const CARD_GUARD_MS = guardFromEnv(process.env.LOCALCODE_CARD_GUARD_MS) ?? 400

function guardFromEnv(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === '') return undefined
  const n = Number(v)
  // Only ever longer: a small value set by accident must not weaken the guard.
  return Number.isFinite(n) && n >= 400 ? n : undefined
}
/** The same key again this soon is the terminal repeating a held key, not a press. */
export const KEY_REPEAT_MS = 80

/** Whether `ch` at `now` is the terminal repeating the `last` key. */
export function keyRepeat(last: { ch: string; at: number }, ch: string, now: number): boolean {
  return ch !== '' && ch === last.ch && now - last.at < KEY_REPEAT_MS
}

/** What a key does on an open card: answer it, edit the prompt (the card just opened), or nothing (a held key). */
export function cardKey(now: number, openedAt: number, repeat: boolean): 'answer' | 'prompt' | 'ignore' {
  if (now - openedAt < CARD_GUARD_MS) return 'prompt'
  return repeat ? 'ignore' : 'answer'
}

export interface Hint {
  keys: string
  label: string
}

export interface HintGroup {
  title: string
  hints: Hint[]
}

/** The full reference, shown in the `?` overlay. */
export const HELP_GROUPS: HintGroup[] = [
  {
    title: 'Prompt',
    hints: [
      { keys: '↵', label: 'send message' },
      { keys: 'alt+↵ / ctrl+j', label: 'new line' },
      { keys: '↵ (working)', label: 'queue a message: it goes out when the turn ends' },
      { keys: 'tab (working)', label: 'steer: the agent gets the message before its next step' },
      { keys: '↑ (empty prompt)', label: 'take the last queued message back to edit or clear it' },
      { keys: '↵ (empty prompt)', label: 'send the messages a stop left waiting' },
      { keys: 'tab', label: 'accept completion, or cycle mode' },
      { keys: 'shift+tab', label: 'cycle mode backwards' },
      { keys: '↑ ↓', label: 'previous / next prompt from history' },
      { keys: 'esc', label: 'clear the input' },
      { keys: 'ctrl+k', label: 'clear the input' },
      { keys: 'ctrl+w / ctrl+u', label: 'delete word / to line start' },
      { keys: 'ctrl+r', label: 'search your earlier prompts (all chats)' },
      { keys: 'ctrl+t', label: 'thinking on, off or a level, for models that can think (/think)' },
      { keys: 'ctrl+v / alt+v', label: 'paste an image from the clipboard' },
      { keys: '/vim', label: 'vim keys: esc normal, i insert, h j k l w b e 0 $ x dd cw u' },
      { keys: '/theme', label: 'colours: dark, light, contrast or yours from ~/.localcode/themes' },
    ],
  },
  {
    title: 'Attach & commands',
    hints: [
      { keys: 'ctrl+p', label: 'palette: commands, models, sessions, files' },
      { keys: '/', label: 'open the slash-command picker' },
      { keys: '@', label: 'attach a file from the working directory' },
      { keys: 'tab', label: 'select the highlighted command' },
      { keys: 'esc', label: 'dismiss the picker' },
    ],
  },
  {
    title: 'Reading output',
    hints: [
      { keys: 'wheel', label: 'scroll the conversation' },
      { keys: 'PgUp / PgDn', label: 'scroll a page' },
      { keys: 'esc', label: 'back to the latest message' },
      { keys: 'drag', label: 'select text, copied when you let go' },
      { keys: 'click', label: 'open a step, copy an answer, edit a message' },
      { keys: 'ctrl+f / /find', label: 'find text in this chat: n N or ↑ ↓ jump, esc ends' },
      { keys: 'ctrl+o', label: 'show the full reasoning of the last answer' },
      { keys: 'ctrl+b', label: 'show the full tool output of the last task' },
    ],
  },
  {
    title: 'Approvals',
    hints: [
      { keys: 'y', label: 'allow this one action' },
      { keys: 't', label: 'trust this folder (remembered)' },
      { keys: 'a', label: 'always allow this command or tool (a rule)' },
      { keys: 'n / esc', label: 'deny' },
      { keys: '↑ ↓  space', label: 'a change in parts: move, take or leave one out' },
    ],
  },
  {
    title: 'Session',
    hints: [
      { keys: '?', label: 'toggle this help' },
      { keys: '/settings', label: 'all settings in one place' },
      { keys: '/copy', label: 'copy the last answer' },
      { keys: '/undo', label: 'revert the last file change (/undo all: the task)' },
      { keys: 'esc esc', label: 'go back to one of your messages (/rewind)' },
      { keys: 'ctrl+l', label: 'clear the screen and the transcript' },
      { keys: 'ctrl+c', label: 'abort the agent, or quit when idle' },
    ],
  },
]

export interface FooterContext {
  uiMode: UiMode
  agentMode: Mode
  isRunning: boolean
  /** An inline autocomplete suggestion is showing, so tab completes it. */
  hasSuggestion: boolean
  /** There is at least one tool result worth opening. */
  hasToolResults: boolean
  /** The last answers carry reasoning that ctrl+o can show. */
  hasReasoning?: boolean
  /** Share of the model's context window the conversation uses (0–1). */
  contextShare?: number
  /** Commands running in the background: the hint opens /jobs. */
  background?: number
  /** Your messages waiting for the turn to end, and whether a stop paused them. */
  queued?: number
  queuePaused?: boolean
  /** The find bar: typing the query, or jumping between hits. */
  findPhase?: 'typing' | 'browse'
}

const NEXT_MODE: Record<Mode, string> = {
  build: 'plan mode',
  plan: 'debug mode',
  debug: 'build mode',
}

/**
 * The short, context-specific hints for the bar under the input. Keep these
 * few and short — the full list lives in the `?` overlay.
 */
export function footerHints(ctx: FooterContext): Hint[] {
  switch (ctx.uiMode) {
    case 'popup':
      return [
        { keys: '↑↓', label: 'select' },
        { keys: 'enter', label: 'choose' },
        { keys: 'esc', label: 'close' },
      ]

    case 'help':
      return [{ keys: 'esc', label: 'close' }]

    case 'find':
      return ctx.findPhase === 'browse'
        ? [
            { keys: 'n', label: 'older' },
            { keys: 'N', label: 'newer' },
            { keys: '/', label: 'edit' },
            { keys: 'esc', label: 'close' },
          ]
        : [
            { keys: 'enter', label: 'done' },
            { keys: '↑↓', label: 'jump' },
            { keys: 'esc', label: 'close' },
          ]

    case 'info':
      return [
        { keys: '↑↓', label: 'scroll' },
        { keys: 'esc', label: 'close' },
      ]

    case 'confirm':
      // The choices are written into the approval frame itself.
      return [{ keys: 'ctrl+c', label: 'stop' }]

    case 'picker':
      return [
        { keys: 'enter', label: 'run' },
        { keys: 'tab', label: 'complete' },
        { keys: 'esc', label: 'close' },
      ]

    case 'chat':
    default: {
      // Something left running in the background is worth knowing, working or not.
      const bg: Hint[] = ctx.background ? [{ keys: '/jobs', label: `${ctx.background} in background` }] : []
      // Your messages wait: up takes the last one back. A paused queue says the rest itself, above the prompt.
      const waiting: Hint[] = ctx.queued && !ctx.queuePaused ? [{ keys: '↑', label: 'edit queued' }] : []
      if (ctx.isRunning) {
        return [
          { keys: 'ctrl+c', label: 'stop' },
          { keys: 'enter', label: 'queue' },
          { keys: 'tab', label: 'steer' },
          ...waiting,
          ...bg,
        ]
      }
      const hints: Hint[] = [...waiting, ...bg]
      // Close to the context limit, the way out comes first.
      if (ctx.contextShare !== undefined && ctx.contextShare >= 0.8) {
        hints.push({ keys: '/compact', label: `context ${Math.round(ctx.contextShare * 100)}% full` })
      }
      if (ctx.hasSuggestion) hints.push({ keys: 'tab', label: 'complete' })
      hints.push({ keys: '?', label: 'shortcuts' })
      hints.push({ keys: 'ctrl+p', label: 'palette' })
      if (ctx.hasReasoning) hints.push({ keys: 'ctrl+o', label: 'reasoning' })
      if (ctx.hasToolResults) hints.push({ keys: 'ctrl+b', label: 'tool output' })
      if (!ctx.hasSuggestion) hints.push({ keys: 'tab', label: NEXT_MODE[ctx.agentMode] })
      return hints
    }
  }
}
