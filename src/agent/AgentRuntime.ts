import { EventEmitter } from 'events'
import * as os from 'os'
import { resolve, dirname } from 'path'
import { readFile } from 'fs/promises'

interface ConfirmResult { ok: boolean; trust: boolean; rule?: boolean; reject?: number[] }
import { Message, ToolCall, ToolResult, Attachment, ToolSchema, NativeToolCall, LLMConfig } from '../shared/types'
import { LLMRouter } from '../llm/LLMRouter'
import { unreachableHelp } from '../llm/providerInfo'
import { toolsFor } from './toolSchemas'
import { globalInstructions, loadInstructions } from './projectInstructions'
import { executeTool } from './tools'
import { planEdit } from './tools/fuzzyEdit'
import { writeHunksTool } from './tools/filesystem'
import { applyHunks, computeHunks, parseRejected, type Hunk } from './hunks'
import { parseToolCall, looksLikeToolCall } from './toolCallParser'
import { checkpoints } from './checkpoints'
import { ConfigManager } from '../config/ConfigManager'
import { CommandGuard } from '../security/CommandGuard'
import { addUserRule, permissionDecision, suggestRule } from '../security/permissionRules'
import { MAX_AGENT_ITERATIONS } from '../shared/constants'
import { CHAT_CONVERSATIONAL_PROMPT, CONVERSATIONAL_SYSTEM_PROMPT, chatSystemPrompt, styleSection, subagentSystemPrompt, systemPrompt } from '../shared/prompts'
import { EXPLORE_TOOLS, TASK_TOOL, availableSubagents, clipReport, subagentAllows, subagentCatalog, subagentLimits, taskSchema, type SubagentDef } from './subagents'
import { activateSkill, catalogBudget, enabledSkills, skillCatalog } from '../skills/skills'
import { HUB_TOOLS, agentName, approveSend, checkStart, sendApproved } from '../hub/tools'
import { THREAD_TOOLS, coordinatorSection, threadSchemas, threads } from './threads'
import { prefs } from '../shared/settings'
import { UNTRUSTED_LSP } from '../lsp/LspManager'
import { globalRegistry } from '../plugins/registry.js'
import * as hooks from '../hooks-runtime'
import { MCP_APPROVAL_TOOL, READY_WAIT_MS, approvalReason, isMcpTool, mcp, mcpCallReason, mcpPromptSection, mcpSchemas, type OfferedTool } from '../mcp/manager'
import { describeServer } from '../mcp/config'

export type AgentMode = 'build' | 'plan' | 'debug'

// Short inputs that are clearly conversational — no tools needed
const CONVERSATIONAL = /^(hi|hey|hello|sup|yo|hallo|hej|ciao|howdy|how are you|what can you do|what are you|who are you|thanks|thank you|danke|ok|okay|cool|nice|great|good|yes|no|nope|yep|sure|help me|what\??)[\s!?.]*$/i

/** Unreadable tool calls in a row the model gets to fix before the task stops. */
const MAX_UNREADABLE = 2
/** Identical consecutive tool calls: warn the model at the 3rd, stop at the 5th. */
const REPEAT_WARN = 3
const REPEAT_STOP = 5

// run_tests is not here: a test script is the project's own code, so it asks
// like run_shell unless the folder is trusted.
const READ_ONLY_TOOLS = new Set([
  'read_file', 'list_files', 'find_files', 'search_files',
  'git_status', 'git_diff', 'git_log', 'lsp_check',
  'lsp_hover', 'lsp_definition',
  'web_search', 'web_fetch', 'use_skill',
  'agents_list', 'agent_read',
  // Writes only the chat's to-do list.
  'todo_write',
  // Read and stop only background commands this chat started; starting one is a run_shell call and asks like one.
  'shell_output', 'shell_stop',
  // Starts a subagent (agent/subagents.ts): its own steps ask like the agent's.
  'task',
  // A coordinator's threads (agent/threads.ts): starting only proposes a plan the user confirms,
  // and what it sends a thread is labelled as not the user's, so the thread's steps ask.
  'threads_start', 'threads_status', 'thread_send', 'thread_result',
])

/** Tools that start a language server (LspManager). */
const LSP_SERVER_TOOLS = new Set(['lsp_hover', 'lsp_definition'])

/** Tools whose trust is the working directory's, never a path the model names. */
const WORKDIR_TOOLS = new Set(['run_shell', 'run_tests', 'agent_send'])

// Plan mode investigates the codebase before planning, but must not change it.
// The same as READ_ONLY_TOOLS, so plan mode never triggers a confirmation
// dialog. Keep in sync with TOOLS_READONLY in shared/prompts.ts.
export const PLAN_ALLOWED_TOOLS = new Set([
  'read_file', 'list_files', 'find_files', 'search_files',
  'git_status', 'git_diff', 'git_log',
  'lsp_check', 'lsp_hover', 'lsp_definition',
  'web_search', 'web_fetch', 'use_skill',
  'agents_list', 'agent_read',
  // A subagent started while planning plans too: its steps are held to this list.
  'task',
  // A coordinator may propose threads and read their state while it plans.
  'threads_start', 'threads_status', 'thread_result',
])

/**
 * Which tools a run may use. 'all': a code chat, in its project folder. 'web':
 * a chat without a project, which must never touch the user's disk: only the
 * tools in CHAT_TOOLS, and the user's skills, never a folder's.
 */
export type ToolPolicy = 'all' | 'web'

export interface RunOptions {
  /**
   * The prompt came from another agent through the hub. Its turn never borrows
   * the human's trust: every tool that is not read-only asks, the card offers
   * allow once or deny only, and an earlier "send to this agent" approval does
   * not count.
   */
  delivered?: boolean
  /** This chat's thinking setting; unset: the default from the config (llm.thinking). */
  thinking?: import('../llm/thinking').ThinkingSetting
}

/** All a chat may call; the hub's two only while the hub is on. */
export const CHAT_TOOLS = new Set(['web_search', 'web_fetch', 'use_skill', 'agents_list', 'agent_read'])

/** What a chat's model, and the user, get back for any other tool. */
export const CHAT_REFUSAL = 'Not available in a chat. Open a project in Code to work with files.'

export class AgentRuntime extends EventEmitter {
  private readonly toolPolicy: ToolPolicy
  private aborted = false
  /** Whose file changes this run records (a chat id), for undo. */
  private owner: string | undefined
  private confirmResolve: ((result: ConfirmResult) => void) | null = null
  private injectionQueue: string[] = []
  /** Aborted with the task: kills the commands its tools started. */
  private toolCtl = new AbortController()
  /** Set when this runtime is a subagent (agent/subagents.ts): what it is and may call. */
  private readonly sub: SubRun | null
  /** The subagent running now (task tool): confirm and abort reach it. */
  private child: AgentRuntime | null = null
  /** A step of the subagent was denied: the task stops as after a denied step of its own. */
  private subStop: { response: string; aborted: true } | null = null
  /** This run's mode and whether another agent asked for it, for the subagent it starts. */
  private runMode: AgentMode = 'build'
  private runDelivered = false
  /** The model settings this run uses (its thinking setting too): a subagent it starts gets the same. */
  private runLlm: LLMConfig | null = null
  /** The run used all its steps (MAX_AGENT_ITERATIONS, a subagent's limit). */
  private limitHit = false

  constructor(opts: { toolPolicy?: ToolPolicy; sub?: SubRun } = {}) {
    super()
    this.toolPolicy = opts.toolPolicy ?? 'all'
    this.sub = opts.sub ?? null
  }

  abort(): void {
    this.aborted = true
    // Cancel the running request so the server stops generating — it would
    // otherwise keep the model busy and make the next request wait.
    this.requestCtl?.abort()
    // A running command would otherwise go on changing files after the stop.
    this.toolCtl.abort()
    this.child?.abort()
    this.confirmResolve?.({ ok: false, trust: false })
    this.confirmResolve = null
  }

  /**
   * `addRule`: also store the card's "Always allow" rule (confirm_required's `rule`).
   * `rejectHunks`: indexes of the diff preview's hunks not to write (only with approved).
   */
  confirm(approved: boolean, trustFolder = false, addRule = false, rejectHunks?: number[]): void {
    // A card the running subagent asked for.
    if (this.child) return this.child.confirm(approved, trustFolder, addRule, rejectHunks)
    this.confirmResolve?.({ ok: approved, trust: trustFolder, rule: addRule, reject: rejectHunks })
    this.confirmResolve = null
  }

  /**
   * Steer: a user message for the running task, which the model gets before
   * its next step ('injection' says when). One sent before run() waits for it.
   */
  inject(message: string): void {
    this.injectionQueue.push(message)
  }

  /** Steer messages the model never got (the task ended first), taken out so they are not lost. */
  undelivered(): string[] {
    return this.injectionQueue.splice(0)
  }

  // ── Hooks (hooks-runtime): the user's commands around a turn and its tools ──
  /** The finished run's 'done', sent after the stop hooks. */
  private finalDone: Record<string, unknown> | null = null
  /** What sessionStart and userPromptSubmit hooks add to the prompt. */
  private hookContext = ''
  private hookScope: hooks.HookScope | null = null
  /** sessionStart key of a run without a chat id. */
  private readonly runtimeKey = `runtime-${Math.random().toString(36).slice(2)}`

  async run(instruction: string, cwd?: string, attachments: Attachment[] = [], mode: AgentMode = 'build', history: Message[] = [], owner?: string, opts: RunOptions = {}): Promise<void> {
    this.aborted = false
    this.toolCtl = new AbortController()
    this.finalDone = null
    this.hookContext = ''
    const workDir = cwd || ConfigManager.getInstance().get().workspaceDir || os.homedir()
    this.hookScope = { cwd: workDir, chatId: owner, delivered: opts.delivered === true, signal: this.toolCtl.signal, notice: (t) => this.emit('notice', t) }
    const before = await hooks.beforeTurn(instruction, this.hookScope, owner ?? this.runtimeKey)
    // Stopped, or a hook blocked the prompt (it said why): the model never sees it.
    if (this.aborted || before.blocked !== null) return void this.emit('done', { response: '', aborted: true })
    this.hookContext = before.context
    await this.runTask(instruction, cwd, attachments, mode, history, owner, opts)
    const done = this.finalDone as { response?: string; aborted?: boolean } | null
    this.finalDone = null
    if (!done) return
    if (!done.aborted && !this.aborted) await hooks.stop(String(done.response ?? ''), this.hookScope)
    this.emit('done', done)
  }

  private async runTask(instruction: string, cwd?: string, attachments: Attachment[] = [], mode: AgentMode = 'build', history: Message[] = [], owner?: string, opts: RunOptions = {}): Promise<void> {
    const delivered = opts.delivered === true
    this.owner = owner
    this.runMode = mode
    this.runDelivered = delivered
    this.limitHit = false
    this.subStop = null
    const config = ConfigManager.getInstance().get()
    // Plan / debug mode may run on a model of their own; a subagent on the one it was given.
    const llm = this.sub?.llm ?? withThinking(LLMRouter.forMode(config.llm, mode), opts.thinking)
    this.runLlm = llm
    const workDir = cwd || config.workspaceDir || os.homedir()
    const chat = this.toolPolicy === 'web'
    // A subagent's file changes belong to the task that started it.
    if (!this.sub) checkpoints.beginTask(owner)
    this.genTokens = 0
    this.genMs = 0
    this.readTokens = 0

    // Build user content: file attachments as prepended context blocks
    const fileContext = attachments
      .filter(a => a.type === 'file')
      .map(a => `<file path="${a.name}">\n${a.data}\n</file>`)
      .join('\n')
    const images = attachments.filter(a => a.type === 'image').map(a => a.data)

    // Pre-fetch image URLs found in the instruction text.
    // llama.cpp only supports vision tokens in the FIRST user message, so we must
    // resolve images here and replace the URL with a placeholder so the model
    // doesn't call web_fetch on it again (which would put an image in a later message).
    let cleanedInstruction = instruction
    const imageUrlRe = /https?:\/\/\S+/g
    const urlMatches = [...instruction.matchAll(imageUrlRe)]
    for (const match of urlMatches) {
      const url = match[0].replace(/[.,;!?)]+$/, '') // strip trailing punctuation
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
        const ct = res.headers.get('content-type') || ''
        if (ct.startsWith('image/')) {
          const buf = await res.arrayBuffer()
          images.push(Buffer.from(buf).toString('base64'))
          cleanedInstruction = cleanedInstruction.replace(url, '[attached image]')
        }
      } catch {}
    }

    // A chat has no working directory: its scratch folder is nobody's business.
    const where = chat ? '' : `\n\nWorking directory: ${workDir}`
    const userContent = (fileContext
      ? `${fileContext}\n\nTask: ${cleanedInstruction}${where}`
      : `Task: ${cleanedInstruction}${where}`
    ) + this.hookContext

    // Short conversational inputs — skip the tool loop entirely
    // Only a fresh conversation takes the shortcut: mid-conversation, "ok" or
    // "yes" answer a question the agent asked and need the history and tools.
    if (CONVERSATIONAL.test(instruction.trim()) && !attachments.length && history.length === 0 && !this.hookContext && !this.sub) {
      this.emit('thinking')
      let fullResponse = ''
      const msgs: Message[] = [
        { role: 'system', content: chat ? CHAT_CONVERSATIONAL_PROMPT : CONVERSATIONAL_SYSTEM_PROMPT },
        { role: 'user', content: instruction },
      ]
      try {
        const result = await this.streamTimed(msgs, llm, (token: string) => {
          fullResponse += token
        })
        fullResponse = result.response || fullResponse
      } catch (err) {
        if (!this.aborted) this.emit('error', friendlyLLMError(err, llm), classifyLLMError(err))
        this.emitDone({ response: '', aborted: this.aborted })
        return
      }
      this.emitDone({ response: fullResponse || (chat ? 'Hi! I\'m LocalCode. Ask me anything.' : 'DONE: Hey! I\'m LocalCode. Give me a coding task and I\'ll get to work.') })
      return
    }

    // Plan mode runs the same loop, but may only observe — see PLAN_ALLOWED_TOOLS.
    const planMode = mode === 'plan'

    // Plugin tools can write, so they are not offered while planning or in a chat.
    const registryTools = planMode || chat ? [] : globalRegistry.listTools().filter((t) => this.subAllows(t.name))
    const pluginSection = registryTools.length > 0
      ? '\n\n### Plugin Tools\n' + registryTools
          .map(t => `- **${t.name}**: ${t.description}\n  {"tool": "${t.name}", "arguments": {}}`)
          .join('\n')
      : ''
    // MCP servers' tools (src/mcp), not while planning or in a chat: they reach beyond the folder.
    // A subagent never asks to start a server: it gets those already allowed, if it may use them.
    const mcpTools = planMode || chat || this.sub?.def.tools === EXPLORE_TOOLS ? [] : (await this.mcpTools(workDir, delivered || !!this.sub)).filter((t) => this.subAllows(t.name))
    // Subagents the task tool may start; a subagent starts none.
    const subagents = chat || this.sub ? [] : availableSubagents(workDir)
    // A chat that coordinates threads (agent/threads.ts) gets their tools; a subagent never does.
    const coordinator = !chat && !this.sub && threads.isCoordinator(owner)

    // Tools go through the server's function-calling API when the model
    // supports it — no JSON to get wrong in the answer text. Otherwise they
    // are described in the prompt and parsed from the reply (text mode).
    let native = await wantsNativeTools(llm)
    // A chat has no project: no LOCALCODE.md, only your notes for every project, and the user's skills only.
    const instructions = chat ? globalInstructions() : loadInstructions(workDir)
    if (instructions.sources.length) this.emit('instructions', { sources: instructions.sources })
    // Sized to the model's window once the app or the ACP server has learned it.
    const skills = skillCatalog(enabledSkills(chat ? null : workDir), catalogBudget(LLMRouter.knownContextLength(llm)))
    const hubOn = prefs(config).hub
    // The answer style you chose (Settings), for the agent itself; a subagent reports as it always does.
    const style = this.sub ? '' : styleSection((config as { style?: unknown }).style)
    const promptFor = (nativeTools: boolean) => chat
      ? chatSystemPrompt({ native: nativeTools, skills, hub: hubOn, preferences: instructions.text }) + style
      : this.sub
        ? this.subPrompt(nativeTools, instructions.text, toolNames()) + (nativeTools ? '' : pluginSection + mcpPromptSection(mcpTools))
        : systemPrompt(mode, { native: nativeTools, instructions: instructions.text, skills, hub: hubOn, ...(subagents.length ? { subagents: subagentCatalog(subagents) } : {}) }) + (nativeTools ? '' : pluginSection + mcpPromptSection(mcpTools)) + (coordinator ? coordinatorSection(nativeTools) : '') + style
    /** A chat's tools; the same test refuses any other call the model makes up. */
    const chatAllows = (name: string) => CHAT_TOOLS.has(name) && (hubOn || !HUB_TOOLS.has(name))
    const nativeTools: ToolSchema[] = [...toolsFor(
      (name) => (name !== 'use_skill' || !!skills) && (hubOn || !HUB_TOOLS.has(name)) && (!planMode || PLAN_ALLOWED_TOOLS.has(name))
        && (!chat || chatAllows(name)) && this.subAllows(name),
      registryTools,
    ), ...mcpSchemas(mcpTools), ...(subagents.length ? [taskSchema(subagents)] : []), ...(coordinator ? threadSchemas(planMode) : [])]
    /** The names of the tools this run offers. */
    const toolNames = () => nativeTools.map((t) => t.name)
    this.emit('tool_mode', { native })

    const messages: Message[] = [
      { role: 'system', content: promptFor(native) },
      ...history,
      { role: 'user', content: userContent, ...(images.length ? { images } : {}) },
    ]

    this.emit('start', { instruction, cwd: workDir })
    let accumulatedTokens = 0
    const debugMode = !!config.debugMode
    // Small models sometimes repeat the exact same call forever (seen: read_file
    // on the same file 25 times in a row). Track identical consecutive calls.
    let lastCallKey = ''
    let repeats = 0
    // Responses that tried to call a tool but couldn't be read, in a row.
    let unreadable = 0

    for (let i = 0; i < (this.sub?.maxSteps ?? MAX_AGENT_ITERATIONS); i++) {
      if (this.aborted) {
        this.emitDone({ response: 'Task aborted by user.', aborted: true })
        return
      }

      // Flush any mid-task messages the user sent while the agent was running
      while (this.injectionQueue.length > 0) {
        const injection = this.injectionQueue.shift()!
        this.emit('injection', { message: injection })
        messages.push({ role: 'user', content: `[User message during task]: ${injection}` })
      }

      this.emit('thinking')
      let fullResponse = ''
      let iterTokens: number | undefined
      const iterStart = Date.now()

      const MAX_RETRIES = 3
      let lastErr: unknown
      let streamed = false
      let truncated = false
      let calls: NativeToolCall[] = []
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        if (this.aborted) break
        try {
          fullResponse = ''
          const result = await this.streamTimed(messages, llm, (token: string) => {
            fullResponse += token
          }, native ? nativeTools : undefined)
          fullResponse = result.response || fullResponse
          iterTokens = result.totalTokens
          truncated = !!result.truncated
          calls = result.toolCalls ?? []
          streamed = true
          break
        } catch (err) {
          lastErr = err
          if ((err as Error)?.name === 'ToolsNotSupportedError' && native) {
            // The server doesn't take tool definitions for this model: switch
            // to text mode for the rest of the session and try again at once.
            LLMRouter.markNoTools(llm)
            native = false
            messages[0] = { role: 'system', content: promptFor(false) }
            this.emit('tool_mode', { native: false })
            this.emit('notice', 'This model does not support native tool calling. Using text mode.')
            attempt--
            continue
          }
          // Stopped by the user, or the server went silent: retrying would
          // only make the wait longer.
          if (this.aborted || (err as Error)?.name === 'StreamStalledError') break
          if (attempt < MAX_RETRIES - 1) {
            // brief pause before retry, emit a token so UI shows we're retrying
            this.emit('token', `\n[Retrying after error: ${String(err).split('\n')[0]}]\n`)
            await new Promise(r => setTimeout(r, 1500 * (attempt + 1)))
          }
        }
      }
      if (!streamed) {
        if (this.aborted) {
          this.emitDone({ response: '', aborted: true })
          return
        }
        const msg = friendlyLLMError(lastErr, llm)
        this.emit('error', msg, classifyLLMError(lastErr))
        this.emitDone({ response: '' })
        return
      }

      if (iterTokens) accumulatedTokens += iterTokens
      if (debugMode) {
        this.emit('debug_info', { iteration: i + 1, tokens: iterTokens, elapsed: Date.now() - iterStart })
      }

      // Abort may have been triggered while streaming — check before acting on the response
      if (this.aborted) {
        this.emitDone({ response: '', aborted: true })
        return
      }

      // Native calls: one per turn. If the model sent several, only the first
      // goes into the history, so every call there has exactly one result.
      const call = calls[0]
      messages.push(call
        ? { role: 'assistant', content: fullResponse, tool_calls: [call] }
        : { role: 'assistant', content: fullResponse })
      // Feedback and results answer the call they belong to: a tool message
      // for a native call, a user message in text mode.
      const reply = (content: string) =>
        messages.push(call ? { role: 'tool', tool_call_id: call.id, content } : { role: 'user', content })

      const toolCall: ToolCall | null = call ? nativeToolCall(call) : parseToolCall(fullResponse)

      if (call && !toolCall) {
        // Arguments that are not valid JSON, even after repair.
        if (unreadable < MAX_UNREADABLE) {
          unreadable++
          this.emit('notice', truncated
            ? 'The answer hit the max-tokens limit. Asking the model to write it in smaller parts.'
            : 'The tool call came back with invalid arguments. Asking the model to send it again.')
          reply(truncated
            ? 'The call was cut off at the output token limit, so its arguments are incomplete and nothing was executed. Call it again with less content: for a long file, write_file the first part, then append_file the rest in further calls.'
            : 'The arguments of this call are not valid JSON, so nothing was executed. Call the tool again with valid arguments.')
          continue
        }
        this.emitDone({
          response: 'Stopped: the model could not produce a readable tool call. Try a smaller step, e.g. "create only index.html first".',
          tokenCount: accumulatedTokens || undefined,
        })
        return
      }

      if (!toolCall) {
        // A tool call that came back broken — or an answer cut off at the
        // token limit — is not the end of the task. Tell the model what went
        // wrong and let it try again instead of stopping without a word.
        if ((truncated || looksLikeToolCall(fullResponse)) && unreadable < MAX_UNREADABLE) {
          unreadable++
          this.emit('notice', truncated
            ? 'The answer hit the max-tokens limit. Asking the model to write it in smaller parts.'
            : 'The tool call came back as invalid JSON. Asking the model to send it again.')
          messages.push({
            role: 'user',
            content: truncated
              ? 'Your last response was cut off at the output token limit, so the tool call was incomplete and nothing happened. Send it again in smaller parts: for a long file, write_file the first part, then append_file the rest in further calls. Keep each call well under the limit.'
              : 'Your last tool call could not be read: it is not valid JSON (often a missing closing brace, or unescaped line breaks/quotes inside a string). Nothing was executed. Send exactly one tool call again as valid JSON: {"tool": "...", "arguments": {...}} — escape line breaks as \\n and quotes as \\" inside strings. For long file content, split it with write_file + append_file.',
          })
          continue
        }
        const clean = extractDoneSummary(fullResponse)
        this.emitDone({
          response: clean || (unreadable
            ? 'Stopped: the model could not produce a readable tool call. Try a smaller step, e.g. "create only index.html first".'
            : 'The model stopped without a final answer. Say "continue" (or "mach weiter") to let it go on.'),
          tokenCount: accumulatedTokens || undefined,
        })
        return
      }
      unreadable = 0

      const callKey = `${toolCall.tool}:${JSON.stringify(toolCall.arguments)}`
      repeats = callKey === lastCallKey ? repeats + 1 : 1
      lastCallKey = callKey
      if (repeats >= REPEAT_STOP) {
        this.emitDone({
          response: `Stopped: the model kept repeating the same step (${toolCall.tool} ${JSON.stringify(toolCall.arguments).slice(0, 80)}) without making progress. Try rephrasing the task${mode === 'plan' ? ', or switch to build mode (tab) to make changes' : ''}.`,
          tokenCount: accumulatedTokens || undefined,
        })
        return
      }
      if (repeats >= REPEAT_WARN) {
        reply(
          `You already called "${toolCall.tool}" with exactly these arguments ${repeats - 1} times and got the same result each time. Do not call it again — use the result you already have and take the next step${mode === 'plan' ? ' (in plan mode you cannot change files: write the plan, or tell the user to switch to build mode)' : ''}.`,
        )
        continue
      }

      // Plan mode may only observe. Reject anything that would change state and
      // feed the refusal back, so the model plans the change instead of making it.
      if (planMode && !PLAN_ALLOWED_TOOLS.has(toolCall.tool)) {
        const result: ToolResult = {
          success: false,
          output: '',
          error: `"${toolCall.tool}" is not available in plan mode (read-only).`,
        }
        this.emit('tool_call', { toolCall })
        this.emit('tool_result', { toolCall, result })
        reply(`Tool "${toolCall.tool}" was rejected: plan mode is read-only and cannot modify anything. Do not call it again. Keep investigating with the read-only tools, or write the final plan now and describe this change as one of its steps.`)
        continue
      }

      // A chat never reaches the disk: a call it was not offered is refused here,
      // whatever the model sent, and the model is told to answer without it.
      if (chat && !chatAllows(toolCall.tool)) {
        const result: ToolResult = { success: false, output: '', error: CHAT_REFUSAL }
        this.emit('tool_call', { toolCall })
        this.emit('tool_result', { toolCall, result })
        reply(`Tool "${toolCall.tool}" was rejected. ${CHAT_REFUSAL} Do not call it again: answer the user without it, and tell them to open the project in Code if they need file or shell work.`)
        continue
      }

      // A subagent calls only its own tools, and never starts another subagent.
      if (!this.subAllows(toolCall.tool)) {
        const error = toolCall.tool === TASK_TOOL ? 'A subagent cannot start another subagent.' : `Not available to the ${this.sub!.def.name} subagent.`
        const result: ToolResult = { success: false, output: '', error }
        this.emit('tool_call', { toolCall })
        this.emit('tool_result', { toolCall, result })
        reply(`Tool "${toolCall.tool}" was rejected: ${error} Do not call it again. Use only: ${toolNames().join(', ')}.`)
        continue
      }

      // Another agent's turn starts no language server in a folder you have not
      // trusted, not even one that uses no project code.
      if (delivered && LSP_SERVER_TOOLS.has(toolCall.tool) && !ConfigManager.getInstance().isTrusted(workDir)) {
        const result: ToolResult = { success: false, output: '', error: `Not run: another agent asked for it, ${UNTRUSTED_LSP}.` }
        this.emit('tool_call', { toolCall })
        this.emit('tool_result', { toolCall, result })
        reply(resultText(toolCall, result, !!call))
        continue
      }

      // Permission rules (security/permissionRules): a deny refuses the call here,
      // an ask always asks, an allow runs it without asking. Another agent's turn gets no allow.
      const ruled = permissionDecision(
        { tool: toolCall.tool, args: toolCall.arguments, workDir },
        {
          delivered,
          once: toolCall.tool === 'agent_start',
          dangerous: toolCall.tool === 'run_shell' && !CommandGuard.check(String(toolCall.arguments.command || '')).safe,
        },
      )
      if (ruled.kind === 'deny') {
        const inFile = ruled.source === 'project' ? ' in this project\'s .localcode/settings.json' : ''
        const result: ToolResult = { success: false, output: '', error: `Not run: denied by the permission rule ${ruled.rule}${inFile}.` }
        this.emit('tool_call', { toolCall })
        this.emit('tool_result', { toolCall, result })
        reply(resultText(toolCall, result, !!call))
        continue
      }

      // An agent_start for an unknown agent or folder fails before the human is
      // asked: the card only ever names a real agent and folder.
      let startReason = ''
      if (toolCall.tool === 'agent_start') {
        const checked = checkStart(workDir, toolCall.arguments)
        if ('error' in checked) {
          const result: ToolResult = { success: false, output: '', error: checked.error }
          this.emit('tool_call', { toolCall })
          this.emit('tool_result', { toolCall, result })
          reply(resultText(toolCall, result, !!call))
          continue
        }
        startReason = checked.reason
      }

      // Set when the card took only some of an edit's hunks: those are written instead.
      let partly: PartialWrite | undefined
      // Read-only tools: skip confirmation entirely — they have no side effects
      // (unless an ask rule names them).
      if (ruled.kind === 'ask' || !READ_ONLY_TOOLS.has(toolCall.tool)) {
        // Dangerous shell command? Ask the user explicitly with a warning before proceeding.
        let dangerous = false
        let dangerReason = ''
        if (toolCall.tool === 'run_shell') {
          const command = String(toolCall.arguments.command || '')
          const guard = CommandGuard.check(command)
          if (!guard.safe) {
            dangerous = true
            dangerReason = guard.reason ?? ''
          }
        }

        let diffPreview: DiffPreview | undefined
        // The file as the card shows it, and what the call would make of it.
        let edited: { shown: string; target: string } | undefined
        if (toolCall.tool === 'edit_file') {
          const filePath = String(toolCall.arguments.path || '')
          const oldStr = String(toolCall.arguments.old || '')
          const newStr = String(toolCall.arguments.new || '')
          try {
            const content = await readFile(resolve(workDir, filePath), 'utf-8')
            // Same tolerant matching the edit itself will use, so the preview
            // shows exactly what is about to change.
            const outcome = planEdit(content, oldStr, newStr)
            if (outcome.ok) {
              edited = { shown: content, target: outcome.plan.content }
              const { startLine, oldLines, newLines } = outcome.plan
              const allLines = content.split(/\r?\n/)
              const CONTEXT = 3
              diffPreview = {
                filePath,
                oldLines,
                newLines,
                startLine,
                contextBefore: allLines.slice(Math.max(0, startLine - 1 - CONTEXT), startLine - 1),
                contextAfter: allLines.slice(startLine - 1 + oldLines.length, startLine - 1 + oldLines.length + CONTEXT),
              }
            }
          } catch {}
        } else if (toolCall.tool === 'write_file') {
          const filePath = String(toolCall.arguments.path || '')
          const newContent = String(toolCall.arguments.content || '')
          try {
            const oldContent = await readFile(resolve(workDir, filePath), 'utf-8')
            edited = { shown: oldContent, target: newContent }
            // Show a simplified diff preview (first changed region)
            const oldLines = oldContent.split('\n')
            const newLines = newContent.split('\n')
            let start = 0
            while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++
            let oldEnd = oldLines.length - 1, newEnd = newLines.length - 1
            while (oldEnd > start && newEnd > start && oldLines[oldEnd] === newLines[newEnd]) { oldEnd--; newEnd-- }
            const CONTEXT = 3
            diffPreview = {
              filePath,
              oldLines: oldLines.slice(start, oldEnd + 1),
              newLines: newLines.slice(start, newEnd + 1),
              startLine: start + 1,
              contextBefore: oldLines.slice(Math.max(0, start - CONTEXT), start),
              contextAfter: newLines.slice(newEnd + 1, newEnd + 1 + CONTEXT),
            }
          } catch {}  // file doesn't exist yet → no preview needed
        }
        // Two hunks or more: the card may take some of them. Only hunks that
        // rebuild the call's result exactly are offered.
        let partial: { shown: string; hunks: Hunk[] } | undefined
        if (diffPreview && edited) {
          const hunks = computeHunks(edited.shown, edited.target)
          const whole = applyHunks(edited.shown, hunks, new Set(hunks.map((_, i) => i)))
          if (hunks.length >= 2 && whole.ok && whole.content === edited.target) {
            diffPreview.hunks = hunks
            partial = { shown: edited.shown, hunks }
          }
        }

        // Starting another agent asks every time: no trusted folder, no "always".
        // So does every step of a turn another agent asked for: a message is never the human's approval.
        // So does a call an ask rule names.
        const askEveryTime = toolCall.tool === 'agent_start' || delivered || ruled.kind === 'ask'
        // Skip confirmation for trusted paths (dangerous ops always require confirm)
        // and for an allow rule (one names a dangerous command only by writing it out).
        if (ruled.kind === 'allow' || (!dangerous && !askEveryTime)) {
          // For shell commands there is no file path — check workDir itself
          // Never a model-supplied path for these: only the folder the chat works in.
          const targetPath = WORKDIR_TOOLS.has(toolCall.tool)
            ? workDir
            : resolve(workDir, String(toolCall.arguments.path || toolCall.arguments.from || ''))
          // agent_send asks once per chat and target; a trusted folder counts as approval, too.
          const sendOk = toolCall.tool === 'agent_send' && sendApproved(this.owner, String(toolCall.arguments.id || ''))
          // A trusted folder does not cover MCP tools: they reach beyond it.
          if (ruled.kind === 'allow' || sendOk || (!isMcpTool(toolCall.tool) && ConfigManager.getInstance().isTrusted(targetPath))) {
            // auto-approved — skip dialog
            this.emit('tool_call', { toolCall })
            const result = await this.exec(toolCall, workDir)
            this.emit('tool_result', { toolCall, result })
            reply(resultText(toolCall, result, !!call))
            if (fullResponse.includes('DONE:')) {
              const summary = extractDoneSummary(fullResponse)
              if (summary) { this.emitDone({ response: summary, tokenCount: accumulatedTokens || undefined }); return }
            }
            continue
          }
        }

        const confirmReason = dangerous
          ? dangerReason
          : toolCall.tool === 'agent_send'
            ? `Send a message to ${await agentName(String(toolCall.arguments.id || ''))}`
            : toolCall.tool === 'agent_start'
              ? startReason
              : isMcpTool(toolCall.tool)
                ? mcpCallReason(toolCall.tool, toolCall.arguments, workDir)
                : toolCallReason(toolCall)
        // "Always allow <command>": a rule of the user's instead of trusting the folder.
        const rule = askEveryTime ? undefined : suggestRule(toolCall.tool, toolCall.arguments, dangerous)
        this.emit('confirm_required', { toolCall, reason: confirmReason, diffPreview, dangerous, ...(askEveryTime ? { once: true } : {}), ...(rule ? { rule } : {}) })
        const answer = await this.waitForConfirmation()
        const { timedOut, trustFolder, addRule } = answer
        let { confirmed } = answer
        // Some hunks rejected: only the others are written. A list that does not
        // fit the hunks shown, or rejects them all, writes nothing.
        let rejected: number[] = []
        if (confirmed && answer.reject?.length) {
          const valid = partial ? parseRejected(answer.reject, partial.hunks.length) : null
          if (!valid || valid.length === partial!.hunks.length) confirmed = false
          else rejected = valid
        }
        if (confirmed && rejected.length) partly = { ...partial!, rejected }
        if (confirmed && addRule && rule) addUserRule('allow', rule)
        // If user chose "trust folder", trust the whole working directory
        // so all subsequent operations (file writes AND shell commands) are auto-approved
        if (confirmed && trustFolder && !askEveryTime && !isMcpTool(toolCall.tool)) {
          ConfigManager.getInstance().trustPath(workDir)
        }
        // Allowed once in a delivered turn: the next send asks again.
        if (confirmed && toolCall.tool === 'agent_send' && !delivered) approveSend(this.owner, String(toolCall.arguments.id || ''))
        if (!confirmed) {
          const result: ToolResult = { success: false, output: '', error: timedOut ? 'Confirmation timed out' : 'Denied by user' }
          this.emit('tool_result', { toolCall, result })
          this.emitDone({
            response: timedOut
              ? 'No response in 30 seconds. Task stopped.'
              : dangerous
                ? 'Task stopped: dangerous command denied.'
                : 'Task stopped: action denied by user.',
            aborted: true,
          })
          return
        }
      }

      this.emit('tool_call', { toolCall })
      const toolStart = Date.now()
      const result = await this.exec(toolCall, workDir, partly)
      if (debugMode) {
        this.emit('debug_info', { tool: toolCall.tool, elapsed: Date.now() - toolStart, success: result.success })
      }
      this.emit('tool_result', { toolCall, result })

      // Never put images into tool-result messages — llama.cpp only supports vision
      // tokens in the first user message; images in later turns crash the tokenizer.
      reply(resultText(toolCall, result, !!call))

      // A step of the subagent was denied: the task stops here, as after a denied step of its own.
      if (this.subStop) {
        const stop = this.subStop
        this.subStop = null
        this.emitDone(stop)
        return
      }

      if (fullResponse.includes('DONE:')) {
        const summary = extractDoneSummary(fullResponse)
        if (summary) { this.emitDone({ response: summary, tokenCount: accumulatedTokens || undefined }); return }
      }
    }

    this.limitHit = true
    this.emitDone({ response: 'Reached maximum iteration limit.', tokenCount: accumulatedTokens || undefined })
  }

  // ── Generation stats ──────────────────────────────────────────────────────
  // Tokens generated and the time spent generating them (first token to end
  // of each completion), summed over the task — gives an honest tokens/s.
  private genTokens = 0
  private genMs = 0
  /** Prompt tokens the server read over the task, as it counted them (0: it never said). */
  private readTokens = 0
  /** The request in flight — aborted together with the task. */
  private requestCtl: AbortController | null = null

  /**
   * Stream one completion: forwards tokens to the UI, measures generation
   * speed, and reports how much of the context window the request used.
   */
  private async streamTimed(
    messages: Message[],
    llm: import('../shared/types').LLMConfig,
    onToken: (token: string) => void,
    tools?: ToolSchema[],
  ): Promise<import('../shared/types').StreamResult> {
    let first = 0
    let pieces = 0
    this.requestCtl = new AbortController()
    const result = await LLMRouter.stream(messages, llm, (token: string) => {
      if (!first) first = Date.now()
      pieces++
      this.emit('token', token)
      onToken(token)
    }, this.requestCtl.signal, tools, (text: string) => {
      // A native call being written: the UI sees it like a text-mode call
      // ({"tool": …}) and shows "Writing index.html… 3.2k chars".
      if (!first) first = Date.now()
      pieces++
      this.emit('token', text)
    })
    if (first) {
      this.genMs += Date.now() - first
      // Servers report generated tokens; the number of streamed pieces is a
      // close stand-in when they don't.
      this.genTokens += result.completionTokens ?? pieces
    }
    if (result.totalTokens) {
      this.readTokens += Math.max(0, result.totalTokens - (result.completionTokens ?? 0))
      this.emit('usage', { contextTokens: result.totalTokens })
    }
    return result
  }

  private emitDone(payload: { response: string; aborted?: boolean; tokenCount?: number }): void {
    const tokensPerSec = this.genMs > 250 ? this.genTokens / (this.genMs / 1000) : undefined
    // Tokens the model wrote for this task — the prompt resent each round is
    // not counted (the sidebar shows the context in use).
    const tokenCount = this.genTokens || undefined
    // Sent by run() once the stop hooks are through.
    // What /usage counts later: the prompt tokens read and the model that ran (agent's own data, kept locally).
    const inputTokens = this.readTokens || undefined
    const model = this.runLlm?.model || undefined
    this.finalDone = { ...payload, tokenCount, tokensPerSec, ...(inputTokens ? { inputTokens } : {}), ...(model ? { model } : {}) }
  }

  /** A tool, between the user's preToolUse and postToolUse hooks. */
  private async exec(toolCall: ToolCall, workDir: string, partly?: PartialWrite): Promise<ToolResult> {
    const scope = this.hookScope ?? { cwd: workDir, delivered: false, signal: this.toolCtl.signal, notice: (t: string) => this.emit('notice', t) }
    const blocked = await hooks.preToolUse(toolCall, scope)
    if (blocked) return { success: false, output: '', error: blocked }
    const result = await this.runTool(toolCall, workDir, partly)
    // What a file tool left, so /rewind can tell later changes by someone else from its own.
    checkpoints.settle(this.owner)
    return hooks.postToolUse(toolCall, result, scope)
  }

  private async runTool(toolCall: ToolCall, workDir: string, partly?: PartialWrite): Promise<ToolResult> {
    // Only the hunks the card took, of the version it showed.
    if (partly) {
      return writeHunksTool(String(toolCall.arguments.path || ''), partly.shown, partly.hunks, partly.rejected, workDir, this.owner)
    }
    if (toolCall.tool === TASK_TOOL && !this.sub && this.toolPolicy !== 'web') return this.runSubagent(toolCall, workDir)
    // Threads are the coordinator's own: a subagent never reaches them.
    if (THREAD_TOOLS.has(toolCall.tool) && this.sub) return { success: false, output: '', error: `Not available to the ${this.sub.def.name} subagent.` }
    // A chat loads the user's skills only, never those of the folder it runs in.
    if (this.toolPolicy === 'web' && toolCall.tool === 'use_skill') {
      const r = activateSkill(String(toolCall.arguments.name || ''), null)
      return r.ok ? { success: true, output: r.text } : { success: false, output: '', error: r.error }
    }
    return executeTool(toolCall, workDir, this.outputFor(toolCall), this.owner, this.toolCtl.signal)
  }

  /** Live output of a running tool, for the UI. */
  private outputFor(toolCall: ToolCall): (chunk: string) => void {
    return (chunk: string) => this.emit('tool_output', { toolCall, chunk })
  }

  // ── Subagents (agent/subagents.ts) ──────────────────────────────────────────

  /** Whether this run may call `tool`: always, unless it is a subagent. */
  private subAllows(tool: string): boolean {
    return !this.sub || subagentAllows(this.sub.def, tool)
  }

  /** A subagent's system prompt, its tools named. */
  private subPrompt(native: boolean, instructions: string, tools: string[]): string {
    const def = this.sub!.def
    const readOnly = def.tools !== 'all' && [...def.tools].every((t) => EXPLORE_TOOLS.has(t))
    return subagentSystemPrompt({ name: def.name, tools, readOnly, native, instructions, own: def.prompt })
  }

  /**
   * The task tool: runs a subagent with a fresh context and returns its report.
   * Its steps reach the UI as 'subagent' events, its permission cards as this
   * runtime's own 'confirm_required' (marked with `subagent` and `parent`).
   */
  private async runSubagent(call: ToolCall, workDir: string): Promise<ToolResult> {
    const fail = (error: string): ToolResult => ({ success: false, output: '', error })
    if (this.child) return fail('A subagent is already running. Wait for its report.')
    const defs = availableSubagents(workDir)
    const name = String(call.arguments.agent ?? '').trim().toLowerCase() || 'explore'
    const def = defs.find((d) => d.name === name)
    if (!def) return fail(`There is no subagent "${name}". Available: ${defs.map((d) => d.name).join(', ')}.`)
    const prompt = String(call.arguments.prompt ?? '').trim()
    if (!prompt) return fail('The prompt is empty: say what the subagent should find or do, and what to report.')

    const base = this.runLlm ?? LLMRouter.forMode(ConfigManager.getInstance().get().llm, this.runMode)
    const llm = await this.subagentModel(def, base)
    if (this.aborted) return fail('Stopped.')
    const child = new AgentRuntime({ toolPolicy: this.toolPolicy, sub: { def, llm, maxSteps: subagentLimits.maxSteps } })
    const send = (e: Record<string, unknown>) => this.emit('subagent', { parent: call, agent: def.name, ...e })
    let steps = 0
    let error = ''
    child.on('tool_call', ({ toolCall }: { toolCall: ToolCall }) => { steps++; send({ kind: 'tool_call', toolCall }) })
    child.on('tool_output', ({ toolCall, chunk }: { toolCall: ToolCall; chunk: string }) => send({ kind: 'tool_output', toolCall, chunk }))
    child.on('tool_result', ({ toolCall, result }: { toolCall: ToolCall; result: ToolResult }) => send({ kind: 'tool_result', toolCall, result }))
    child.on('notice', (text: string) => send({ kind: 'notice', text }))
    child.on('error', (message: string) => { error = message })
    // Its cards are asked here, in the same chat, marked as the subagent's.
    child.on('confirm_required', (ask: Record<string, unknown>) => this.emit('confirm_required', { ...ask, subagent: def.name, parent: call }))

    this.child = child
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.abort() }, subagentLimits.timeoutMs)
    let done: { response?: string; aborted?: boolean } | null
    try {
      done = await child.runAsSubagent(prompt, workDir, this.runMode, this.owner, this.runDelivered, this.hookScope)
    } catch (err) {
      done = null
      error = String(err)
    } finally {
      clearTimeout(timer)
      this.child = null
    }

    const did = `${steps} ${steps === 1 ? 'step' : 'steps'}`
    if (this.aborted) return fail('Stopped.')
    if (timedOut) return fail(`The subagent ran out of time (${Math.round(subagentLimits.timeoutMs / 60_000)} min) after ${did}. Give it a narrower task.`)
    if (done?.aborted) {
      // One of its steps was denied: the whole task stops, as after a denied step of the agent's own.
      this.subStop = { response: String(done.response || 'Task stopped: action denied by user.'), aborted: true }
      return fail(this.subStop.response)
    }
    if (child.limitHit) return fail(`The subagent used all its ${subagentLimits.maxSteps} steps without a report. Give it a narrower task.`)
    const report = clipReport(String(done?.response ?? ''))
    if (!report) return fail(error || 'The subagent stopped without a report.')
    return { success: true, output: report }
  }

  /** A subagent's model: the one its definition names when the server has it, else the chat's. */
  private async subagentModel(def: SubagentDef, base: LLMConfig): Promise<LLMConfig> {
    if (!def.model || def.model === base.model) return base
    try {
      const models = await Promise.race([
        LLMRouter.listModels(base),
        new Promise<string[]>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000).unref?.()),
      ])
      if (models.includes(def.model)) return { ...base, model: def.model }
    } catch {}
    this.emit('notice', `The ${def.name} subagent's model ${def.model} is not available, so it uses ${base.model}.`)
    return base
  }

  /** Runs this runtime as a subagent: no turn hooks, no history; its tool hooks are the turn's. */
  private async runAsSubagent(prompt: string, cwd: string, mode: AgentMode, owner: string | undefined, delivered: boolean, scope: hooks.HookScope | null):
    Promise<{ response?: string; aborted?: boolean } | null> {
    this.aborted = false
    this.toolCtl = new AbortController()
    this.finalDone = null
    this.hookContext = ''
    this.hookScope = scope ? { ...scope, signal: this.toolCtl.signal } : null
    await this.runTask(prompt, cwd, [], mode, [], owner, { delivered })
    return this.finalDone as { response?: string; aborted?: boolean } | null
  }

  /**
   * Starts this folder's MCP servers and returns their tools. A project's own
   * server asks once first (allow or deny only); another agent's turn never
   * says yes for the user, so it only gets servers allowed before.
   */
  private async mcpTools(workDir: string, delivered: boolean): Promise<OfferedTool[]> {
    if (!delivered) {
      for (const server of mcp.pendingApprovals(workDir)) {
        if (this.aborted) return []
        const toolCall: ToolCall = { tool: MCP_APPROVAL_TOOL, arguments: { server: server.name, target: describeServer(server.config!) } }
        this.emit('confirm_required', { toolCall, reason: approvalReason(server), once: true })
        const { confirmed } = await this.waitForConfirmation()
        // Stopped while the card was up: no answer, so it asks again next time.
        if (this.aborted) return []
        if (confirmed) mcp.approve(server)
        else mcp.deny(server)
        const result: ToolResult = confirmed
          ? { success: true, output: `Starting the MCP server ${server.name}.` }
          : { success: false, output: '', error: `Not started. /mcp on ${server.name} starts it later.` }
        this.emit('tool_result', { toolCall, result })
      }
    }
    if (this.aborted) return []
    mcp.ensure(workDir)
    await mcp.ready(workDir, READY_WAIT_MS, this.toolCtl.signal)
    for (const note of mcp.notices(workDir)) this.emit('notice', note)
    return mcp.tools(workDir).tools
  }

  private waitForConfirmation(): Promise<{ confirmed: boolean; timedOut: boolean; trustFolder: boolean; addRule: boolean; reject?: number[] }> {
    return new Promise((resolve) => {
      this.confirmResolve = ({ ok, trust, rule, reject }) => resolve({ confirmed: ok, timedOut: false, trustFolder: trust, addRule: rule === true, reject })
    })
  }
}

/** The LLM settings with the chat's own thinking setting, when it has one. */
function withThinking(llm: LLMConfig, thinking: RunOptions['thinking']): LLMConfig {
  return thinking ? { ...llm, thinking } : llm
}

/** Use the native tool API for this model? (config llm.toolMode, default auto) */
async function wantsNativeTools(llm: LLMConfig): Promise<boolean> {
  const mode = llm.toolMode ?? 'auto'
  if (mode === 'text') return false
  if (mode === 'native') return true
  return LLMRouter.supportsTools(llm)
}

/** A native call as a ToolCall; null if its arguments can't be read even after repair. */
function nativeToolCall(call: NativeToolCall): ToolCall | null {
  const raw = (call.arguments || '').trim() || '{}'
  try {
    const args = JSON.parse(raw)
    if (args && typeof args === 'object' && !Array.isArray(args)) return { tool: call.name, arguments: args }
  } catch {}
  // Same repair as text mode: missing closing braces, raw line breaks.
  const repaired = parseToolCall(`{"tool": ${JSON.stringify(call.name)}, "arguments": ${raw}`)
  return repaired && repaired.tool === call.name ? repaired : null
}

/** What the model gets back from a tool. */
function resultText(tc: ToolCall, result: ToolResult, native: boolean): string {
  if (native) {
    return result.success
      ? result.output || '(no output)'
      : `Error: ${result.error || 'Unknown error'}\n\nTry a different approach and continue the task.`
  }
  return result.success
    ? `Tool "${tc.tool}" result:\n${result.output}`
    : `Tool "${tc.tool}" failed with error:\n${result.error || 'Unknown error'}\n\nTry a different approach and continue the task.`
}

function toolCallReason(tc: ToolCall): string {
  const a = tc.arguments
  switch (tc.tool) {
    case 'run_shell':     return `${a.background === true || a.background === 'true' ? 'Shell, in the background' : 'Shell'}: ${String(a.command || '')}`
    case 'read_file':     return `Read file: ${String(a.path || '')}`
    case 'write_file':    return `Write file: ${String(a.path || '')}`
    case 'append_file':   return `Append to file: ${String(a.path || '')}`
    case 'edit_file':     return `Edit file: ${String(a.path || '')}`
    case 'delete_file':   return `Delete: ${String(a.path || '')}`
    case 'move_file':     return `Move: ${String(a.from || '')} → ${String(a.to || '')}`
    case 'copy_file':     return `Copy: ${String(a.from || '')} → ${String(a.to || '')}`
    case 'create_dir':    return `Create directory: ${String(a.path || '')}`
    case 'list_files':    return `List files: ${String(a.path || '.')}`
    case 'find_files':    return `Find files: "${String(a.pattern || '')}" in ${String(a.path || '.')}`
    case 'search_files':  return `Search "${String(a.pattern || '')}" in ${String(a.path || '.')}`
    case 'git_status':    return 'git status'
    case 'git_diff':      return 'git diff'
    case 'git_log':       return `git log (last ${String(a.limit || 20)})`
    case 'git_commit':    return `git commit: ${String(a.message || '')}`
    case 'git_branch':    return `git branch ${String(a.action || 'list')}${a.name ? ` ${String(a.name)}` : ''}`
    case 'git_stash':     return `git stash ${String(a.action || 'push')}${a.message ? ` "${String(a.message)}"` : ''}`
    case 'run_tests':     return 'Run tests'
    case 'web_search':    return `Search the web: ${String(a.query || '')}`
    case 'web_fetch':     return `Fetch URL: ${String(a.url || '')}`
    case 'http_request':  return `${String(a.method || 'GET')} ${String(a.url || '')}`
    case 'lsp_check':     return `LSP check: ${String(a.path || '.')}`
    default:              return tc.tool
  }
}

function extractDoneSummary(text: string): string {
  let s = text
  // Strip thinking blocks first (provider may omit opening tag, keep closing tag)
  s = s.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '')
  if (s.includes('</thinking>')) s = s.replace(/^[\s\S]*<\/thinking>\s*/i, '')
  if (s.includes('</think>')) s = s.replace(/^[\s\S]*<\/think>\s*/i, '')
  s = s.replace(/```json[\s\S]*?```/gi, '')
  s = s.replace(/\{[\s\S]*?"tool"\s*:[\s\S]*?"arguments"\s*:[\s\S]*?\}/g, '')
  // If there's text before DONE:, keep only that (model repeated itself after DONE:)
  const beforeDone = s.match(/^([\s\S]+?)\s*DONE:\s*(?:<[^>]*>)?/i)
  if (beforeDone && beforeDone[1].trim()) return beforeDone[1].trim()
  // Otherwise extract what's after DONE:
  const afterDone = s.match(/DONE:\s*(?:<([^>]*)>|([\s\S]*))/)
  if (afterDone) s = (afterDone[1] || afterDone[2] || '').trim()
  return s.trim()
}

export function classifyLLMError(err: unknown): 'provider_unreachable' | 'model_not_found' | 'stream_stalled' | undefined {
  if ((err as Error)?.name === 'StreamStalledError') return 'stream_stalled'
  const low = String(err).toLowerCase()
  if (low.includes('fetch failed') || low.includes('econnrefused') || low.includes('econnreset') || low.includes('network')) return 'provider_unreachable'
  if ((low.includes('model') && (low.includes('not found') || low.includes('does not exist'))) || low.includes('404')) return 'model_not_found'
  return undefined
}

function friendlyLLMError(err: unknown, cfg: { provider: string; baseURL?: string; model: string }): string {
  if ((err as Error)?.name === 'StreamStalledError') return (err as Error).message
  const raw = String(err)
  const low = raw.toLowerCase()

  if (low.includes('fetch failed') || low.includes('econnrefused') || low.includes('econnreset') || low.includes('network')) {
    if (cfg.provider === 'ollama') {
      return [
        'Ollama is not reachable.',
        '',
        '  • Start Ollama:  ollama serve',
        '  • Pull model:    ollama pull ' + cfg.model,
        '  • URL:           ' + (cfg.baseURL || 'http://localhost:11434'),
        '',
        '  Switch provider: /config provider lmstudio',
      ].join('\n')
    }
    if (cfg.provider === 'lmstudio') {
      return [
        'LM Studio is not reachable.',
        '',
        '  • Open LM Studio and start a Local Server',
        '  • URL:  ' + (cfg.baseURL || 'http://localhost:1234/v1'),
        '',
        '  Change URL: /config url http://localhost:1234/v1',
      ].join('\n')
    }
    if (cfg.provider === 'openai-compatible') return unreachableHelp(cfg)
    return [
      `Connection failed (${cfg.provider}).`,
      '  Check URL: /config url <url>',
    ].join('\n')
  }

  if ((low.includes('model') && (low.includes('not found') || low.includes('does not exist'))) || low.includes('404')) {
    return [
      `Model "${cfg.model}" not found.`,
      '',
      '  • Switch model:  /config model <name>',
      '  • List models:   /models',
    ].join('\n')
  }

  // An Error's own text: String(err) would add "Error: ", and the screens label it as an error already.
  return err instanceof Error && err.message ? err.message : raw
}

export interface DiffPreview {
  filePath: string
  oldLines: string[]
  newLines: string[]
  startLine: number
  contextBefore: string[]
  contextAfter: string[]
  /** The change in hunks, when it has two or more: the card may reject some (confirm's rejectHunks). */
  hunks?: Hunk[]
}

/** An edit the card took only partly: its hunks, the file they were shown for, and the rejected ones. */
interface PartialWrite { shown: string; hunks: Hunk[]; rejected: number[] }

/** What makes a runtime a subagent. */
export interface SubRun {
  def: SubagentDef
  /** The model it runs on. */
  llm: LLMConfig
  /** Model replies it gets before it has to stop. */
  maxSteps: number
}

/**
 * A step of a running subagent, sent by the runtime that started it ('subagent').
 * `parent` is the task call it belongs to.
 */
export type SubagentEvent = { parent: ToolCall; agent: string } & (
  | { kind: 'tool_call'; toolCall: ToolCall }
  | { kind: 'tool_output'; toolCall: ToolCall; chunk: string }
  | { kind: 'tool_result'; toolCall: ToolCall; result: ToolResult }
  | { kind: 'notice'; text: string }
)
