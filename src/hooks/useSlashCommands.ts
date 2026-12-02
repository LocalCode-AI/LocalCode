import { useCallback, useEffect, useRef, useState, MutableRefObject } from 'react'
import { EventEmitter } from 'events'
import { AgentMessage, Attachment, ToolCall, ToolResult } from '../shared/types'
import { AgentRuntime, DiffPreview, PLAN_ALLOWED_TOOLS, type SubagentEvent } from '../agent/AgentRuntime'
import { ConfigManager } from '../config/ConfigManager'
import { runShell, runProgram } from '../agent/tools/shell'
import { checkpoints, displayPath } from '../agent/checkpoints'
import { fileHistory, type FileOutcome } from '../agent/fileHistory'
import { outcomeLines, relativeOutcomes, relativePlans, rewindSummary, type RewindMode } from '../core/rewind'
import type { RewindFiles, RewindItem } from '../components/RewindPicker'
import { describeTool } from '../shared/toolText'
import { LLMRouter, DEFAULT_URLS, providerLabel } from '../llm/LLMRouter'
import { apiKeyOf } from '../llm/providers/OpenAICompatibleProvider'
import type { LLMProvider } from '../shared/types'
import { lspCheck, skippedNote } from '../lsp/LspRunner'
import { LspManager } from '../lsp/LspManager'
import {
  installPlugin,
  removePlugin,
  listInstalledPlugins,
} from '../plugins/installer.js'
import { globalRegistry, globalCommandRegistry } from '../plugins/registry.js'
import { loadPlugins, reloadPlugin } from '../plugins/loader.js'
import { expandSkillCommand, reservedCommands, skillsCommand, untrustedSkillHint } from '../skills/skills'
import { commandsHelpLines, expandPromptCommand, untrustedCommandHint } from '../skills/customCommands'
import { contextLines, contextReport } from '../core/contextUsage'
import { collectUsage, parseUsageRange, usageLines } from '../core/usage'
import { COMPACT_SUMMARY_PROMPT, REVIEW_PROMPT, fromAgent } from '../shared/prompts'
import { INSTRUCTIONS_TEMPLATE, projectInstructionsPath, loadInstructions } from '../agent/projectInstructions'
import { TOOL_SCHEMAS } from '../agent/toolSchemas'
import { writeFileSync, existsSync } from 'fs'
import { join, basename } from 'path'
import { loadAttachment, listCwdFiles } from '../shared/attachments'
import { parseThinking, answerText, stripControl } from '../shared/utils'
import { IMPLEMENT_INTENT } from '../shared/intent'
import { Message } from '../shared/types'
import { getAppVersion } from '../shared/version'
import { installInfo, latestVersion, semverGt, updateSteps } from '../shared/updateChecker'
import { KNOWN_SERVERS, findServer, installServer, serverLabel, LSP_DIR } from '../lsp/installer'
import { titleFrom } from '../core/ChatSession'
import { upsertTodoList } from '../components/TodoList'
import { withSubStep } from '../components/Subagent'
import { newChatId } from '../core/chatStore'
import { Presence, type PresenceTarget } from '../hub/presence'
import type { PermissionAsk } from '../hub/types'
import { COMPACTED_NOTICE, compactionDue, conversationDigest, summarize, summaryMessage } from '../core/compact'
import { remember, rememberReply } from '../agent/remember'
import { GLOBAL_FILE_LABEL, globalNote, rememberGlobal, rememberGlobalReply } from '../agent/globalMemory'
import { searchCommand } from './searchCommand'
import { prefs } from '../shared/settings'
import { permissionsCommand } from '../security/permissionsCommand'
import { hooksReport } from '../hooks-runtime'
import { mcp, mcpCommand } from '../mcp/manager'
import { worktreeCommand } from './worktreeCommand'
import { diffCommand } from './diffCommand'
import { mcpAddCommand } from './mcpAddCommand'
import { jobsCommand } from './jobsCommand'
import { thinkCommand } from './thinkCommand'
import { terminalVoice } from './voiceCommand'
import { themeCommand } from '../shared/themes'
import { chatThinking, resolveThinking, type ThinkingSetting, type ThinkingSupport } from '../llm/thinking'
import { jobs } from '../agent/tools/background'
import { btwQuestion } from '../core/btw'
import { tuiForkCommand } from './forkCommand'
import { GoalRunner, type GoalView } from '../core/goal'
import { goalCommand, loadGoalFile, saveGoalFile } from './goalCommand'
import { boardLines, threadsCommand, tuiThreadHost } from './threadsCommand'
import { THREADS_FROM, threads as threadManager, type BoardView } from '../agent/threads'

/** The MCP tools offered in this folder. */
const mcpTools = (cwd: string) => mcp.tools(cwd).tools


interface ConfirmRequest {
  toolCall: ToolCall
  reason: string
  diffPreview?: DiffPreview
  dangerous?: boolean
  /** Only allow and deny: no "trust this folder". */
  once?: boolean
  /** An allow rule the card offers ("Always allow npm test"). */
  rule?: string
  /** A foreign agent's request: answered here, not by the running turn. */
  answer?: (allowed: boolean) => void
}

/** A foreign agent's permission request, waiting for the screen or on it. */
interface ForeignAsk { req: PermissionAsk; resolve: (allowed: boolean) => void }

/** A prompt another agent sent through the hub, waiting for or running its turn. */
interface Delivered {
  text: string
  from: string
  hops: number
  resolve: (answer: string) => void
  reject: (err: Error) => void
  settled: boolean
}

/** The agent turn running now; `delivered` when another agent's prompt started it. */
interface Turn {
  delivered: Delivered | null
  error: string
  /** Steer messages (tab while it runs) the model has not got yet, oldest first. */
  steers: string[]
}

/** What the prompt shows above itself: your queued messages, steers on their way, and whether a stop paused the queue. */
export interface TuiQueue { items: string[]; steers: string[]; paused: boolean }

/** A steer message in the transcript: yours, sent into a running turn (never one /rewind goes back to). */
export const STEER_MARK = '> [steer] '

/** A typed follow-up, or a delivered prompt; both wait for the running turn. */
export type QueuedTask = string | Delivered

interface SlashCommandsState {
  agentStatus: string
  isRunning: boolean
  /** A permission prompt is on screen. */
  confirmOpen: boolean
  attachments: Attachment[]
  mode: 'build' | 'plan' | 'debug'
  pickerIdx: number
  messages: AgentMessage[]
  convHistory: Message[]
  debugMode: boolean
  /** Tokens the last request used, and the model's context window (null: unknown). */
  contextTokens: number
  contextLimit: number | null
}

interface SlashCommandsOptions {
  cwd: string
  /** The agent works in another folder from now on (/worktree). */
  setCwd?: (cwd: string) => void
  exit: () => void
  addMsg: (msg: Omit<AgentMessage, 'id' | 'timestamp'>) => void
  showInfo: (title: string, lines: string[]) => void
  setInputValue: (v: string) => void
  setHistIndex: (n: number) => void
  setPickerIdx: (n: number) => void
  setAgentStatus: (s: 'idle' | 'running' | 'thinking' | 'error') => void
  setCurrentTokens: (s: string) => void
  setTokenCount: (n: number) => void
  setHistory: (h: string[]) => void
  setMessages: (msgs: AgentMessage[] | ((prev: AgentMessage[]) => AgentMessage[])) => void
  setConvHistory: (h: Message[] | ((prev: Message[]) => Message[])) => void
  setAttachments: (a: Attachment[] | ((prev: Attachment[]) => Attachment[])) => void
  setMode: (m: 'build' | 'plan' | 'debug') => void
  setConnectPopup: (b: boolean) => void
  setModelPicker: (b: boolean) => void
  setModelLoading: (b: boolean) => void
  setModelList: (l: string[]) => void
  setFilePicker: (b: boolean) => void
  setFileList: (l: string[]) => void
  setConfirm: (c: ConfirmRequest | null) => void
  setPluginCmds: (cmds: Array<{ cmd: string; description: string }>) => void
  setInfoScroll: (n: number) => void
  /** Context the last request used, in tokens. */
  setContextTokens: (n: number) => void
  /** Live output of the command or tool that is running right now. */
  setLiveOutput: (o: { title: string; text: string } | null) => void
  /** Open the settings panel (/settings, /config). */
  setSettingsOpen: (b: boolean) => void
  /** Open the keyboard shortcuts (/keys). */
  setHelpOpen: (b: boolean) => void
  /** Put text on the clipboard and say so; `what` names it ("the last answer"). */
  copyText: (text: string, what: string) => void
  /** Open the list of your messages to go back to (/rewind). */
  setRewindOpen?: (b: boolean) => void
  /** /btw: a side question in a card (src/hooks/useBtw.ts); reset when a new chat starts. */
  btw?: { ask(question: string): void; reset(): void }
  s: MutableRefObject<SlashCommandsState>
  agentRef: MutableRefObject<AgentRuntime | null>
  taskQueueRef: MutableRefObject<QueuedTask[]>
  crashCompactRef: MutableRefObject<boolean>
  tokenBufRef: MutableRefObject<string>
  tokenCntRef: MutableRefObject<number>
  tokenFlushRef: MutableRefObject<ReturnType<typeof setTimeout> | null>
  toolMsgsRef: MutableRefObject<Message[]>
  streamInThinkingRef: MutableRefObject<boolean>
  agentStartTimeRef: MutableRefObject<number>
  /** This chat's thinking setting (undefined: the default), and what the model takes (/think, ctrl+t). */
  thinking?: {
    get(): ThinkingSetting | undefined
    support(): ThinkingSupport | null
    set(v: ThinkingSetting | undefined): void
  }
}

/** Shell passthrough output kept in the transcript; the rest is summarised. */
const SHELL_OUTPUT_LINES = 200
/** After a turn the goal waits this long before its check, so the turn's answer has reached the conversation and a queued message of yours has started. */
const GOAL_SETTLE_MS = 150

export function useSlashCommands(opts: SlashCommandsOptions) {
  const {
    cwd, setCwd, exit, addMsg, showInfo,
    setInputValue, setHistIndex, setPickerIdx,
    setAgentStatus, setCurrentTokens, setTokenCount,
    setHistory, setMessages, setConvHistory, setAttachments,
    setMode, setConnectPopup, setModelPicker, setModelLoading,
    setModelList, setFilePicker, setFileList, setConfirm,
    setPluginCmds, setInfoScroll, setContextTokens, setLiveOutput,
    setSettingsOpen, setHelpOpen, copyText, setRewindOpen, btw: btwCtl,
    s, agentRef, taskQueueRef, crashCompactRef,
    tokenBufRef, tokenCntRef, tokenFlushRef, toolMsgsRef,
    streamInThinkingRef, agentStartTimeRef, thinking: thinkingCtl,
  } = opts

  const cm = ConfigManager.getInstance()
  /** Thinking is asked off for this chat's model, so no reply starts inside a thought. */
  const thinkingOff = () => resolveThinking(chatThinking(thinkingCtl?.get(), cm.get().llm.thinking), thinkingCtl?.support() ?? null) === 'off'

  // Live output arrives in many small chunks; repaint at most ~10× a second.
  const liveRef = useRef<{ title: string; text: string; timer: ReturnType<typeof setTimeout> | null }>({
    title: '',
    text: '',
    timer: null,
  })
  const pushLive = (title: string, chunk: string) => {
    const live = liveRef.current
    if (live.title !== title) live.text = ''
    live.title = title
    live.text = (live.text + chunk).slice(-20000)
    if (!live.timer) {
      live.timer = setTimeout(() => {
        live.timer = null
        setLiveOutput({ title: live.title, text: live.text })
      }, 100)
    }
  }
  const endLive = () => {
    const live = liveRef.current
    if (live.timer) clearTimeout(live.timer)
    live.timer = null
    live.text = ''
    live.title = ''
    setLiveOutput(null)
  }

  // ── The hub ───────────────────────────────────────────────────────────────
  // This session is one chat on the agent hub. A prompt another agent delivers
  // waits like a typed follow-up, shows as theirs, and its turn's answer goes back.
  const turnRef = useRef<Turn | null>(null)
  const permissionRef = useRef(false)
  const lastAnswerRef = useRef<string | null>(null)
  /** The chat's name on the hub: from the first prompt, the folder until then. */
  const titleRef = useRef('')
  // The folder as of now, for callbacks made once (the hub's view of this session).
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd
  // The runtime's owner id for this chat, so the agent tools know which chat calls them.
  // /new and /clear start a fresh chat, so a new id (agent_send approvals do not carry over).
  const chatIdRef = useRef(newChatId())
  const hubRef = useRef<{ events: EventEmitter; target: PresenceTarget } | null>(null)
  const runTaskRef = useRef<(input: string, skillCmd: ReturnType<typeof expandSkillCommand>, delivered?: Delivered) => Promise<void>>()
  // ── Rewind ────────────────────────────────────────────────────────────────
  // Where each of your messages began: the conversation the model had before it, and the file
  // turn it began at. Kept for this run of the app; a session loaded from disk rebuilds the
  // conversation and has no file checkpoints.
  const rewindMarks = useRef(new Map<string, { conv: Message[]; files: number | null }>())
  const rewindSeq = useRef(0)
  const emitState = () => { hubRef.current?.events.emit('state') }

  const settle = (d: Delivered, r: string | Error) => {
    if (d.settled) return
    d.settled = true
    if (typeof r === 'string') d.resolve(r)
    else d.reject(r)
  }

  const endTurn = (turn: Turn) => {
    if (turnRef.current !== turn) return
    turnRef.current = null
    permissionRef.current = false
    emitState()
  }

  // ── Queue and steer ───────────────────────────────────────────────────────
  // Enter while the agent works queues the message: it runs when the turn ends.
  // Tab sends it into the running turn instead (steer): the model gets it before
  // its next step. ctrl+c pauses what waits; enter on an empty prompt resumes it.
  const [queue, setQueue] = useState<TuiQueue>({ items: [], steers: [], paused: false })
  const pausedRef = useRef(false)
  const typedQueue = () => taskQueueRef.current.filter((x): x is string => typeof x === 'string')
  const syncQueue = () => {
    const items = typedQueue()
    if (!items.length) pausedRef.current = false
    setQueue({ items, steers: [...(turnRef.current?.steers ?? [])], paused: pausedRef.current })
  }

  /** Steers the model never got (the turn ended first) run next, in front of the queue. */
  const reclaimSteers = (turn: Turn) => {
    const late = turn.steers.splice(0)
    if (late.length) taskQueueRef.current.unshift(...late)
  }

  /** Sends `text` into the running turn. False when nothing runs (send it as a prompt then). */
  const steer = (raw: string): boolean => {
    const text = raw.trim()
    const turn = turnRef.current
    if (!text || !turn) return false
    turn.steers.push(text)
    // Before its runtime exists (files loading, compaction) runTask hands it over.
    agentRef.current?.inject(text)
    cm.addHistory(text)
    setHistory(cm.getHistory())
    syncQueue()
    return true
  }

  /** Starts the next waiting message: the first one, or while paused only another agent's. */
  const advanceQueue = () => {
    const q = taskQueueRef.current
    const i = pausedRef.current ? q.findIndex((x) => typeof x !== 'string') : q.length ? 0 : -1
    if (i < 0) return
    const [next] = q.splice(i, 1)
    syncQueue()
    setTimeout(() => (typeof next === 'string' ? handleSubmit(next) : startDelivered(next)), 50)
  }

  /** enter on an empty prompt: the paused queue runs again. False when it was not paused. */
  const resumeQueue = (): boolean => {
    if (!pausedRef.current || !typedQueue().length) return false
    pausedRef.current = false
    syncQueue()
    if (turnRef.current === null) advanceQueue()
    return true
  }

  /** up on an empty prompt (or a click): takes a queued message back to edit it, the last one by default. */
  const takeBackQueued = (index?: number): string | null => {
    const typed = typedQueue()
    const want = index ?? typed.length - 1
    const text = typed[want]
    if (text === undefined) return null
    const q = taskQueueRef.current
    let seen = -1
    q.splice(q.findIndex((x) => typeof x === 'string' && ++seen === want), 1)
    syncQueue()
    return text
  }

  /** Drops your queued messages; returns how many there were. */
  const clearQueued = (): number => {
    const n = typedQueue().length
    taskQueueRef.current = taskQueueRef.current.filter((x) => typeof x !== 'string')
    pausedRef.current = false
    syncQueue()
    return n
  }

  /** Takes the delivered prompts out of the queue; typed ones stay. */
  const dropDelivered = (): Delivered[] => {
    const q = taskQueueRef.current
    taskQueueRef.current = q.filter((x) => typeof x === 'string')
    return q.filter((x): x is Delivered => typeof x !== 'string')
  }

  const startDelivered = (d: Delivered) => {
    // Never a slash command: another agent only gets to prompt the model.
    runTaskRef.current!(d.text, expandPromptCommand(d.text, cwd, reservedCommands()), d).catch((err) => {
      settle(d, err instanceof Error ? err : new Error(String(err)))
      if (turnRef.current?.delivered === d) endTurn(turnRef.current)
    })
  }

  // ── The goal (/goal) ──────────────────────────────────────────────────────
  // One lasting aim for this chat (core/goal.ts): after each turn a short check
  // asks the model whether it is reached, and the next turn starts on its own
  // until it is, its budget is used up, or you step in (ctrl+c, /goal pause).
  // Saved next to the folder's automatic session save.
  const [goalView, setGoalView] = useState<GoalView | null>(null)
  const goalRef = useRef<GoalRunner | null>(null)
  if (!goalRef.current) {
    goalRef.current = new GoalRunner({
      busy: () => turnRef.current !== null || (!pausedRef.current && taskQueueRef.current.length > 0),
      waiting: () => permissionRef.current,
      history: () => s.current.convHistory,
      mode: () => s.current.mode,
      // The model gets the goal's prompt; the transcript shows the short line.
      start: (prompt, display) => { void runTaskRef.current?.(display, { skill: 'goal', content: prompt }) },
      changed: (v) => setGoalView(v),
      save: () => saveGoalFile(cm.autosaveName(cwdRef.current), goalRef.current?.stored ?? null),
    }, undefined, undefined, GOAL_SETTLE_MS)
  }
  const goal = goalRef.current
  useEffect(() => () => goalRef.current?.dispose(), [])

  // ── Threads (/threads) ───────────────────────────────────────────────────
  // This session may coordinate threads (agent/threads.ts): parallel chats on
  // branches of their own. They run in this process; their cards come up here.
  const [threadsView, setThreadsView] = useState<BoardView | null>(null)
  const planShown = useRef('')
  useEffect(() => {
    const host = tuiThreadHost({
      coordinator: () => chatIdRef.current,
      note: (text) => addMsg({ type: 'thinking', content: text }),
      changed: (view) => {
        setThreadsView(view)
        // A plan the model just proposed: shown once, with how to start it.
        const sig = view.plan ? JSON.stringify(view.plan) : ''
        if (sig && sig !== planShown.current) {
          addMsg({ type: 'command', commandTitle: 'threads', content: boardLines({ ...view, threads: [] }).map((l) => `  ${l}`).join('\n') })
        }
        planShown.current = sig
      },
      // Labelled as not yours: what the threads report may not lift an approval.
      summarize: (text) => { void hubRef.current?.target.deliver(text, THREADS_FROM, 0).catch(() => undefined) },
      ask: askForeign,
    })
    threadManager.attach(host)
    setThreadsView(threadManager.view(chatIdRef.current))
    return () => {
      threadManager.shutdown()
      host.dispose()
    }
  }, [])

  /** Saves the goal with the session (the automatic save of this folder). */
  const persistGoal = () => saveGoalFile(cm.autosaveName(cwdRef.current), goal.stored)

  /**
   * ctrl+c: the running turn is dropped, and so are other agents' waiting
   * prompts (they hear so). Your queued messages stay, paused, with steers the
   * model never got in front, until you resume them.
   */
  const cancelDelivered = () => {
    const turn = turnRef.current
    if (turn?.delivered) settle(turn.delivered, new Error('Cancelled.'))
    for (const d of dropDelivered()) settle(d, new Error('Cancelled.'))
    if (turn) {
      reclaimSteers(turn)
      endTurn(turn)
    }
    if (taskQueueRef.current.length) pausedRef.current = true
    syncQueue()
    // You stepped in: the goal waits for you.
    goal.stopped()
  }

  // ── Foreign agents' permission requests ──────────────────────────────────
  // An agent this chat started (agent_start) asks here, with or without a turn
  // running. Only one card fits the screen: the turn's own goes first, these wait.
  const asksRef = useRef<ForeignAsk[]>([])
  const shownAskRef = useRef<ForeignAsk | null>(null)

  const settleAsk = (a: ForeignAsk, allowed: boolean) => {
    if (shownAskRef.current === a) shownAskRef.current = null
    else asksRef.current = asksRef.current.filter((x) => x !== a)
    a.resolve(allowed)
  }

  const showAsk = () => {
    if (shownAskRef.current || s.current.confirmOpen) return
    const a = asksRef.current.shift()
    if (!a) return
    shownAskRef.current = a
    setConfirm({
      toolCall: { tool: 'agent_permission', arguments: { agent: a.req.agent, title: a.req.title } },
      reason: a.req.reason,
      once: true,
      answer: (allowed) => settleAsk(a, allowed),
    })
  }

  /** The turn needs the card: a foreign request on it waits for the next free moment. */
  const yieldAsk = () => {
    const a = shownAskRef.current
    if (!a) return
    shownAskRef.current = null
    asksRef.current.unshift(a)
  }

  const askForeign = (req: PermissionAsk) => new Promise<boolean>((resolve) => {
    if (req.signal?.aborted) return resolve(false)
    const a: ForeignAsk = { req, resolve }
    asksRef.current.push(a)
    req.signal?.addEventListener('abort', () => {
      const shown = shownAskRef.current === a
      settleAsk(a, false)
      if (shown) setConfirm(null)
    }, { once: true })
    showAsk()
  })

  if (!hubRef.current) {
    const events = new EventEmitter()
    const target: PresenceTarget = {
      get chatId() { return chatIdRef.current },
      name: () => titleRef.current || basename(cwd),
      cwd: () => cwdRef.current,
      running: () => turnRef.current !== null,
      waitingForPermission: () => permissionRef.current,
      hops: () => turnRef.current?.delivered?.hops ?? 0,
      lastAnswer: () => lastAnswerRef.current,
      on: (event, fn) => { events.on(event, fn) },
      deliver: (text, from, hops) => new Promise<string>((resolve, reject) => {
        // Printed as it came, an escape sequence in it would reach your terminal.
        const d: Delivered = { text: stripControl(text), from: stripControl(from), hops, resolve, reject, settled: false }
        if (turnRef.current) taskQueueRef.current.push(d)
        else startDelivered(d)
      }),
      ask: askForeign,
    }
    hubRef.current = { events, target }
  }

  useEffect(() => {
    const presence = Presence.get()
    const key = presence.add(hubRef.current!.target)
    return () => presence.remove(key)
  }, [])

  // The permission prompt was answered (or closed).
  const confirmOpen = s.current.confirmOpen
  useEffect(() => {
    if (!confirmOpen && permissionRef.current) {
      permissionRef.current = false
      emitState()
    }
    goalRef.current?.refresh()
    if (!confirmOpen) {
      // A foreign card closed without an answer (the turn ended, ctrl+c): it comes back.
      yieldAsk()
      showAsk()
    }
  }, [confirmOpen])

  // ── Automatic compaction ─────────────────────────────────────────────────
  // Before a turn, never in one: a conversation that filled most of the
  // context window is summarized first (the autoCompact setting).
  const compactRef = useRef<AbortController | null>(null)

  /** Summarizes the conversation for `turn` when it is due; the new history, or null when nothing changed. */
  const autoCompact = async (turn: Turn, mode: string): Promise<Message[] | null> => {
    const { convHistory, contextTokens, contextLimit } = s.current
    if (convHistory.length === 0 || !compactionDue(contextTokens, contextLimit, prefs(cm.get()).autoCompact)) return null
    const ctl = new AbortController()
    compactRef.current = ctl
    try {
      const summary = await summarize(conversationDigest(convHistory), LLMRouter.forMode(cm.get().llm, mode), ctl.signal)
      if (turnRef.current !== turn) return null
      // An empty summary would make the agent forget everything: keep the history.
      if (!summary) {
        addMsg({ type: 'thinking', content: 'Could not compact the conversation: the model returned no summary.' })
        return null
      }
      const next = [summaryMessage(summary)]
      setConvHistory(next)
      setContextTokens(0)
      addMsg({ type: 'thinking', content: COMPACTED_NOTICE })
      return next
    } catch (err) {
      if (turnRef.current !== turn || ctl.signal.aborted) return null
      // The prompt still runs, on the full conversation.
      addMsg({ type: 'thinking', content: `Could not compact the conversation: ${err instanceof Error ? err.message : String(err)}` })
      return null
    } finally {
      if (compactRef.current === ctl) compactRef.current = null
    }
  }

  /** ctrl+c while compacting: stop it, and the prompt it was for. Returns whether one was running. */
  const stopCompaction = (): boolean => {
    // The goal's check between turns stops too, and the goal waits for you.
    if (goal.view()?.phase === 'checking') {
      goal.stopped()
      return true
    }
    const ctl = compactRef.current
    if (!ctl) return false
    compactRef.current = null
    ctl.abort()
    cancelDelivered()
    return true
  }

  /** Runs one prompt as an agent turn: yours, or one another agent delivered. */
  const runTask = async (input: string, skillCmd: ReturnType<typeof expandSkillCommand>, delivered?: Delivered) => {
    const { attachments, mode } = s.current
    // Marked running at once: a delivery that comes while attachments load waits its turn.
    const turn: Turn = { delivered: delivered ?? null, error: '', steers: [] }
    turnRef.current = turn
    permissionRef.current = false
    goal.refresh()
    if (!titleRef.current) titleRef.current = titleFrom(input)
    emitState()

    const atPattern = /@([^\s]+)/g
    const pendingAtts: Promise<Attachment | null>[] = []
    let cleanInput = input
    let m
    // Another agent's @path stays text: it must not read your files without asking.
    while (!delivered && (m = atPattern.exec(input)) !== null) {
      pendingAtts.push(loadAttachment(m[1], cwd))
      cleanInput = cleanInput.replace(m[0], `[${m[1]}]`)
    }
    // The model gets the skill; the transcript keeps what was typed.
    const asked = skillCmd?.content ?? cleanInput
    // Another agent's words reach the model labelled as such, never as yours.
    const modelInput = delivered ? fromAgent(delivered.from, asked) : asked
    const resolved = await Promise.all(pendingAtts)
    const mentionAtts = resolved.filter(
      (a): a is Attachment => a !== null,
    )
    // Files you attached go with your next prompt, not with another agent's.
    const allAtts = delivered ? mentionAtts : [...attachments, ...mentionAtts]

    setAgentStatus('thinking')
    setCurrentTokens('')
    setTokenCount(0)
    // The whole task, from sending it to the answer.
    agentStartTimeRef.current = Date.now()

    const attLabel = allAtts.length
      ? `  [${allAtts.map((a) => a.name).join(', ')}]`
      : ''
    if (delivered) {
      addMsg({ type: 'text', content: `From ${delivered.from}: ${cleanInput}${attLabel}` })
    } else {
      const turnKey = `${chatIdRef.current}:${++rewindSeq.current}`
      rewindMarks.current.set(turnKey, { conv: s.current.convHistory, files: fileHistory.nextSeq(chatIdRef.current) })
      addMsg({ type: 'text', content: `> ${cleanInput}${attLabel}`, turn: turnKey })
      setAttachments([])
    }

    const compacted = await autoCompact(turn, mode)
    // ctrl+c while it was compacting: the prompt does not run.
    if (turnRef.current !== turn) return

    const agent = new AgentRuntime()
    agentRef.current = agent
    // Steers sent while the turn got ready.
    for (const text of turn.steers) agent.inject(text)

    tokenBufRef.current = ''
    tokenCntRef.current = 0
    toolMsgsRef.current = []
    streamInThinkingRef.current = false
    if (tokenFlushRef.current) {
      clearTimeout(tokenFlushRef.current)
      tokenFlushRef.current = null
    }

    const flushTokens = () => {
      tokenFlushRef.current = null
      setCurrentTokens(tokenBufRef.current)
      setTokenCount(tokenCntRef.current)
    }

    agent.on('thinking', () => {
      setAgentStatus('thinking')
      setCurrentTokens('')
    })
    agent.on('token', (token: string) => {
      if (s.current.agentStatus !== 'running') setAgentStatus('running')
      const wasEmpty = tokenBufRef.current === ''
      tokenBufRef.current += token
      tokenCntRef.current += token.length
      // A reply may start inside a thought whose <think> was in the prompt; not with thinking off.
      if (wasEmpty) {
        streamInThinkingRef.current = !thinkingOff()
      }
      if (
        streamInThinkingRef.current &&
        (tokenBufRef.current.includes('</think>') ||
          tokenBufRef.current.includes('</thinking>'))
      ) {
        streamInThinkingRef.current = false
      }
      if (wasEmpty) {
        flushTokens()
      } else if (!tokenFlushRef.current) {
        tokenFlushRef.current = setTimeout(flushTokens, 150)
      }
    })
    agent.on('tool_call', ({ toolCall }: { toolCall: ToolCall }) => {
      const buf = tokenBufRef.current
      if (buf) {
        const { thinking } = parseThinking(buf)
        if (thinking.trim()) {
          addMsg({ type: 'thinking', content: thinking })
        }
      }
      if (tokenFlushRef.current) {
        clearTimeout(tokenFlushRef.current)
        tokenFlushRef.current = null
      }
      tokenBufRef.current = ''
      tokenCntRef.current = 0
      setCurrentTokens('')
      // The to-do list is drawn from its result, as the list itself.
      if (toolCall.tool !== 'todo_write') addMsg({ type: 'tool_call', content: toolCall.tool, toolCall })
    })
    agent.on(
      'tool_result',
      ({
        toolCall,
        result,
      }: {
        toolCall: ToolCall
        result: ToolResult
      }) => {
        endLive()
        const toolCallJson = JSON.stringify({
          tool: toolCall.tool,
          arguments: toolCall.arguments,
        })
        const toolOut = result.success
          ? (result.output || '').slice(0, 3000)
          : `error: ${result.error || 'unknown'}`
        toolMsgsRef.current.push(
          { role: 'assistant', content: toolCallJson },
          {
            role: 'user',
            content: `Tool "${toolCall.tool}" result:\n${toolOut}`,
          },
        )
        // A new version of the to-do list ticks off the turn's list in place.
        if (toolCall.tool === 'todo_write' && result.success) {
          setMessages((prev) => upsertTodoList(prev, toolCall, result))
          return
        }
        addMsg({
          type: 'tool_result',
          content: '',
          toolCall,
          toolResult: result,
        })
      },
    )
    agent.on(
      'confirm_required',
      ({
        toolCall,
        reason,
        diffPreview,
        dangerous,
        once,
        rule,
        subagent,
      }: {
        toolCall: ToolCall
        reason: string
        diffPreview?: DiffPreview
        dangerous?: boolean
        once?: boolean
        rule?: string
        /** A subagent's step asks: its name, shown on the card. */
        subagent?: string
      }) => {
        permissionRef.current = true
        goal.refresh()
        yieldAsk()
        setConfirm({ toolCall, reason, diffPreview, dangerous, once, rule, ...(subagent ? { subagent } : {}) })
        emitState()
      },
    )
    agent.on(
      'debug_info',
      ({
        iteration,
        tokens,
        elapsed,
        tool,
        success,
      }: {
        iteration?: number
        tokens?: number
        elapsed?: number
        tool?: string
        success?: boolean
      }) => {
        const content = tool
          ? `tool:${tool}  ${elapsed}ms  ${success ? '✓' : '✗'}`
          : `iter:${iteration}  ${tokens != null ? tokens + ' tok' : '?tok'}  ${elapsed}ms`
        addMsg({ type: 'debug', content })
      },
    )
    agent.on('notice', (text: string) => {
      addMsg({ type: 'thinking', content: text })
    })
    // A subagent's steps hang off its task step, as a branch of their own (HistoryItem).
    agent.on('subagent', (e: SubagentEvent) => {
      if (e.kind === 'tool_call' || e.kind === 'tool_result') setMessages((prev) => withSubStep(prev, e))
    })
    agent.on('usage', ({ contextTokens }: { contextTokens: number }) => {
      setContextTokens(contextTokens)
    })
    agent.on('tool_output', ({ toolCall, chunk }: { toolCall: ToolCall; chunk: string }) => {
      const [verb, target] = describeTool(toolCall.tool, toolCall.arguments)
      pushLive(`${verb} ${target}`.trim(), chunk)
    })
    agent.on('injection', ({ message }: { message: string }) => {
      // The model has it now: it shows in the transcript, and the history keeps it among the steps.
      const i = turn.steers.indexOf(message)
      if (i >= 0) turn.steers.splice(i, 1)
      toolMsgsRef.current.push({ role: 'user', content: `[User message during task]: ${message}` })
      addMsg({ type: 'text', content: STEER_MARK + message })
      syncQueue()
    })
    agent.on('error', (msg: string) => {
      if (tokenFlushRef.current) {
        clearTimeout(tokenFlushRef.current)
        tokenFlushRef.current = null
      }
      tokenBufRef.current = ''
      tokenCntRef.current = 0
      setAgentStatus('error')
      addMsg({ type: 'error', content: msg })
      turn.error = msg
    })
    agent.on(
      'done',
      ({
        response,
        aborted,
        tokenCount: actualTokenCount,
        tokensPerSec,
        inputTokens,
        model,
      }: {
        response: string
        aborted?: boolean
        tokenCount?: number
        tokensPerSec?: number
        inputTokens?: number
        model?: string
      }) => {
        endLive()
        if (tokenFlushRef.current) {
          clearTimeout(tokenFlushRef.current)
          tokenFlushRef.current = null
        }
        const charCount = tokenCntRef.current
        tokenBufRef.current = ''
        tokenCntRef.current = 0
        setCurrentTokens('')
        setTokenCount(0)
        setAgentStatus('idle')
        setConfirm(null)
        agentRef.current = null
        if (!aborted && response) {
          addMsg({
            type: 'done',
            content: response,
            tokenCount: actualTokenCount || charCount || undefined,
            tokensPerSec,
            ...(inputTokens ? { inputTokens } : {}),
            ...(model ? { model } : {}),
            durationMs: agentStartTimeRef.current
              ? Date.now() - agentStartTimeRef.current
              : undefined,
          })
          setConvHistory((prev) =>
            [
              ...prev,
              { role: 'user' as const, content: modelInput },
              ...toolMsgsRef.current,
              { role: 'assistant' as const, content: response },
            ].slice(-60),
          )
        }
        const failed = !response && !!turn.error
        const answer = aborted || failed ? null : answerText(response)
        // Only a turn that ended normally has an answer; after any other there is none to read.
        lastAnswerRef.current = answer
        if (turn.delivered) {
          if (aborted) settle(turn.delivered, new Error('Cancelled.'))
          else if (failed) settle(turn.delivered, new Error(turn.error))
          else settle(turn.delivered, answer ?? '')
        }
        // A run ctrl+c stopped already ended its turn (and paused the goal).
        const current = turnRef.current === turn
        endTurn(turn)
        reclaimSteers(turn)
        // Also after a denied or timed-out permission (aborted). After ctrl+c your messages wait, paused;
        // and a stopped run that ends late never starts anything while a newer turn runs.
        if (turnRef.current === null) advanceQueue()
        syncQueue()
        if (current) goal.turnEnded({ stopReason: failed ? 'error' : 'end_turn', tokens: actualTokenCount })
      },
    )
    // The state update of a compaction may not have reached s yet.
    const convHistory = compacted ?? s.current.convHistory
    // Plan mode can only read. Asked to carry out the plan, switch to build
    // mode instead of letting the agent go round in circles.
    let runMode = mode
    const isQuestion = /\?\s*$/.test(cleanInput)
    // Only you lift plan mode; another agent's "go ahead" does not.
    if (!delivered && mode === 'plan' && convHistory.length > 0 && !isQuestion && IMPLEMENT_INTENT.test(cleanInput)) {
      runMode = 'build'
      setMode('build')
      cm.set({ debugMode: false })
      addMsg({ type: 'done', content: 'Switched to build mode to carry out the plan. File changes still ask for your permission.' })
    }
    agent
      .run(modelInput, cwd, allAtts, runMode, convHistory, chatIdRef.current, { delivered: !!delivered, ...(thinkingCtl?.get() ? { thinking: thinkingCtl.get() } : {}) })
      .catch((err: Error) => {
        setAgentStatus('error')
        addMsg({ type: 'error', content: String(err) })
        agentRef.current = null
        lastAnswerRef.current = null
        if (turn.delivered) settle(turn.delivered, new Error(String(err)))
        endTurn(turn)
        // Nothing runs the queue after a crash: the agents waiting get their answer now,
        // and your messages wait, paused, until you resume them.
        for (const d of dropDelivered()) settle(d, new Error(String(err)))
        goal.turnEnded({ stopReason: 'error' })
        reclaimSteers(turn)
        if (taskQueueRef.current.length) pausedRef.current = true
        syncQueue()
        if (s.current.messages.length > 3 && !crashCompactRef.current) {
          crashCompactRef.current = true
          addMsg({ type: 'text', content: '> [auto-compact after crash]' })
          setTimeout(() => {
            crashCompactRef.current = false
            handleSubmit('/compact')
          }, 400)
        }
      })
  }
  runTaskRef.current = runTask

  const handleSubmit = useCallback(
    async (rawInput: string) => {
      const { agentStatus, isRunning, mode, messages } = s.current

      const input = rawInput.trim()
      if (!input) return
      setInputValue('')
      setHistIndex(-1)
      setPickerIdx(0)

      // ── /debug toggle ─────────────────────────────────────────────────────────
      if (input === '/debug') {
        const newMode = s.current.mode === 'debug' ? 'build' : 'debug'
        setMode(newMode)
        cm.set({ debugMode: newMode === 'debug' })
        addMsg({
          type: 'done',
          content: newMode === 'debug'
            ? 'Debug mode ON: full tool args, trust decisions, and raw errors are shown.'
            : 'Debug mode OFF',
        })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /settings ─────────────────────────────────────────────────────────────
      if (input === '/settings' || input === '/config') {
        setSettingsOpen(true)
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /keys ─────────────────────────────────────────────────────────────────
      if (input === '/keys') {
        setHelpOpen(true)
        return
      }

      // ── /vim ──────────────────────────────────────────────────────────────────
      if (input === '/vim') {
        const on = !prefs(cm.get()).vimMode
        cm.set({ ui: { ...cm.get().ui, vimMode: on } })
        addMsg({
          type: 'done',
          content: on ? 'Vim mode on: esc for normal mode, i to type again. /vim turns it off.' : 'Vim mode off.',
        })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /theme: the terminal's colours ────────────────────────────────────────
      if (input === '/theme' || input.startsWith('/theme ')) {
        const reply = themeCommand(input.slice('/theme'.length), (name) => cm.set({ theme: name }))
        if (reply.kind === 'info') showInfo(reply.title, reply.lines)
        else addMsg({ type: reply.kind, content: reply.text })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /new ──────────────────────────────────────────────────────────────────
      if (input === '/new') {
        if (isRunning) {
          addMsg({ type: 'error', content: 'The agent is still working. Stop it with ctrl+c first.' })
          return
        }
        setMessages([])
        setConvHistory([])
        setAttachments([])
        setInfoScroll(0)
        setContextTokens(0)
        // The old chat's background commands end with it, and so do your messages waiting in it.
        jobs.stopOwner(chatIdRef.current)
        clearQueued()
        // The goal belongs to the chat that ends here.
        goal.clear()
        chatIdRef.current = newChatId()
        thinkingCtl?.set(undefined)
        btwCtl?.reset()
        titleRef.current = ''
        emitState()
        return
      }

      // ── /mode ─────────────────────────────────────────────────────────────────
      if (input === '/mode' || input.startsWith('/mode ')) {
        const want = input.slice(5).trim().toLowerCase()
        if (want !== 'build' && want !== 'plan' && want !== 'debug') {
          addMsg({ type: 'error', content: 'Usage: /mode build  |  /mode plan  |  /mode debug   (tab cycles them too)' })
          return
        }
        setMode(want)
        cm.set({ debugMode: want === 'debug' })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /copy ─────────────────────────────────────────────────────────────────
      if (input === '/copy') {
        const last = [...messages].reverse().find((m) => m.type === 'done' && answerText(m.content))
        if (!last) addMsg({ type: 'error', content: 'There is no answer to copy yet.' })
        else copyText(answerText(last.content), 'the last answer')
        return
      }

      // ── /retry ────────────────────────────────────────────────────────────────
      if (input === '/retry') {
        if (isRunning) {
          addMsg({ type: 'error', content: 'The agent is still working. Stop it with ctrl+c first.' })
          return
        }
        const last = [...messages].reverse().find((m) => m.type === 'text' && m.content.startsWith('> ') && !m.content.startsWith('> ['))
        if (!last) {
          addMsg({ type: 'error', content: 'There is no message to send again yet.' })
          return
        }
        const prompt = last.content.slice(2).replace(/\s+\[[^\]]*\]$/, '')
        // The answer being retried should not be part of what the agent remembers.
        const hist = s.current.convHistory
        let cut = hist.length
        for (let i = hist.length - 1; i >= 0; i--) {
          if (hist[i].role === 'user') {
            cut = i
            break
          }
        }
        const trimmed = hist.slice(0, cut)
        setConvHistory(trimmed)
        s.current = { ...s.current, convHistory: trimmed }
        setTimeout(() => handleSubmit(prompt), 30)
        return
      }

      // ── /review ───────────────────────────────────────────────────────────────
      if (input === '/review') {
        setTimeout(() => handleSubmit(REVIEW_PROMPT), 10)
        return
      }

      // ── /worktree ─────────────────────────────────────────────────────────────
      if (input === '/worktree' || input.startsWith('/worktree ')) {
        await worktreeCommand(input.slice('/worktree'.length), {
          cwd,
          title: titleRef.current,
          running: s.current.isRunning,
          say: (title, lines) => addMsg({ type: 'command', commandTitle: title, content: lines.join('\n') }),
          error: (text) => addMsg({ type: 'error', content: text }),
          info: (title, lines) => showInfo(title, lines),
          moveTo: (dir) => {
            cwdRef.current = dir
            setCwd?.(dir)
            // One session per TUI process: paths shown relative follow it.
            try { process.chdir(dir) } catch { /* the shown paths stay absolute */ }
          },
          ask: (question) => new Promise<boolean>((resolve) => setConfirm({
            toolCall: { tool: 'worktree', arguments: {} }, reason: question, once: true, answer: resolve,
          })),
        })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /diff: what the agent changed in this chat, comments, revert (diffCommand.ts) ──
      if (input === '/diff' || input.startsWith('/diff ')) {
        await diffCommand(input.slice('/diff'.length), {
          owner: chatIdRef.current,
          cwd,
          running: s.current.isRunning,
          say: (title, lines) => addMsg({ type: 'command', commandTitle: title, content: lines.join('\n') }),
          error: (text) => addMsg({ type: 'error', content: text }),
          info: (title, lines) => showInfo(title, lines),
          ask: (question) => new Promise<boolean>((resolve) => setConfirm({
            toolCall: { tool: 'diff', arguments: {} }, reason: question, once: true, answer: resolve,
          })),
          // As if typed: it waits for the turn to end when one runs.
          send: (text) => { setTimeout(() => handleSubmit(text), 10) },
        })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /export ───────────────────────────────────────────────────────────────
      if (input === '/export' || input.startsWith('/export ')) {
        if (messages.length === 0) {
          addMsg({ type: 'error', content: 'Nothing to export yet.' })
          return
        }
        const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')
        let name = input.slice(7).trim() || `localcode-${stamp}.md`
        if (!/\.md$/i.test(name)) name += '.md'
        const file = join(cwd, name)
        try {
          writeFileSync(file, transcriptMarkdown(messages), 'utf8')
          addMsg({ type: 'command', commandTitle: `exported ${name}`, content: `  ${file}` })
        } catch (err) {
          addMsg({ type: 'error', content: `Could not write ${name}: ${(err as Error).message}` })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /context ──────────────────────────────────────────────────────────────
      if (input === '/context') {
        const { convHistory, attachments, contextTokens, contextLimit } = s.current
        const report = contextReport({ cwd, mode, history: convHistory, pending: attachments, limit: contextLimit, lastRequest: contextTokens })
        showInfo('context', contextLines(report, (process.stdout.columns || 80) - 8))
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /usage [today|7d|30d] ─────────────────────────────────────────────────
      if (input === '/usage' || input.startsWith('/usage ')) {
        const range = parseUsageRange(input.slice('/usage'.length))
        if (!range) addMsg({ type: 'error', content: 'Usage: /usage today, /usage 7d or /usage 30d.' })
        else showInfo('usage', usageLines(collectUsage(range), (process.stdout.columns || 80) - 8))
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /search <words> ───────────────────────────────────────────────────────
      // Every chat on this computer: titles, your messages and the answers.
      if (input === '/search' || input.startsWith('/search ')) {
        const r = await searchCommand(input.slice('/search'.length), process.stdout.columns || 80)
        if (r.ok) showInfo('search', r.lines)
        else addMsg({ type: 'error', content: r.error })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /rules ────────────────────────────────────────────────────────────────
      if (input === '/rules') {
        const { text, sources, skipped = [] } = loadInstructions(cwd)
        showInfo(
          'rules',
          sources.length
            ? [
                `**Sent with every task: ${sources.join(', ')}**`,
                ...skipped.map((k) => `  Not sent again: ${k.file}, ${k.reason}`),
                '',
                ...text.split('\n'),
              ]
            : [
                '  No project instructions yet.',
                '',
                '  /init                    Create LOCALCODE.md in this folder (AGENTS.md and CLAUDE.md are read too)',
                '  ~/.localcode/LOCALCODE.md  Instructions for every project',
                '  /remember --global <note>  Add a note there (or start the prompt with # !)',
              ],
        )
        return
      }

      // ── /skills ───────────────────────────────────────────────────────────────
      if (input === '/skills' || input.startsWith('/skills ')) {
        const r = skillsCommand(input.slice(7), cwd)
        if (r.ok) showInfo('skills', r.lines)
        else addMsg({ type: 'error', content: r.lines.join('\n') })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /tools ────────────────────────────────────────────────────────────────
      if (input === '/tools') {
        const plugins = globalRegistry.listTools().filter((t) => t.pluginName !== undefined)
        showInfo('tools', [
          `**What the agent can use${mode === 'plan' ? ' (plan mode: reading only)' : ''}**`,
          '',
          ...TOOL_SCHEMAS.map((t) => {
            const off = mode === 'plan' && !PLAN_ALLOWED_TOOLS.has(t.name)
            return `  ${t.name.padEnd(18)} : ${off ? '(not in plan mode) ' : ''}${t.description.split('. ')[0].replace(/\.$/, '')}`
          }),
          ...(plugins.length
            ? ['', '**From plugins**', '', ...plugins.map((t) => `  ${t.name.padEnd(18)} : ${t.description}`)]
            : []),
          ...(mcpTools(cwd).length
            ? ['', `**From MCP servers${mode === 'plan' ? ' (not in plan mode)' : ''}**`, '', ...mcpTools(cwd).map((t) => `  ${t.name} : ${t.description}`), '', '  /mcp lists the servers']
            : []),
        ])
        return
      }

      // ── /version ──────────────────────────────────────────────────────────────
      if (input === '/version') {
        const current = getAppVersion()
        const info = installInfo()
        showInfo('version', [`  version     : ${current}`, `  installed   : ${info.method === 'git' ? `from source (${info.dir})` : 'with npm'}`, '  newest      : checking…'])
        const latest = await latestVersion()
        showInfo('version', [
          `  version     : ${current}`,
          `  installed   : ${info.method === 'git' ? `from source (${info.dir})` : 'with npm'}`,
          `  newest      : ${latest ?? 'GitHub could not be reached'}`,
          '',
          latest && semverGt(latest, current)
            ? '  /update                  Install it'
            : '  You have the newest version.',
        ])
        return
      }

      // ── /update ───────────────────────────────────────────────────────────────
      if (input === '/update') {
        if (isRunning) {
          addMsg({ type: 'error', content: 'The agent is still working. Stop it with ctrl+c first.' })
          return
        }
        const current = getAppVersion()
        setAgentStatus('running')
        pushLive('update', 'Looking for the newest release…\n')
        const latest = await latestVersion()
        if (!latest) {
          endLive()
          setAgentStatus('idle')
          addMsg({ type: 'error', content: 'GitHub could not be reached, so LocalCode cannot look for a new version right now.' })
          return
        }
        if (!semverGt(latest, current)) {
          endLive()
          setAgentStatus('idle')
          addMsg({ type: 'command', commandTitle: 'update', content: `  You have the newest version (${current}).` })
          return
        }
        let failed = ''
        for (const step of updateSteps()) {
          pushLive(`update to ${latest}`, `\n$ ${step.cmd} ${step.args.join(' ')}\n`)
          const r = await runProgram(step.cmd, step.args, step.cwd ?? cwd, (chunk) => pushLive(`update to ${latest}`, chunk))
          if (!r.ok) {
            failed = `${step.cmd} ${step.args.join(' ')}\n${r.output.trim().split('\n').slice(-8).join('\n')}`
            break
          }
        }
        endLive()
        setAgentStatus('idle')
        if (failed) {
          addMsg({ type: 'error', content: `The update to ${latest} failed:\n${failed}` })
        } else {
          addMsg({
            type: 'command',
            commandTitle: `update ${current} → ${latest}`,
            content: `  Installed ${latest}. Restart LocalCode to use it: /exit, then localcode`,
          })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /lsp servers, /lsp install ────────────────────────────────────────────
      if (input === '/lsp servers') {
        const rows = await Promise.all(
          KNOWN_SERVERS.map(async (name) => {
            const found = await findServer(name)
            return `  ${serverLabel(name).padEnd(28)} : ${found ? `installed  ${found.command}` : `missing, /lsp install ${name}`}`
          }),
        )
        showInfo('language servers', [
          '**Language servers for hover and go-to-definition**',
          '',
          ...rows,
          '',
          `  Installed by LocalCode into ${LSP_DIR} (npm) or with pip, go, rustup.`,
          `  Missing ones are installed on first use: ${cm.get().lsp?.autoInstall === false ? 'off' : 'on'} (/settings).`,
        ])
        return
      }
      if (input === '/lsp install' || input.startsWith('/lsp install ')) {
        const name = input.slice(12).trim()
        if (!KNOWN_SERVERS.includes(name)) {
          addMsg({ type: 'error', content: `Usage: /lsp install <${KNOWN_SERVERS.join(' | ')}>` })
          return
        }
        setAgentStatus('running')
        const found = await installServer(name)
        setAgentStatus('idle')
        if (found) addMsg({ type: 'command', commandTitle: `installed ${serverLabel(name)}`, content: `  ${found.command}` })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /config with arguments ────────────────────────────────────────────────
      if (input.startsWith('/config ')) {
        const rest = input.slice(7).trim()
        const [sub, ...rest2] = rest.split(/\s+/)
        const val = rest2.join(' ').trim()

        {
          switch (sub.toLowerCase()) {
            case 'model':
              if (!val) {
                addMsg({
                  type: 'error',
                  content: 'Usage: /config model <model-name>',
                })
                break
              }
              cm.setLLM({ model: val })
              addMsg({ type: 'done', content: `Model → ${val}` })
              break
            case 'provider': {
              if (!val || !Object.keys(DEFAULT_URLS).includes(val.toLowerCase())) {
                addMsg({
                  type: 'error',
                  content:
                    'Available providers: ollama  lmstudio  openai-compatible\n  /config provider ollama\n  /config provider lmstudio\n  /config provider openai-compatible',
                })
                break
              }
              const chosen = val.toLowerCase() as LLMProvider
              const defaults = { provider: chosen, baseURL: DEFAULT_URLS[chosen], model: cm.get().llm.model }
              cm.setLLM(defaults)
              addMsg({
                type: 'done',
                content: `Provider → ${val}\nURL → ${defaults.baseURL}`,
              })
              break
            }
            case 'url':
            case 'baseurl':
            case 'base-url':
              if (!val) {
                addMsg({ type: 'error', content: 'Usage: /config url <url>' })
                break
              }
              cm.setLLM({ baseURL: val })
              addMsg({ type: 'done', content: `Base URL → ${val}` })
              break
            case 'temperature':
            case 'temp':
              if (!val) {
                addMsg({
                  type: 'error',
                  content: 'Usage: /config temperature <0.0 to 1.0>',
                })
                break
              }
              cm.setLLM({ temperature: parseFloat(val) })
              addMsg({ type: 'done', content: `Temperature → ${val}` })
              break
            default:
              addMsg({
                type: 'error',
                content: `Unknown subcommand. Type /config for an overview.`,
              })
          }
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── exit / clear (also without slash) ────────────────────────────────────
      if (input === '/exit' || input === 'exit' || input === 'quit') {
        exit()
        return
      }
      if (input === '/clear' || input === 'clear') {
        setMessages([])
        setConvHistory([])
        setInfoScroll(0)
        jobs.stopOwner(chatIdRef.current)
        clearQueued()
        // The goal belongs to the chat that ends here.
        goal.clear()
        chatIdRef.current = newChatId()
        thinkingCtl?.set(undefined)
        btwCtl?.reset()
        return
      }

      // ── /hooks ────────────────────────────────────────────────────────────────
      if (input === '/hooks') {
        const userFile = cm.getConfigPath().replace(/^.*[\\/](\.localcode[\\/])/, '~/$1').replace(/\\/g, '/')
        showInfo('hooks', hooksReport(cwd, userFile))
        return
      }

      // ── /mcp ──────────────────────────────────────────────────────────────────
      if (input === '/mcp' || input.startsWith('/mcp ')) {
        // /mcp add <template> and /mcp remove <name>: shown first, asked on the card, then written.
        const handled = await mcpAddCommand(input.slice(4), {
          cwd,
          say: (title, lines) => addMsg({ type: 'command', commandTitle: title, content: lines.join('\n') }),
          error: (text) => addMsg({ type: 'error', content: text }),
          ask: (question) => new Promise<boolean>((resolve) => setConfirm({
            toolCall: { tool: 'mcp_add', arguments: {} }, reason: question, once: true, answer: resolve,
          })),
        })
        if (handled) {
          cm.addHistory(input)
          setHistory(cm.getHistory())
          return
        }
        const r = mcpCommand(input.slice(4), cwd)
        if (r.ok) showInfo('mcp', r.lines)
        else addMsg({ type: 'error', content: r.lines.join(' ') })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /goal: a goal the agent works toward over many turns ──────────────────
      if (input === '/goal' || input.startsWith('/goal ')) {
        const reply = goalCommand(input.slice('/goal'.length), goal)
        addMsg({ type: reply.kind, content: reply.text })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        if (reply.kind === 'done') reply.then?.()
        return
      }

      // ── /voice: dictation into the prompt through your Whisper server ─────────
      if (input === '/voice' || input.startsWith('/voice ')) {
        cm.addHistory(input)
        setHistory(cm.getHistory())
        terminalVoice().command(input.slice('/voice'.length), (kind, text) => addMsg({ type: kind, content: text }))
        return
      }

      // ── /think: thinking on, off or a level for this chat ────────────────────
      if (input === '/think' || input.startsWith('/think ')) {
        const reply = thinkCommand(input.slice('/think'.length), chatThinking(thinkingCtl?.get(), cm.get().llm.thinking), thinkingCtl?.support() ?? null)
        if (reply.kind === 'done' && reply.set) thinkingCtl?.set(reply.set)
        addMsg({ type: reply.kind, content: reply.text })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /threads: parallel threads this session coordinates ──────────────────
      if (input === '/threads' || input.startsWith('/threads ')) {
        const rest = input.slice('/threads'.length)
        cm.addHistory(input)
        setHistory(cm.getHistory())
        const reply = await threadsCommand(rest, {
          coordinator: chatIdRef.current,
          cwd: cwdRef.current,
          prompt: (text, display) => {
            // A turn runs: the command waits in line and comes back through here.
            if ((s.current.isRunning && agentRef.current) || turnRef.current) {
              taskQueueRef.current.push(display)
              syncQueue()
              return
            }
            void runTaskRef.current?.(display, { skill: 'threads', content: text })
          },
          confirm: (question) => new Promise<boolean>((resolve) => setConfirm({
            toolCall: { tool: 'threads', arguments: {} }, reason: question, once: true, answer: resolve,
          })),
        })
        if (reply.kind === 'info') showInfo(reply.title, reply.lines)
        else if (reply.kind !== 'planning') addMsg({ type: reply.kind, content: reply.text })
        setThreadsView(threadManager.view(chatIdRef.current))
        return
      }

      // ── /jobs: commands running in the background ─────────────────────────────
      if (input === '/jobs' || input.startsWith('/jobs ')) {
        const reply = jobsCommand(input.slice('/jobs'.length))
        if (reply.kind === 'info') showInfo(reply.title, reply.lines)
        else addMsg({ type: reply.kind, content: reply.text })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /permissions ──────────────────────────────────────────────────────────
      if (input === '/permissions' || input.startsWith('/permissions ')) {
        const reply = permissionsCommand(input.slice('/permissions'.length), cwd)
        if (reply.kind === 'info') showInfo(reply.title, reply.lines)
        else addMsg({ type: reply.kind, content: reply.text })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /trust ────────────────────────────────────────────────────────────────
      if (input === '/trust' || input.startsWith('/trust ')) {
        const rest = input.slice(6).trim()
        const [sub, ...r2] = rest.split(/\s+/)
        const arg = r2.join(' ').trim() || sub

        if (!sub || sub === 'list') {
          const list = cm.listTrusted()
          showInfo(
            'trusted paths',
            list.length
              ? [
                  '**Trusted paths** (write ops auto-approved)',
                  '',
                  ...list.map((p) => `  • ${p}`),
                  '',
                  '  /trust remove <path>   Remove trust',
                ]
              : [
                  '  No trusted paths yet.',
                  '',
                  '  /trust <path>   Trust a folder',
                  '  /trust .         Trust current working directory',
                ],
          )
        } else if (sub === 'remove') {
          if (!arg || arg === 'remove') {
            addMsg({ type: 'error', content: 'Usage: /trust remove <path>' })
            return
          }
          const { resolve: nodeResolve } = await import('path')
          cm.untrustPath(nodeResolve(cwd, arg))
          addMsg({ type: 'done', content: `Removed trust: ${arg}` })
        } else {
          const { resolve: nodeResolve } = await import('path')
          const abs = nodeResolve(cwd, sub)
          cm.trustPath(abs)
          addMsg({
            type: 'done',
            content: `Trusted: ${abs}\nAll write operations in this folder and subfolders will be auto-approved.`,
          })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /lsp ──────────────────────────────────────────────────────────────────
      // (hover / def are handled below and must not be swallowed here)
      if (
        (input === '/lsp' || input.startsWith('/lsp ')) &&
        !input.startsWith('/lsp hover') &&
        !input.startsWith('/lsp def') &&
        !input.startsWith('/lsp servers') &&
        !input.startsWith('/lsp install')
      ) {
        const targetArg = input.slice(4).trim() || '.'
        setAgentStatus('thinking')
        setCurrentTokens('')
        const { diagnostics, tool, error, skipped } = await lspCheck(
          cwd,
          targetArg === '.' ? undefined : targetArg,
        )
        // When none ran, the error says why already.
        const skippedLines = skipped && tool !== 'none' ? ['', `  ${skippedNote(skipped)}`] : []
        setAgentStatus('idle')
        setCurrentTokens('')
        if (error && diagnostics.length === 0) {
          addMsg({ type: 'error', content: error })
        } else if (diagnostics.length === 0) {
          addMsg({
            type: 'command',
            commandTitle: `lsp (${tool})`,
            content: ['  ✓ No issues found', ...skippedLines].join('\n'),
          })
        } else {
          const errors = diagnostics.filter(
            (d) => d.severity === 'error',
          ).length
          const warnings = diagnostics.filter(
            (d) => d.severity === 'warning',
          ).length
          const lines = [
            `  ${tool}: ${errors} error${errors !== 1 ? 's' : ''}, ${warnings} warning${warnings !== 1 ? 's' : ''}`,
            '',
            ...diagnostics
              .slice(0, 40)
              .map(
                (d) =>
                  `  ${d.file}:${d.line}:${d.col}  ${d.severity}  ${d.message}${d.code ? `  [${d.code}]` : ''}`,
              ),
            ...(diagnostics.length > 40
              ? [`  … and ${diagnostics.length - 40} more`]
              : []),
            ...skippedLines,
          ]
          addMsg({
            type: 'command',
            commandTitle: `lsp (${tool})`,
            content: lines.join('\n'),
          })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /lsp hover / /lsp def ─────────────────────────────────────────────────
      if (input.startsWith('/lsp hover ') || input.startsWith('/lsp def ')) {
        const isHover = input.startsWith('/lsp hover ')
        const rest = isHover ? input.slice(11).trim() : input.slice(9).trim()
        const m = rest.match(/^(.+):(\d+):(\d+)$/)
        if (!m) {
          addMsg({ type: 'error', content: `Usage: /lsp ${isHover ? 'hover' : 'def'} <file>:<line>:<col>\n  e.g. /lsp ${isHover ? 'hover' : 'def'} src/auth.ts:42:15` })
          cm.addHistory(input)
          setHistory(cm.getHistory())
          return
        }
        const [, filePath, lineStr, colStr] = m
        const line = parseInt(lineStr, 10)
        const col = parseInt(colStr, 10)
        setAgentStatus('thinking')
        setCurrentTokens('')
        try {
          const mgr = LspManager.getInstance()
          if (isHover) {
            const result = await mgr.hover(filePath, line, col, cwd)
            setAgentStatus('idle')
            if (!result) {
              addMsg({ type: 'error', content: `No hover info at ${filePath}:${line}:${col}\nMake sure the LSP server is installed (typescript-language-server / rust-analyzer / gopls / pylsp).` })
            } else {
              addMsg({ type: 'command', commandTitle: `hover (${result.server})  ${filePath}:${line}:${col}`, content: result.text })
            }
          } else {
            const result = await mgr.definition(filePath, line, col, cwd)
            setAgentStatus('idle')
            if (!result) {
              addMsg({ type: 'error', content: `No definition found at ${filePath}:${line}:${col}` })
            } else {
              addMsg({ type: 'command', commandTitle: `definition (${result.server})`, content: `  ${result.targetFile}:${result.targetLine}` })
            }
          }
        } catch (e) {
          setAgentStatus('idle')
          addMsg({ type: 'error', content: String(e) })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /continue ─────────────────────────────────────────────────────────────
      if (input === '/continue') {
        const loaded = cm.loadSession(cm.autosaveName(cwd))
        if (!loaded?.length) {
          addMsg({ type: 'error', content: 'There is no earlier session in this folder to continue.' })
        } else {
          setMessages(loaded)
          setConvHistory(conversationFrom(loaded))
          // Its goal comes back too, paused.
          goal.load(loadGoalFile(cm.autosaveName(cwd)))
        }
        return
      }

      // ── /remember, and "# note" ───────────────────────────────────────────────
      // A note for every future task, as a bullet point in the project rules.
      // "#" only for one line: a pasted Markdown text goes to the model.
      if (/^\/remember(\s|$)/.test(input) || (input.startsWith('#') && !input.includes('\n'))) {
        const note = input.startsWith('#') ? input.replace(/^#+/, '') : input.replace(/^\/remember/, '')
        // "/remember --global note" and "# !note": a note for every project, in ~/.localcode/LOCALCODE.md.
        const everywhere = input.startsWith('#') ? (/^\s*!/.test(note) ? note.replace(/^\s*!/, '') : null) : globalNote(note)
        if (everywhere !== null) {
          const g = rememberGlobal(everywhere)
          if (g.ok) {
            const [, ...extra] = rememberGlobalReply(g).split('\n')
            addMsg({
              type: 'command',
              commandTitle: g.already ? 'already noted for every project' : 'noted for every project',
              content: [`  ${g.note}`, `  in ${GLOBAL_FILE_LABEL}`, ...extra.map((l) => `  ${l}`)].join('\n'),
            })
          } else {
            addMsg({ type: 'error', content: g.error })
          }
          cm.addHistory(input)
          setHistory(cm.getHistory())
          return
        }
        const r = remember(cwd, note)
        if (r.ok) {
          const [, ...extra] = rememberReply(r).split('\n')
          addMsg({
            type: 'command',
            // The verb column is 8 wide.
            commandTitle: r.created ? `created ${r.file}` : `noted in ${r.file}`,
            content: [`  ${r.note}`, ...extra.map((l) => `  ${l}`)].join('\n'),
          })
        } else {
          addMsg({ type: 'error', content: r.error })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /init ─────────────────────────────────────────────────────────────────
      if (input === '/init') {
        const existing = projectInstructionsPath(cwd)
        if (existing) {
          addMsg({ type: 'error', content: `${basename(existing)} already exists in this folder. Edit it to change the project instructions.` })
        } else {
          const file = join(cwd, 'LOCALCODE.md')
          try {
            writeFileSync(file, INSTRUCTIONS_TEMPLATE, 'utf8')
            addMsg({
              type: 'command',
              commandTitle: 'created LOCALCODE.md',
              content: [
                '  Project instructions: sent to the model with every task.',
                '  Fill in commands, conventions and what to avoid; keep it short.',
                '  Preferences for all projects go in ~/.localcode/LOCALCODE.md.',
              ].join('\n'),
            })
          } catch (err) {
            addMsg({ type: 'error', content: `Could not create LOCALCODE.md: ${(err as Error).message}` })
          }
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /btw: a side question, answered in a card; the chat keeps none of it ──
      const aside = btwQuestion(input)
      if (aside !== null && btwCtl) {
        btwCtl.ask(aside)
        return
      }

      // ── /fork, /branch ────────────────────────────────────────────────────────
      if (/^\/(?:fork|branch)(?:\s|$)/.test(input)) {
        await tuiForkCommand(input, {
          cwd,
          title: titleRef.current,
          running: s.current.isRunning,
          messages: s.current.messages,
          conv: s.current.convHistory,
          marks: rewindMarks.current,
          sessions: { list: () => cm.listSessions(), save: (name, msgs) => cm.saveSession(name, msgs) },
          apply: (plan, title) => {
            for (const t of plan.dropped) rewindMarks.current.delete(t)
            const conv = plan.conv ?? conversationFrom(plan.messages)
            setMessages(plan.messages)
            setConvHistory(conv)
            s.current = { ...s.current, messages: plan.messages, convHistory: conv }
            titleRef.current = title
            emitState()
          },
          moveTo: (dir) => {
            cwdRef.current = dir
            setCwd?.(dir)
            try { process.chdir(dir) } catch { /* the shown paths stay absolute */ }
          },
          say: (title, lines) => addMsg({ type: 'command', commandTitle: title, content: lines.map((l) => `  ${l}`).join('\n') }),
          error: (text) => addMsg({ type: 'error', content: text }),
        })
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /rewind ───────────────────────────────────────────────────────────────
      if (input === '/rewind') {
        if (isRunning) {
          addMsg({ type: 'error', content: 'The agent is still working. Stop it with ctrl+c first.' })
          return
        }
        setRewindOpen?.(true)
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /undo ─────────────────────────────────────────────────────────────────
      if (input === '/undo' || input === '/undo all') {
        const all = input === '/undo all'
        const undone = all ? await checkpoints.undoTask() : await checkpoints.undoLast()
        if (undone.length === 0) {
          addMsg({ type: 'error', content: 'Nothing to undo. No file changes recorded in this session.' })
        } else {
          addMsg({
            type: 'command',
            commandTitle: all ? 'undo all changes of the last task' : 'undo last change',
            content: undone
              .map((u) => `  ${u.action === 'removed' ? 'removed ' : 'restored'}  ${displayPath(u.path, cwd)}`)
              .join('\n'),
          })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /attach ───────────────────────────────────────────────────────────────
      if (input === '/attach') {
        setFilePicker(true)
        ;(async () => {
          setFileList(await listCwdFiles(cwd))
        })()
        return
      }

      // ── /compact ──────────────────────────────────────────────────────────────
      if (input === '/compact') {
        if (messages.length === 0) {
          addMsg({ type: 'error', content: 'Nothing to compact.' })
          return
        }
        setAgentStatus('thinking')
        setCurrentTokens('')
        const summary = messages
          .map((m) => {
            if (m.type === 'text' && m.content.startsWith('> '))
              return `User: ${m.content.slice(2)}`
            if (m.type === 'done')
              return `Assistant: ${m.content.replace(/^DONE:\s*/i, '').trim()}`
            if (m.type === 'tool_call' && m.toolCall)
              return `  [${m.toolCall.tool}]`
            return null
          })
          .filter(Boolean)
          .join('\n')
        const summaryMsgs = [
          { role: 'system' as const, content: COMPACT_SUMMARY_PROMPT },
          { role: 'user' as const, content: summary },
        ]
        let compacted = ''
        try {
          const result = await LLMRouter.stream(summaryMsgs, cm.get().llm, (t) => {
            compacted += t
            setCurrentTokens(compacted)
          })
          compacted = result.response || compacted
        } catch {}
        setCurrentTokens('')
        setAgentStatus('idle')
        setMessages([])
        setContextTokens(0)
        // Keep the summary as the agent's context — otherwise /compact would
        // silently wipe everything the agent knew about the conversation.
        const { response: summaryText } = parseThinking(compacted)
        setConvHistory(
          summaryText.trim()
            ? [{ role: 'assistant' as const, content: `Summary of the conversation so far:\n${summaryText.trim()}` }]
            : [],
        )
        addMsg({ type: 'done', content: `[Compacted]\n${compacted}` })
        return
      }

      // ── /session ──────────────────────────────────────────────────────────────
      if (input.startsWith('/session')) {
        const rest = input.slice(8).trim()
        const [sub, ...rest2] = rest.split(/\s+/)
        const name = rest2.join(' ').trim() || sub

        if (!sub || sub === 'list') {
          const sessions = cm.listSessions()
          showInfo(
            'sessions',
            sessions.length
              ? [
                  '**Saved sessions**',
                  '',
                  ...sessions.map((s) => `  • ${s}`),
                  '',
                  '  /session load <name>   Restore  ·  /session delete <name>   Remove',
                ]
              : [
                  '  No sessions saved yet.',
                  '',
                  '  /session save <name>   Bookmark this conversation',
                ],
          )
        } else if (sub === 'save') {
          if (!name || name === 'save') {
            addMsg({ type: 'error', content: 'Usage: /session save <name>' })
            return
          }
          cm.saveSession(name, messages)
          addMsg({
            type: 'done',
            content: `Session "${name}" saved  (${messages.length} messages)`,
          })
        } else if (sub === 'load') {
          if (!name || name === 'load') {
            addMsg({ type: 'error', content: 'Usage: /session load <name>' })
            return
          }
          const loaded = cm.loadSession(name)
          if (!loaded) {
            addMsg({ type: 'error', content: `Session "${name}" not found.` })
            return
          }
          setMessages(loaded)
          setConvHistory(conversationFrom(loaded))
          addMsg({
            type: 'done',
            content: `Session "${name}" loaded  (${loaded.length} messages)`,
          })
        } else if (sub === 'delete') {
          if (!name || name === 'delete') {
            addMsg({ type: 'error', content: 'Usage: /session delete <name>' })
            return
          }
          cm.deleteSession(name)
          addMsg({ type: 'done', content: `Session "${name}" deleted` })
        } else {
          addMsg({
            type: 'error',
            content:
              'Usage: /session [list|save <name>|load <name>|delete <name>]',
          })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /connect ──────────────────────────────────────────────────────────────
      if (input === '/connect') {
        setInputValue('')
        setConnectPopup(true)
        return
      }

      // ── /model ────────────────────────────────────────────────────────────────
      if (input === '/model reset') {
        const cfg = cm.get().llm
        if (mode === 'build' || !cfg.modeModels?.[mode]) {
          addMsg({ type: 'error', content: `${mode} mode already uses the default model (${cfg.model}).` })
        } else {
          const { [mode]: _dropped, ...rest } = cfg.modeModels
          cm.setLLM({ modeModels: rest })
          addMsg({ type: 'done', content: `${mode} mode uses the default model again (${cfg.model}).` })
        }
        return
      }
      if (input === '/model') {
        setInputValue('')
        setModelPicker(true)
        setModelLoading(true)
        setModelList([])
        ;(async () => {
          const cfg = cm.get()
          const list = await LLMRouter.listModels(cfg.llm)
          setModelList(list)
          setModelLoading(false)
        })()
        return
      }
      // /model <name> (tab lists the server's models): the model for the current mode, as the picker sets it.
      if (input.startsWith('/model ')) {
        const name = input.slice('/model '.length).trim()
        const cfg = cm.get().llm
        if (mode === 'build') {
          cm.setLLM({ model: name })
          addMsg({ type: 'done', content: `Switched to ${name}` })
        } else {
          cm.setLLM({ modeModels: { ...cfg.modeModels, [mode]: name } })
          addMsg({ type: 'done', content: `${mode} mode now uses ${name} (build mode keeps ${cfg.model}). /model reset goes back.` })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── /plugin ───────────────────────────────────────────────────────────────
      if (input === '/plugin' || input.startsWith('/plugin ')) {
        const rest = input.slice(7).trim()
        const [sub, ...rest2] = rest.split(/\s+/)
        const arg = rest2.join(' ').trim()

        if (!sub || sub === 'list') {
          const entries = await listInstalledPlugins(
            globalRegistry,
            cm.listDisabledPlugins(),
          )
          const lines: string[] = ['**Plugins**', '']
          if (entries.length === 0) {
            lines.push('  No plugins installed.')
            lines.push('')
            lines.push('  /plugin install <user/repo>   Install from GitHub')
            lines.push(
              '  /plugin install <path>        Install from local path',
            )
          } else {
            for (const e of entries) {
              const status = !e.enabled
                ? '[disabled]'
                : e.loaded
                  ? '[active]  '
                  : '[inactive]'
              lines.push(
                `  ${status} ${e.name}  v${e.version}  by ${e.author}: ${e.description}`,
              )
              if (e.tools.length > 0)
                lines.push(`    tools    : ${e.tools.join(', ')}`)
              if (e.commands.length > 0)
                lines.push(`    commands : ${e.commands.join(', ')}`)
            }
          }
          showInfo('plugins', lines)
        } else if (sub === 'install') {
          if (!arg) {
            addMsg({
              type: 'error',
              content: 'Usage: /plugin install <user/repo|url|path>',
            })
            cm.addHistory(input)
            setHistory(cm.getHistory())
            return
          }
          setAgentStatus('thinking')
          const result = await installPlugin(
            arg,
            globalRegistry,
            globalCommandRegistry,
          )
          setAgentStatus('idle')
          if (result.ok) {
            setPluginCmds(
              globalCommandRegistry
                .listCommands()
                .map((c) => ({ cmd: c.cmd, description: c.description })),
            )
            const detail = [
              result.toolCount ? `${result.toolCount} tool(s)` : '',
              result.commandCount ? `${result.commandCount} command(s)` : '',
            ]
              .filter(Boolean)
              .join(', ')
            addMsg({
              type: 'done',
              content: `Plugin "${result.name}" installed${detail ? ` (${detail})` : ''}`,
            })
          } else {
            addMsg({
              type: 'error',
              content: `Install failed: ${result.error}`,
            })
          }
        } else if (sub === 'remove') {
          if (!arg) {
            addMsg({ type: 'error', content: 'Usage: /plugin remove <name>' })
            cm.addHistory(input)
            setHistory(cm.getHistory())
            return
          }
          setAgentStatus('thinking')
          const result = await removePlugin(
            arg,
            globalRegistry,
            globalCommandRegistry,
          )
          setAgentStatus('idle')
          if (result.ok) {
            setPluginCmds(
              globalCommandRegistry
                .listCommands()
                .map((c) => ({ cmd: c.cmd, description: c.description })),
            )
            addMsg({ type: 'done', content: `Plugin "${arg}" removed` })
          } else {
            addMsg({ type: 'error', content: result.error ?? 'Remove failed' })
          }
        } else if (sub === 'reload') {
          globalRegistry
            .listTools()
            .filter((t) => t.pluginName !== undefined)
            .forEach((t) => globalRegistry.removeTool(t.name))
          globalCommandRegistry
            .listCommands()
            .forEach((c) => globalCommandRegistry.removeCommand(c.cmd))
          const results = await loadPlugins(
            globalRegistry,
            globalCommandRegistry,
          )
          const loaded = results.filter((r) => r.success).length
          setPluginCmds(
            globalCommandRegistry
              .listCommands()
              .map((c) => ({ cmd: c.cmd, description: c.description })),
          )
          addMsg({
            type: 'done',
            content: `Plugins reloaded (${loaded} loaded)`,
          })
        } else if (sub === 'disable') {
          if (!arg) {
            addMsg({ type: 'error', content: 'Usage: /plugin disable <name>' })
            cm.addHistory(input)
            setHistory(cm.getHistory())
            return
          }
          if (cm.isPluginDisabled(arg)) {
            addMsg({
              type: 'error',
              content: `Plugin "${arg}" is already disabled`,
            })
          } else {
            cm.disablePlugin(arg)
            globalRegistry.removePluginTools(arg)
            globalCommandRegistry.removePluginCommands(arg)
            setPluginCmds(
              globalCommandRegistry
                .listCommands()
                .map((c) => ({ cmd: c.cmd, description: c.description })),
            )
            addMsg({ type: 'done', content: `Plugin "${arg}" disabled` })
          }
        } else if (sub === 'enable') {
          if (!arg) {
            addMsg({ type: 'error', content: 'Usage: /plugin enable <name>' })
            cm.addHistory(input)
            setHistory(cm.getHistory())
            return
          }
          if (!cm.isPluginDisabled(arg)) {
            addMsg({
              type: 'error',
              content: `Plugin "${arg}" is not disabled`,
            })
          } else {
            cm.enablePlugin(arg)
            setAgentStatus('thinking')
            const result = await reloadPlugin(
              arg,
              globalRegistry,
              globalCommandRegistry,
            )
            setAgentStatus('idle')
            setPluginCmds(
              globalCommandRegistry
                .listCommands()
                .map((c) => ({ cmd: c.cmd, description: c.description })),
            )
            if (result.success) {
              addMsg({ type: 'done', content: `Plugin "${arg}" enabled` })
            } else {
              addMsg({
                type: 'error',
                content: `Plugin "${arg}" enabled but failed to load: ${result.error}`,
              })
            }
          }
        } else {
          addMsg({
            type: 'error',
            content:
              'Usage: /plugin [list | install <source> | remove <name> | reload | enable <name> | disable <name>]',
          })
        }
        cm.addHistory(input)
        setHistory(cm.getHistory())
        return
      }

      // ── Plugin slash-command routing ──────────────────────────────────────────
      if (input.startsWith('/')) {
        const trimmed = input.trim()
        const matched = globalCommandRegistry.getCommand(trimmed)
        if (matched) {
          const key = matched.cmd.trimEnd()
          const args = trimmed.slice(key.length).trim()
          setAgentStatus('thinking')
          try {
            const result = await matched.handler(args, { cwd })
            setAgentStatus('idle')
            if (result.type === 'error') {
              addMsg({ type: 'error', content: result.content })
            } else if (result.type === 'command') {
              addMsg({
                type: 'command',
                commandTitle: result.title,
                content: result.content,
              })
            } else {
              addMsg({ type: 'done', content: result.content })
            }
          } catch (e) {
            setAgentStatus('idle')
            addMsg({ type: 'error', content: `Plugin error: ${String(e)}` })
          }
          cm.addHistory(input)
          setHistory(cm.getHistory())
          return
        }
      }

      switch (input.trim().toLowerCase()) {
        case 'exit':
        case 'quit':
          exit()
          return
        case 'clear':
          setMessages([])
          return
        case 'help':
        case '/help':
          showInfo('help', [
            '**Start here**',
            '  /settings                      All settings in one place',
            '  /keys                          Keyboard shortcuts',
            '',
            '**Attachments**',
            '  /attach                        Attach file or image (@-picker)',
            '  @path/to/file                  Include file in message',
            '  ctrl+v  /  alt+v               Attach the image on the clipboard',
            '',
            '**Session**',
            '  /session                       List saved sessions',
            '  /session save <name>           Save conversation',
            '  /session load <name>           Load conversation',
            '  /session delete <name>         Delete session',
            '  /continue                      Pick up the last session in this folder',
            '  /new                           Start a new conversation',
            '  /retry                         Send your last message again',
            '  /copy                          Copy the last answer',
            '  /export [file]                 Save the conversation as Markdown',
            '  /init                          Create LOCALCODE.md (project instructions)',
            '  /remember <note>   # <note>    Add a note to the project instructions',
            '  /remember --global <note>      Add a note for every project (or # !<note>)',
            '  /search <words>                Find words in every chat on this computer',
            '  /rules                         Show the project instructions (LOCALCODE.md, AGENTS.md, CLAUDE.md)',
            '  /context                       What fills the context window',
            '  /usage [today|7d|30d]          Tokens, models, speed and tools, counted on this computer',
            '  /skills                        List skills, /skills on|off <name>',
            '  /mcp                           MCP servers and their tools, /mcp on|off <name>',
            '  /jobs                          Commands running in the background, /jobs stop <id>',
            '  /goal <what to reach>          Work toward it over many steps, /goal pause|resume|clear',
            '  /compact                       Summarize & compress conversation (automatic from 85% context)',
            '  /btw <question>                A side question in a card; the chat keeps none of it',
            '  /fork [n] [worktree]           Go on in a copy of the chat (up to your message n)',
            '',
            '**Changes**',
            '  /undo                          Revert the last file change',
            '  /undo all                      Revert every change of the last task',
            '  /rewind                        Go back to one of your messages (esc esc)',
            '  /diff                          What the agent changed in this chat',
            '  /diff comment <file>:<line> …  A comment on a line; /diff send sends them',
            '  /diff revert <file> [<n>]      Take a file, or change n of it, back (asks first)',
            '  /diff git                      Everything since the last commit',
            '  /review                        Let the agent review those changes',
            '  /worktree                      Work on a separate branch in its own folder',
            '  /worktree review|merge         Its diff, or merge it into the branch it came from',
            '  /worktree keep|discard         Keep the branch, or delete it with its folder',
            '',
            '**Modes**',
            '  /mode build|plan|debug         Switch mode (tab cycles them)',
            '',
            '**Connection**',
            '  /connect                       Connect to server (popup)',
            '  /model                         Select the model for the current mode',
            '  /model reset                   Plan/debug mode: back to the default model',
            '',
            '**Configuration**',
            '  /settings  /config             Settings panel',
            '  /config provider ollama        Use Ollama  (localhost:11434)',
            '  /config provider lmstudio      Use LM Studio  (localhost:1234)',
            '  /config provider openai-compatible  llama.cpp, vLLM, Jan, LocalAI  (localhost:8080)',
            '  /config model <name>           Switch model',
            '  /config url <url>              Set base URL',
            '  /config temperature <val>      Set temperature (0.0 to 1.0)',
            '',
            '**System**',
            '  /lsp                           Run diagnostics (tsc/cargo/go vet/eslint)',
            '  /lsp hover <file>:<line>:<col>  Hover info via LSP server',
            '  /lsp def <file>:<line>:<col>    Go-to-definition via LSP server',
            '  /lsp servers                   Which language servers are installed',
            '  /lsp install <name>            Install one (typescript, pylsp, gopls, rust-analyzer)',
            '  /tools                         What the agent can use',
            '  /models                        List available models',
            '  /doctor                        Check connection & status',
            '  /version                       Version and the newest release',
            '  /update                        Install the newest LocalCode',
            '  /clear                         Clear screen',
            '  /exit                          Quit',
            '',
            '**Keyboard shortcuts**',
            '  ctrl+c                         Abort agent  /  clear input  /  quit',
            '  ctrl+p                         Palette: commands, models, sessions, files',
            '  alt+enter  /  ctrl+j           New line in the prompt',
            '  ctrl+l                         Clear screen and chat',
            '  ctrl+k                         Clear input line',
            '  ↑ ↓                            Lines in the prompt, then input history',
            '  ctrl+r                         Search your earlier prompts, from every chat',
            '  /vim                           Vim keys in the prompt (esc normal, i insert)',
            '  /theme [name]                  Colours: dark, light, contrast or yours from ~/.localcode/themes',
            '  ctrl+t  /  /think on|off|auto  Thinking for this chat (models that can think)',
            '  tab                            Autocomplete / cycle build → plan → debug',
            '  wheel  /  PgUp PgDn            Scroll the conversation',
            '  drag                           Select text, it is copied when you let go',
            '  click                          Open a step, copy an answer, edit a message',
            '',
            '**Shell**',
            '  $ <cmd>   or   ! <cmd>         e.g.: $ npm test',
            '',
            '**Plugins**',
            '  /plugin                        List installed plugins',
            '  /plugin install <path>         Install plugin',
            '  /plugin remove <name>          Uninstall a plugin',
            '  /plugin reload                 Reload all plugins',
            '',
            ...commandsHelpLines(cwd, reservedCommands()),
          ])
          break
        case 'doctor':
        case '/doctor': {
          showInfo('doctor', ['  Checking…'])
          const cfg = cm.get()
          const isOllama = cfg.llm.provider === 'ollama'
          const isCompatible = cfg.llm.provider === 'openai-compatible'
          const healthy = await LLMRouter.checkHealth(cfg.llm)
          const provName = isCompatible ? 'Server' : providerLabel(cfg.llm.provider)
          const provHint = isOllama
            ? 'ollama serve'
            : isCompatible
              ? `start it at ${cfg.llm.baseURL || DEFAULT_URLS['openai-compatible']}`
              : 'LM Studio → start Local Server'
          showInfo('doctor', [
            `  Node.js   : ✓ ${process.version}`,
            `  Platform  : ✓ ${process.platform}`,
            `  ${provName.padEnd(9)}: ${healthy ? '✓ Reachable' : `✗ Not reachable: ${provHint}`}`,
            `  Provider  : ${cfg.llm.provider}`,
            `  Model     : ${cfg.llm.model}`,
            `  URL       : ${cfg.llm.baseURL || '(default)'}`,
            ...(isCompatible ? [`  API key   : ${apiKeyOf(cfg.llm) ? 'set' : 'not set'}`] : []),
            `  Config    : ${cm.getConfigPath()}`,
          ])
          break
        }
        case 'models':
        case '/models': {
          showInfo('models', ['  Loading…'])
          const cfg = cm.get()
          const isOllama = cfg.llm.provider === 'ollama'
          const models = await LLMRouter.listModels(cfg.llm)
          showInfo(
            'models',
            models.length
              ? [
                  '**Available models**',
                  '',
                  ...models.map((m) => `  • ${m}`),
                  '',
                  `  /config model <name>  to switch`,
                ]
              : isOllama
                ? [
                    '  No Ollama models found.',
                    '',
                    '  $ ollama pull deepseek-coder',
                  ]
                : cfg.llm.provider === 'openai-compatible'
                  ? [
                      '  No models found on the OpenAI compatible server.',
                      '',
                      `  Is it running at ${cfg.llm.baseURL || DEFAULT_URLS['openai-compatible']}? /doctor checks it.`,
                    ]
                  : [
                    '  No LM Studio models found.',
                    '',
                    '  Open LM Studio and load a model.',
                  ],
          )
          break
        }
        default: {
          // Shell passthrough: run it and show the output. (It used to be
          // written into a hidden PTY whose output nothing ever read.)
          if (input.startsWith('$') || input.startsWith('!')) {
            const command = input.slice(1).trim()
            if (!command) return
            setAgentStatus('running')
            const result = await runShell(command, cwd, (chunk) => pushLive(`$ ${command}`, chunk))
            endLive()
            setAgentStatus('idle')
            const text = result.success
              ? result.output
              : [result.output, result.error].filter(Boolean).join('\n')
            const lines = text.split('\n')
            const shown = lines.length > SHELL_OUTPUT_LINES
              ? [...lines.slice(0, SHELL_OUTPUT_LINES), `… ${lines.length - SHELL_OUTPUT_LINES} more lines`]
              : lines
            addMsg({
              type: result.success ? 'command' : 'error',
              ...(result.success ? { commandTitle: `$ ${command}` } : {}),
              content: result.success ? shown.join('\n') : `$ ${command}\n${shown.join('\n')}`,
            })
            break
          }

          // Expanded once; your command or a skill command (also a queued one, which
          // comes back through here) is a task of its own, never a mid-run note.
          const skillCmd = expandPromptCommand(input, cwd, reservedCommands())

          // turnRef: a delivered prompt still loading its files is a turn too.
          // Enter queues: it runs when this turn ends (tab steers it into the turn instead).
          if ((isRunning && agentRef.current) || turnRef.current) {
            taskQueueRef.current.push(input)
            syncQueue()
            break
          }

          const strippedForPath = input.trim().replace(/^["']|["']$/g, '')
          const isLocalPath =
            /^[A-Za-z]:[\\\/].{2,}/.test(strippedForPath) ||
            /^\/[^\s]{2,}/.test(strippedForPath)
          // A skill name wins: `/tmp` runs the skill tmp when there is one.
          if (isLocalPath && !skillCmd) {
            const att = await loadAttachment(strippedForPath, cwd)
            if (att) {
              setAttachments((prev) => [...prev, att])
              return
            }
          }

          // An unknown "/word" is a mistyped command, not a prompt for the model,
          // unless it names one of your commands or a skill. One only the untrusted
          // folder has gets the trust hint.
          if (/^\/[\w-]+(\s|$)/.test(input) && !skillCmd) {
            const word = input.split(/\s/)[0]
            addMsg({
              type: 'error',
              content: untrustedSkillHint(word.slice(1), cwd) ?? untrustedCommandHint(word.slice(1), cwd) ?? `Unknown command: ${word}. Type /help for the list.`,
            })
            return
          }

          await runTask(input, skillCmd)
          break
        }
      }

      cm.addHistory(input)
      setHistory(cm.getHistory())
    },
    [addMsg, cwd, exit],
  )

  /** Your messages, newest first, for /rewind. */
  const rewindItems = (): RewindItem[] =>
    s.current.messages.filter(isOwnMessage).map((m) => ({ id: m.id, text: ownText(m) })).reverse()

  /** What going back to before message `id` would do to the files. */
  const rewindPreview = (id: string): RewindFiles => {
    const m = s.current.messages.find((x) => x.id === id)
    const mark = m?.turn ? rewindMarks.current.get(m.turn) : undefined
    if (!mark || mark.files === null) return { tracked: false, files: [], incomplete: false }
    const plan = fileHistory.plan(chatIdRef.current, mark.files)
    return { tracked: true, files: relativePlans(plan.files, cwd), incomplete: plan.incomplete }
  }

  /** Go back to before message `id`: the chat, the files, or both. The message lands in the prompt. */
  const applyRewind = (id: string, mode: RewindMode, overwrite: boolean): void => {
    const { messages, isRunning } = s.current
    if (isRunning) {
      addMsg({ type: 'error', content: 'The agent is still working. Stop it with ctrl+c first.' })
      return
    }
    const idx = messages.findIndex((x) => x.id === id)
    if (idx < 0 || !isOwnMessage(messages[idx])) return
    const msg = messages[idx]
    const mark = msg.turn ? rewindMarks.current.get(msg.turn) : undefined
    const tracked = !!mark && mark.files !== null
    let files: FileOutcome[] = []
    let incomplete = false
    if (mode !== 'chat' && tracked) {
      incomplete = fileHistory.plan(chatIdRef.current, mark!.files!).incomplete
      files = relativeOutcomes(fileHistory.restore(chatIdRef.current, mark!.files!, { overwrite }), cwd)
      // The undo steps of those turns would write old content again.
      checkpoints.forget(chatIdRef.current)
    }
    const summary = rewindSummary({ mode, files, incomplete, tracked })
    const note = { type: 'command' as const, commandTitle: 'rewind', content: ['  ' + summary, ...outcomeLines(files)].join('\n') }
    if (mode === 'files') {
      addMsg(note)
      return
    }
    const kept = messages.slice(0, idx)
    for (const m of messages.slice(idx)) if (m.turn) rewindMarks.current.delete(m.turn)
    setConvHistory(mark ? mark.conv : conversationFrom(kept))
    setMessages([...kept, { ...note, id: `rewind-${Date.now()}`, timestamp: Date.now() }])
    setInputValue(ownText(msg))
  }

  return {
    handleSubmit, cancelDelivered, stopCompaction, rewindItems, rewindPreview, applyRewind,
    queue, steer, resumeQueue, takeBackQueued, clearQueued,
    goal: goalView, persistGoal, loadGoal: () => goal.load(loadGoalFile(cm.autosaveName(cwdRef.current))),
    threads: threadsView,
  }
}

/** A message you typed (not another agent's, not a note like "> [btw]"). */
function isOwnMessage(m: AgentMessage): boolean {
  return m.type === 'text' && m.content.startsWith('> ') && !m.content.startsWith('> [')
}

/** The text you typed, without the attachment label the transcript adds. */
function ownText(m: AgentMessage): string {
  return m.content.slice(2).replace(/\s+\[[^\]]*\]$/, '')
}

/**
 * Rebuild what the agent should remember from a saved transcript: your
 * prompts and its answers. Loading a session used to restore only the
 * screen, so the agent started from nothing.
 */
export function conversationFrom(messages: AgentMessage[]): Message[] {
  const out: Message[] = []
  for (const m of messages) {
    if (m.type === 'text' && m.content.startsWith('> ') && !m.content.startsWith('> [')) {
      out.push({ role: 'user', content: m.content.slice(2) })
    } else if (m.type === 'done' && m.content.trim()) {
      out.push({ role: 'assistant', content: parseThinking(m.content).response.trim() || m.content })
    }
  }
  return out.slice(-60)
}

/** The conversation as Markdown, for /export. */
export function transcriptMarkdown(messages: AgentMessage[]): string {
  const out: string[] = [`# LocalCode session`, '', `_${new Date().toLocaleString()}_`, '']
  for (const m of messages) {
    if (m.type === 'text' && m.content.startsWith('> ')) {
      out.push('## You', '', m.content.slice(2), '')
    } else if (m.type === 'done') {
      const answer = answerText(m.content)
      if (answer) out.push('## LocalCode', '', answer, '')
    } else if (m.type === 'tool_call' && m.toolCall) {
      const [verb, target] = describeTool(m.toolCall.tool, m.toolCall.arguments)
      out.push(`- ${verb} \`${target}\``)
    } else if (m.type === 'tool_result' && m.toolResult?.meta?.diffPath && !m.toolCall) {
      out.push(`- changed \`${m.toolResult.meta.diffPath}\``)
    } else if (m.type === 'error') {
      out.push('', `> Error: ${m.content.split('\n')[0]}`, '')
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n'
}
