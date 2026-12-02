import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { sep, basename } from "path";
import { exec } from "child_process";
import { Box, Text, useApp, useInput, useStdout, measureElement, DOMElement } from "ink";
import { Footer } from "./components/Footer";
import { Working } from "./components/Working";
import { QueuedMessages, queuedRows } from "./components/QueuedMessages";
import { GoalLine, goalRows } from "./components/GoalLine";
import { ThreadsLine, threadsRows } from "./components/ThreadsLine";
import { VoiceLine, voiceRows } from "./components/VoiceLine";
import { terminalVoice, type VoiceView } from "./hooks/voiceCommand";
import { joinText } from "./voice/transcribe";
import { DiffView } from "./components/DiffView";
import { HunkList, hunkListRows } from "./components/HunkList";
import { ConnectPopup } from "./components/ConnectPopup";
import { ModelPicker } from "./components/ModelPicker";
import { RewindPicker } from "./components/RewindPicker";
import { BtwCard } from "./components/BtwCard";
import { tuiSideContext, useBtw } from "./hooks/useBtw";
import { modelAsker } from "./core/btw";
import { FilePicker } from "./components/FilePicker";
import { InfoPopup, INFO_FRAME_ROWS } from "./components/InfoPopup";
import { CommandPicker, PICKER_ROWS } from "./components/CommandPicker";
import { FindBar } from "./components/FindBar";
import { findKey, findMatches, findStart, hitRow, offsetFor, stepMatch, type FindAction, type FindMark, type FindState } from "./shared/transcriptFind";
import { argCompletion, ARG_ITEMS_MAX, type ArgSources } from "./shared/argComplete";
import { BUILTIN_THEMES, BUILTIN_HINT, themeFiles } from "./shared/themes";
import { MCP_TEMPLATES } from "./mcp/templates";
import { KNOWN_SERVERS } from "./lsp/installer";
import { CommandPalette, PaletteItem } from "./components/CommandPalette";
import { HelpOverlay } from "./components/HelpOverlay";
import { Logo, Tip, LOGO_WIDTH, LOGO_HEIGHT } from "./components/Logo";
import { HistoryItem, estimateHeight, transcriptItems, RowAction, TranscriptItem } from "./components/HistoryItem";
import { SettingsPanel } from "./components/SettingsPanel";
import { Fieldset } from "./components/Fieldset";
import { PromptEditor, promptEditorRows } from "./components/PromptEditor";
import { Sidebar } from "./components/Sidebar";
import { AgentRuntime } from "./agent/AgentRuntime";
import { ConfigManager } from "./config/ConfigManager";
import { LLMRouter, providerLabel } from "./llm/LLMRouter";
import { AgentMessage, ToolCall, Attachment } from "./shared/types";
import { BUILTIN_COMMANDS } from "./shared/constants";
import { enabledSkills, reservedCommands } from "./skills/skills";
import { usableCommands } from "./skills/customCommands";
import { checkForUpdate, UpdateInfo } from "./shared/updateChecker";
import { getAppVersion } from "./shared/version";
import { parseThinking, getSuggestion, getItemWindow, truncEnd, formatTokens, answerText } from "./shared/utils";
import { editKey, EditorState } from "./shared/lineEditor";
import { loadAttachment, listCwdFiles } from "./shared/attachments";
import { theme, modeColors, ICON, Mode, THREAD_BORDER } from "./shared/theme";
import { resolveUiMode, footerHints, Hint, cardKey, keyRepeat } from "./shared/keymap";
import { HitClip, refreshHover, setPanes, useHitbox, pointerLeave } from "./shared/mouse";
import { animationsOn, setAnimations, useColorTween, mix, useTween } from "./shared/anim";
import { copyToClipboard } from "./shared/clipboard";
import { prefs } from "./shared/settings";
import { BELL, TurnBell } from "./shared/bell";
import { discordPresence } from "./discord/DiscordPresence";
import { lspInstallEvents, serverLabel } from "./lsp/installer";
import { globalCommandRegistry } from "./plugins/registry.js";
import { useSlashCommands, conversationFrom, type QueuedTask } from "./hooks/useSlashCommands";
import { Presence } from "./hub/presence";
import { loadInstructions } from "./agent/projectInstructions";
import { ruleLabel } from "./security/permissionRules";
import { isMcpTool, mcp } from "./mcp/manager";
import { HistorySearch } from "./components/HistorySearch";
import { StatusLine } from "./components/StatusLine";
import { statusLineConfig } from "./shared/statusLine";
import { vimKey, vimStart, VimState } from "./shared/vim";
import { readClipboardImage, clipboardAttachment } from "./shared/clipboardImage";
import { jobs } from "./agent/tools/background";
import { chatThinking, thinkingChoices, THINKING_SETTINGS, type ThinkingSetting, type ThinkingSupport } from "./llm/thinking";
import { cycleThinking, thinkingStatus } from "./hooks/thinkCommand";

/** Trusting the folder does not cover an MCP server's tool: its card offers no "t". */
const offersTrust = (c: { dangerous?: boolean; once?: boolean; toolCall: ToolCall }) => !c.dangerous && !c.once && !isMcpTool(c.toolCall.tool);

/**
 * What a card's "a always allow ..." names (the command, or the tool), cut to fit its one footer row
 * next to the other keys; null when it does not fit at all (the key still works).
 */
function ruleHint(c: ConfirmRequest, width: number): string | null {
  if (!c.rule || c.once || c.answer) return null;
  const name = c.rule === c.toolCall.tool && isMcpTool(c.rule) ? "this tool" : ruleLabel(c.rule);
  const others = `y allow   ${offersTrust(c) ? "t trust this folder   " : ""}n deny`;
  // The frame shows its footer only with 6 columns to spare.
  const room = Math.min(28, width - 6 - others.length - "a always allow    ".length);
  if (room < Math.min(8, name.length)) return null;
  return name.length > room ? `${name.slice(0, room - 1)}…` : name;
}

type AgentStatus = "idle" | "running" | "thinking" | "error";
interface ConfirmRequest {
  toolCall: ToolCall;
  reason: string;
  diffPreview?: import("./agent/AgentRuntime").DiffPreview;
  dangerous?: boolean;
  /** Only allow and deny: no "trust this folder". */
  once?: boolean;
  /** An allow rule the card offers ("a always allow npm test"). */
  rule?: string;
  /** A foreign agent's request: answered here, not by the running turn. */
  answer?: (allowed: boolean) => void;
  /** A subagent's step asks (agent/subagents.ts): its name. */
  subagent?: string;
}
interface AppProps {
  initialCommand?: string;
  cwd: string;
  /** Start by picking up the last session in this folder (--continue). */
  resume?: boolean;
  /**
   * Mouse events from the fullscreen input proxy: 'wheel' steps (-1 up, +1
   * down) and 'copied' with the text a drag selected.
   */
  wheel?: import("events").EventEmitter;
  /** Turn mouse reporting on or off (settings: interface → mouse). */
  setMouse?: (on: boolean) => void;
  onStatusChange?: (status: string, cwd: string) => void;
}

/** The session sidebar appears from this terminal width on. */
const SIDEBAR_MIN_COLS = 120;
const SIDEBAR_WIDTH = 38;
/** PgUp / PgDn scroll this many rows. */
const SCROLL_PAGE = 15;
const ROWS_CONFIRM_CHROME = 4; // frame top/bottom + reason row + gap
const ROWS_DIFF_HEADER = 1;
const TOOL_OUTPUT_POPUP_LINES = 200;
/** Preferred width of the centred prompt on the start screen. */
const SPLASH_PANEL_WIDTH = 72;
/** Lines of a running command's output shown live. */
const LIVE_OUTPUT_LINES = 8;
/** From this share of the context window on, the UI suggests /compact. */
const CONTEXT_WARN = 0.8;
/** Two esc presses this close together on an empty prompt open /rewind. */
const ESC_TWICE_MS = 500;
/** Prompt frame chrome: border + padding + the "▍ " mode marker. */
const PROMPT_CHROME_COLS = 6;

// ── App ───────────────────────────────────────────────────────────────────────
//
// Fullscreen: the transcript fills the screen and scrolls inside the app, the
// prompt sits at the bottom, and wide terminals get a session sidebar on the
// right. Before the first message a centred start screen shows the logo and
// the prompt. The app is the only keyboard listener for the prompt — text
// editing is done by shared/lineEditor.
export const App: React.FC<AppProps> = ({
  initialCommand,
  cwd: startCwd,
  resume,
  wheel,
  setMouse,
  onStatusChange,
}) => {
  const { exit } = useApp();
  // The folder the agent works in: /worktree moves it to a branch of its own and back.
  const [cwd, setCwd] = useState(startCwd);
  const { stdout } = useStdout();
  const cm = ConfigManager.getInstance();

  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [agentStatus, setAgentStatus] = useState<AgentStatus>("idle");
  const [currentTokens, setCurrentTokens] = useState("");
  const [tokenCount, setTokenCount] = useState(0);
  const [history, setHistory] = useState<string[]>(() => cm.getHistory());
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  // When the card on screen was first drawn, and the last key: y, t and n wait
  // a moment after a card opens and ignore a held key (shared/keymap.ts).
  const cardShownRef = useRef<{ card: ConfirmRequest | null; at: number }>({ card: null, at: 0 });
  if (cardShownRef.current.card !== confirm) cardShownRef.current = { card: confirm, at: Date.now() };
  // A change in several hunks: which ones the card takes, and the focused one. A new card takes them all.
  const cardHunks = confirm?.diffPreview?.hunks;
  const [hunkPickState, setHunkPick] = useState<{ card: ConfirmRequest | null; on: boolean[]; focus: number }>({ card: null, on: [], focus: 0 });
  const hunkPick = hunkPickState.card === confirm
    ? hunkPickState
    : { card: confirm, on: (cardHunks ?? []).map(() => true), focus: 0 };
  const lastKeyRef = useRef({ ch: "", at: 0 });
  // Text and cursor are ONE state: Ink re-renders synchronously after every
  // single state change here, so two separate states would briefly show (and
  // hand the next key) new text with the old cursor.
  const [editor, setEditorState] = useState<EditorState>({ value: "", cursor: 0 });
  const inputValue = editor.value;
  const cursor = Math.min(editor.cursor, editor.value.length);
  /**
   * The prompt as of the latest keypress. Ink re-registers the key handler
   * only after a re-render, so keys arriving in quick succession (held ←,
   * fast typing, text + Enter) would otherwise each see the same stale text.
   * Edits read and write this ref first.
   */
  const editorRef = useRef<EditorState>(editor);
  editorRef.current = { value: inputValue, cursor };
  const [histIndex, setHistIndex] = useState(-1);
  const [pickerIdx, setPickerIdx] = useState(0);

  const [connectPopup, setConnectPopup] = useState(false);
  const [modelPicker, setModelPicker] = useState(false);
  const [modelList, setModelList] = useState<string[]>([]);
  const [modelLoading, setModelLoading] = useState(false);
  const [filePicker, setFilePicker] = useState(false);
  const [fileList, setFileList] = useState<string[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** ctrl+r: search your earlier prompts. */
  const [historySearch, setHistorySearch] = useState(false);
  /** ctrl+f (or /find): finding text in this chat; null while closed. The ref sees keys that come faster than renders. */
  const [find, setFindState] = useState<FindState | null>(null);
  const findRef = useRef<FindState | null>(find);
  findRef.current = find;
  const setFind = (v: FindState | null) => {
    findRef.current = v;
    setFindState(v);
  };
  /** The prompt the arrow keys last moved the / menu for: only then does enter take a candidate for an empty argument. */
  const [pickerMovedFor, setPickerMovedFor] = useState<string | null>(null);
  /** The models the server offers, for /model <tab>; asked when that is typed, once per model server. */
  const [argModels, setArgModels] = useState<{ key: string; list: string[] }>({ key: "", list: [] });
  /** Vim keys in the prompt (setting "vim mode"): normal or insert, and what u undoes. */
  const [vim, setVimState] = useState<VimState>(vimStart);
  const vimRef = useRef<VimState>(vim);
  const setVim = (v: VimState) => {
    vimRef.current = v;
    setVimState(v);
  };
  /** Images pasted from the clipboard so far, for their names (clipboard-1.png …). */
  const pastedImagesRef = useRef(0);
  /** /rewind (or esc esc): your messages, to go back to one. */
  const [rewindOpen, setRewindOpen] = useState(false);
  /** The last esc on an empty prompt, so a second one soon after opens /rewind. */
  const lastEscRef = useRef(0);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [mode, setMode] = useState<Mode>(() =>
    cm.get().debugMode ? "debug" : "build"
  );
  /** This chat's thinking setting (undefined: the default in the settings), and what the model takes. */
  const [thinkingOwn, setThinkingOwn] = useState<ThinkingSetting | undefined>(undefined);
  const [thinkSupport, setThinkSupport] = useState<ThinkingSupport | null>(null);
  const thinkingRef = useRef({ own: thinkingOwn, support: thinkSupport });
  thinkingRef.current = { own: thinkingOwn, support: thinkSupport };
  const [pluginCmds, setPluginCmds] = useState<
    Array<{ cmd: string; description: string }>
  >([]);
  const [convHistory, setConvHistory] = useState<
    import("./shared/types").Message[]
  >([]);
  const [infoPopup, setInfoPopup] = useState<{
    title: string;
    content: string;
  } | null>(null);
  const [infoScroll, setInfoScroll] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** "copied 120 characters" under the prompt, fading out. */
  const [flash, setFlash] = useState<{ id: number; text: string } | null>(null);
  /** Bumped when /settings changes something the screen shows. */
  const [, setConfigVersion] = useState(0);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  /** Rows the transcript is scrolled up from the bottom (0 = following). */
  const [scrollOffset, setScrollOffset] = useState(0);
  /** Tokens the last request used, and the model's context window. */
  const [contextTokens, setContextTokens] = useState(0);
  const [contextLimit, setContextLimit] = useState<number | null>(null);
  // Commands the agent left running in the background (agent/tools/background.ts), for the footer and sidebar.
  const [background, setBackground] = useState(() => jobs.runningCount());
  useEffect(() => {
    const changed = () => setBackground(jobs.runningCount());
    jobs.on("changed", changed);
    return () => { jobs.off("changed", changed); };
  }, []);
  const [nativeTools, setNativeTools] = useState<boolean | null>(null);
  const [rules, setRules] = useState<string[]>([]);
  /** Output of the command or tool running right now. */
  const [liveOutput, setLiveOutput] = useState<{ title: string; text: string } | null>(null);
  /** An automatic save of an earlier session exists for this folder. */
  const [canContinue] = useState(() => !resume && !!cm.loadSession(cm.autosaveName(cwd))?.length);

  const taskQueueRef = useRef<QueuedTask[]>([]);
  const crashCompactRef = useRef(false);
  const agentRef = useRef<AgentRuntime | null>(null);
  const toolMsgsRef = useRef<import("./shared/types").Message[]>([]);
  const tokenBufRef = useRef("");
  const tokenCntRef = useRef(0);
  const tokenFlushRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamInThinkingRef = useRef(false);
  const agentStartTimeRef = useRef(0);

  const [termRows, setTermRows] = useState(stdout.rows || 24);
  const [termCols, setTermCols] = useState(stdout.columns || 80);

  // Stable ref that holds the latest state values
  const s = useRef({
    agentStatus,
    isRunning: false,
    confirmOpen: false,
    attachments,
    mode,
    pickerIdx,
    messages,
    convHistory,
    debugMode: mode === "debug",
    contextTokens,
    contextLimit,
  });
  s.current = {
    agentStatus,
    isRunning: agentStatus === "thinking" || agentStatus === "running",
    confirmOpen: !!confirm,
    attachments,
    mode,
    pickerIdx,
    messages,
    convHistory,
    debugMode: mode === "debug",
    contextTokens,
    contextLimit,
  };

  const config = cm.get();
  /** The settings this mode runs with — plan/debug may use their own model. */
  const llm = LLMRouter.forMode(config.llm, mode);
  const thinkingNow = chatThinking(thinkingOwn, config.llm.thinking);

  // Whether this model can be told to think or not (and how): asked once per model.
  useEffect(() => {
    let live = true;
    setThinkSupport(LLMRouter.knownThinkingSupport(llm) ?? null);
    LLMRouter.thinkingSupport(llm).then((s) => { if (live) setThinkSupport(s); }, () => undefined);
    return () => { live = false; };
  }, [llm.provider, llm.baseURL, llm.model]);

  const totalTokens =
    messages
      .filter((m) => m.type === "done" && m.tokenCount)
      .reduce((sum, m) => sum + (m.tokenCount ?? 0), 0) + tokenCount;

  // Slash-command picker: filter commands when input starts with /
  // Reads the disk, so only while a "/" is being typed. Built-ins and plugin
  // commands win over a skill of the same name, so it is not offered.
  const slashOpen = inputValue.startsWith("/");
  // Your own commands come first and win over a skill of the same name; one that
  // takes arguments is inserted with a space, ready for them.
  const skillCmds = useMemo(() => {
    if (!slashOpen) return [];
    const reserved = reservedCommands();
    const own = usableCommands(cwd, reserved).commands;
    const taken = new Set(own.map((c) => c.name));
    return [
      ...own.map((c) => ({
        cmd: `/${c.name}${c.takesArguments ? " " : ""}`,
        description: `${c.argumentHint ? `${c.argumentHint}  ` : ""}${c.description}`.slice(0, 80),
      })),
      ...enabledSkills(cwd)
        .filter((s) => !reserved.has(s.name) && !taken.has(s.name))
        .map((s) => ({ cmd: `/${s.name}`, description: s.description.slice(0, 80) })),
    ];
  }, [slashOpen, cwd]);
  const allSlashCmds = [...BUILTIN_COMMANDS, ...skillCmds, ...pluginCmds];
  const pickerAllowed =
    inputValue.startsWith("/") &&
    !inputValue.includes("\n") &&
    agentStatus === "idle" &&
    !connectPopup &&
    !modelPicker &&
    !filePicker &&
    !paletteOpen;
  // At an argument (/model <tab>, /theme li, /think <tab> …) the menu offers its values (shared/argComplete.ts).
  const argSources: ArgSources = {
    models: () => argModels.list,
    themes: () => [
      ...BUILTIN_THEMES.map((b) => ({ value: b, description: BUILTIN_HINT[b] })),
      ...themeFiles().themes.map((t) => ({ value: t.name, description: `yours, from ${t.base}` })),
    ],
    thinking: () => (thinkSupport ? thinkingChoices(thinkSupport) : THINKING_SETTINGS),
    sessions: () => cm.listSessions(),
    mcpServers: () => mcp.list(cwd).map((x) => x.name),
    mcpTemplates: () => MCP_TEMPLATES.map((t) => ({ value: t.id, description: t.description })),
    jobs: () => jobs.list(undefined, true).filter((j) => j.state === "running").map((j) => ({ value: j.id, description: j.command.slice(0, 60) })),
    lspServers: () => KNOWN_SERVERS,
    custom: () => usableCommands(cwd, reservedCommands()).commands,
  };
  const argComp = pickerAllowed ? argCompletion(inputValue, argSources) : null;
  const slashCmds = !pickerAllowed
    ? []
    : argComp
      ? (() => {
          // The values first, then the commands that go on from here (/model reset); the line as typed is left out.
          const typed = inputValue.trim().toLowerCase();
          const seen = new Set<string>();
          return [
            ...argComp.items,
            ...allSlashCmds.filter((c) => c.cmd.toLowerCase().startsWith(inputValue.toLowerCase()) && c.cmd.trim().toLowerCase() !== typed),
          ].filter((c) => {
            const k = c.cmd.trim().toLowerCase();
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          }).slice(0, ARG_ITEMS_MAX);
        })()
      : allSlashCmds
          .filter((c) =>
            c.cmd.toLowerCase().startsWith(inputValue.toLowerCase()),
          )
          .slice(0, 7);
  const showPicker = slashCmds.length > 0;
  /** Enter takes the highlighted value only once part of it is typed or the arrows chose it; otherwise it sends the line as typed. */
  const enterTakesPick = !argComp || argComp.word !== "" || pickerMovedFor === inputValue;

  const suggestion =
    !showPicker && !connectPopup && !modelPicker && agentStatus === "idle" && cursor === inputValue.length
      ? getSuggestion(inputValue, history)
      : "";
  /** Your own command's argument-hint, faint after the cursor while its arguments are typed (tab does not take it). */
  const argHint = !showPicker && !suggestion && cursor === inputValue.length ? argComp?.hint ?? "" : "";
  const isRunning = agentStatus === "thinking" || agentStatus === "running";

  // The terminal bell when a task is done or a permission question waits (setting "bell").
  const bellRef = useRef<TurnBell | null>(null);
  bellRef.current ??= new TurnBell({ ring: () => stdout.write(BELL), enabled: () => prefs(cm.get()).bell });
  useEffect(() => bellRef.current?.update(isRunning, !!confirm), [isRunning, confirm]);
  // The folder's MCP servers start with the session (a project's own only once allowed).
  useEffect(() => { mcp.ensure(cwd); }, [cwd]);
  // Instruction files can be created or edited between tasks — look again after each one.
  useEffect(() => {
    if (!isRunning) setRules(loadInstructions(cwd).sources);
  }, [isRunning, cwd]);

  // Vim keys (setting "vim mode", /vim): turned on, typing starts in insert mode.
  const vimOn = prefs(config).vimMode;
  useEffect(() => setVim(vimStart()), [vimOn]);

  // /btw: a side question in a card over the prompt; the chat keeps none of it.
  const btw = useBtw({
    context: () => tuiSideContext(s.current.convHistory, s.current.messages, s.current.isRunning, toolMsgsRef.current),
    asker: () => modelAsker(s.current.mode),
  });

  // Exactly one mode owns the keyboard — see shared/keymap.ts.
  const uiMode = resolveUiMode({
    popupOpen: connectPopup || modelPicker || filePicker || paletteOpen || settingsOpen || rewindOpen || historySearch || !!btw.view,
    findOpen: !!find,
    helpOpen,
    infoOpen: !!infoPopup,
    confirmOpen: !!confirm,
    pickerOpen: showPicker,
  });

  useEffect(() => {
    onStatusChange?.(agentStatus, cwd);
  }, [agentStatus]);

  useEffect(() => {
    const onResize = () => {
      setTermRows(stdout.rows || 24);
      setTermCols(stdout.columns || 80);
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  // New output follows the bottom of the transcript.
  useEffect(() => {
    scrollTargetRef.current = 0;
    setScrollOffset(0);
  }, [messages.length]);

  // A cleared conversation uses no context, and has nothing to find.
  useEffect(() => {
    if (messages.length === 0) {
      setContextTokens(0);
      if (findRef.current) setFind(null);
    }
  }, [messages.length]);

  // Git branch for the project label — resolved once, never blocks first paint.
  const [branch, setBranch] = useState("");
  useEffect(() => {
    let cancelled = false;
    exec("git rev-parse --abbrev-ref HEAD", { cwd, timeout: 1500 }, (err, out) => {
      if (!cancelled) setBranch(err ? "" : out.trim());
    });
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  // The model's context window — asked again whenever the model changes.
  const contextKey = `${llm.provider}|${llm.baseURL ?? ""}|${llm.model}`;
  // /model <tab>: the server's models, asked when the argument is first typed.
  const modelsKey = `${llm.provider}|${llm.baseURL ?? ""}`;
  const wantsModels = /^\/(model|config model) /i.test(inputValue);
  useEffect(() => {
    if (!wantsModels || argModels.key === modelsKey) return;
    let live = true;
    LLMRouter.listModels(llm).then(
      (list) => { if (live) setArgModels({ key: modelsKey, list }); },
      () => { if (live) setArgModels({ key: modelsKey, list: [] }); },
    );
    return () => { live = false; };
  }, [wantsModels, modelsKey]);
  useEffect(() => {
    let alive = true;
    setContextLimit(null);
    LLMRouter.contextLength(llm).then((n) => {
      if (alive) setContextLimit(n);
    });
    setNativeTools(null);
    (llm.toolMode === "text"
      ? Promise.resolve(false)
      : llm.toolMode === "native"
        ? Promise.resolve(true)
        : LLMRouter.supportsTools(llm)
    ).then((v) => {
      if (alive) setNativeTools(v);
    });
    return () => {
      alive = false;
    };
  }, [contextKey]);

  // Background update check — runs once on mount, non-blocking
  useEffect(() => {
    if (!prefs(cm.get()).updateCheck) return;
    checkForUpdate(getAppVersion()).then((info) => {
      if (info) setUpdateInfo(info);
    });
  }, []);

  // Language servers being installed (on first use, or /lsp install): show
  // the installer's output live, then what came of it.
  useEffect(() => {
    let text = "";
    const onStart = (name: string) => {
      text = "";
      setLiveOutput({ title: `install ${serverLabel(name)}`, text: "" });
    };
    const onOutput = (name: string, chunk: string) => {
      text = (text + chunk).slice(-8000);
      setLiveOutput({ title: `install ${serverLabel(name)}`, text });
    };
    const onDone = (name: string, ok: boolean, message: string) => {
      setLiveOutput(null);
      addMsg(
        ok
          ? { type: "command", commandTitle: `installed ${serverLabel(name)}`, content: `  ${message}` }
          : { type: "error", content: message },
      );
    };
    lspInstallEvents.on("start", onStart);
    lspInstallEvents.on("output", onOutput);
    lspInstallEvents.on("done", onDone);
    return () => {
      lspInstallEvents.off("start", onStart);
      lspInstallEvents.off("output", onOutput);
      lspInstallEvents.off("done", onDone);
    };
  }, []);

  useEffect(() => {
    setPluginCmds(
      globalCommandRegistry
        .listCommands()
        .map((c) => ({ cmd: c.cmd, description: c.description })),
    );
  }, []);

  // Every change to the conversation is saved for --continue / /continue.
  useEffect(() => {
    if (messages.length === 0) return;
    // The goal (/goal) is saved with it, so a fresh session never takes an old one's goal.
    const t = setTimeout(() => { cm.saveSession(cm.autosaveName(cwd), messages); persistGoal(); }, 600);
    return () => clearTimeout(t);
  }, [messages]);

  const showInfo = useCallback((title: string, lines: string[]) => {
    setInfoPopup({ title, content: lines.join("\n") });
    setInfoScroll(0);
  }, []);

  const addMsg = useCallback((msg: Omit<AgentMessage, "id" | "timestamp">) => {
    setMessages((prev) => [
      ...prev,
      { ...msg, id: nextId(), timestamp: Date.now() },
    ]);
  }, []);

  /** Put text on the clipboard and say so under the prompt. */
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showFlash = useCallback((text: string) => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    setFlash({ id: Date.now(), text });
    flashTimerRef.current = setTimeout(() => setFlash(null), 2400);
  }, []);
  const copyText = useCallback((text: string, what: string) => {
    copyToClipboard(text).catch(() => undefined);
    const lines = text.split("\n").length;
    showFlash(`copied ${what}${lines > 1 ? `, ${lines} lines` : ""}`);
  }, []);

  // A drag that selected text (shared/screen.ts copies it).
  useEffect(() => {
    if (!wheel) return;
    const onCopied = (text: string) => {
      const lines = text.split("\n").length;
      showFlash(`copied ${lines > 1 ? `${lines} lines` : `${text.length} characters`}`);
    };
    wheel.on("copied", onCopied);
    return () => {
      wheel.off("copied", onCopied);
    };
  }, [wheel]);

  /** Pick up the last session in this folder. */
  const continueSession = useCallback(() => {
    const loaded = cm.loadSession(cm.autosaveName(cwd));
    if (!loaded?.length) {
      addMsg({ type: "error", content: "There is no earlier session in this folder to continue." });
      return;
    }
    setMessages(loaded);
    setConvHistory(conversationFrom(loaded));
    // Its goal comes back too, paused.
    loadGoal();
  }, [cwd]);

  /** Replace the prompt text, cursor at the end. */
  const setEditor = useCallback((value: string) => {
    const next = { value, cursor: value.length };
    editorRef.current = next;
    setEditorState(next);
  }, []);

  // /voice: what it does shows above the prompt, and the text it hears joins the prompt (not sent).
  const [voiceView, setVoiceView] = useState<VoiceView | null>(() => terminalVoice().view);
  useEffect(() => {
    const v = terminalVoice();
    const text = (t: string) => setEditor(joinText(editorRef.current.value, t));
    v.on("changed", setVoiceView);
    v.on("text", text);
    return () => { v.off("changed", setVoiceView); v.off("text", text); };
  }, []);

  const clearInput = useCallback(() => {
    setEditor("");
    setHistIndex(-1);
  }, []);

  const cycleMode = useCallback((backwards: boolean) => {
    setMode((m) => {
      const next: Mode = backwards
        ? m === "build" ? "debug" : m === "debug" ? "plan" : "build"
        : m === "build" ? "plan" : m === "plan" ? "debug" : "build";
      cm.set({ debugMode: next === "debug" });
      return next;
    });
  }, []);

  /** Choose the model for the current mode (build mode's is the default for all). */
  const setModelForMode = (model: string) => {
    const cur = cm.get().llm;
    if (mode === "build") {
      cm.setLLM({ model });
      addMsg({ type: "done", content: `Switched to ${model}` });
    } else {
      cm.setLLM({ modeModels: { ...cur.modeModels, [mode]: model } });
      addMsg({
        type: "done",
        content: `${mode} mode now uses ${model} (build mode keeps ${cur.model}). /model reset goes back.`,
      });
    }
  };

  /**
   * Text changed by typing or pasting. A dropped/pasted file path becomes an
   * attachment, and "@" opens the file picker.
   */
  const applyEdit = (next: EditorState) => {
    const v = next.value;
    if (v !== inputValue) {
      const trimmed = v.trim().replace(/^["']|["']$/g, "");
      const isWindowsPath = /^[A-Za-z]:[\\\/].{2,}/.test(trimmed) && !trimmed.includes("\n");
      const isUnixPath = /^\/[^\s\/]+\/[^\s]*$/.test(trimmed);
      if (isWindowsPath || isUnixPath) {
        clearInput();
        setPickerIdx(0);
        loadAttachment(trimmed, cwd).then((att) => {
          if (att) setAttachments((prev) => [...prev, att]);
          else setEditor(v);
        });
        return;
      }
      const atMatch = v.slice(0, next.cursor).match(/(^|\s)@(\S*)$/);
      if (atMatch && next.cursor === v.length) {
        const query = atMatch[2].toLowerCase();
        listCwdFiles(cwd).then((files) => {
          const filtered = query ? files.filter((f) => f.toLowerCase().includes(query)) : files;
          setFileList(filtered.slice(0, 200));
          setFilePicker(true);
          setEditor(v.slice(0, v.lastIndexOf("@")));
        });
        return;
      }
      setHistIndex(-1);
      setPickerIdx(0);
    }
    editorRef.current = next;
    setEditorState(next);
  };

  const {
    handleSubmit, cancelDelivered, stopCompaction, rewindItems, rewindPreview, applyRewind,
    queue, steer, resumeQueue, takeBackQueued, clearQueued,
    goal, persistGoal, loadGoal,
    threads,
  } = useSlashCommands({
    cwd,
    setCwd,
    exit,
    addMsg,
    showInfo,
    setInputValue: setEditor,
    setHistIndex,
    setPickerIdx,
    setAgentStatus,
    setCurrentTokens,
    setTokenCount,
    setHistory,
    setMessages,
    setConvHistory,
    setAttachments,
    setMode,
    setConnectPopup,
    setModelPicker,
    setModelLoading,
    setModelList,
    setFilePicker,
    setFileList,
    setConfirm,
    setPluginCmds,
    setInfoScroll,
    setContextTokens,
    setLiveOutput,
    setSettingsOpen,
    setHelpOpen,
    copyText,
    setRewindOpen,
    btw: { ask: btw.ask, reset: btw.reset },
    s,
    agentRef,
    taskQueueRef,
    crashCompactRef,
    tokenBufRef,
    tokenCntRef,
    tokenFlushRef,
    toolMsgsRef,
    streamInThinkingRef,
    agentStartTimeRef,
    thinking: {
      get: () => thinkingRef.current.own,
      support: () => thinkingRef.current.support,
      set: setThinkingOwn,
    },
  });

  useEffect(() => {
    if (resume) continueSession();
    if (initialCommand) {
      const t = setTimeout(() => handleSubmit(initialCommand), 150);
      return () => clearTimeout(t);
    }
  }, []);

  /** Full reasoning of the last answer, in the scrollable popup. */
  const showLastReasoning = () => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const text =
        m.type === "done" ? parseThinking(m.content).thinking.trim()
        : m.type === "thinking" ? m.content.trim()
        : "";
      if (text) {
        showInfo("reasoning", text.split("\n"));
        return;
      }
    }
  };

  /** Full output of every tool the last turn ran, in the scrollable popup. */
  const showLastToolOutput = () => {
    let start = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      // Your message (not a note like a steer) starts the turn.
      if (m.type === "text" && m.content.startsWith("> ") && !m.content.startsWith("> [")) {
        start = i;
        break;
      }
    }
    const lines: string[] = [];
    for (const m of messages.slice(start)) {
      if (m.type !== "tool_result" || !m.toolCall) continue;
      const args = JSON.stringify(m.toolCall.arguments);
      lines.push(`**${m.toolCall.tool}  ${args.length > 80 ? args.slice(0, 79) + "…" : args}**`);
      const body = m.toolResult?.success
        ? m.toolResult.output || "(no output)"
        : `error: ${m.toolResult?.error || "unknown"}`;
      const out = body.split("\n");
      lines.push(...out.slice(0, TOOL_OUTPUT_POPUP_LINES).map((l) => "  " + l));
      if (out.length > TOOL_OUTPUT_POPUP_LINES)
        lines.push(`  … ${out.length - TOOL_OUTPUT_POPUP_LINES} more lines`);
      lines.push("");
    }
    if (lines.length) showInfo("tool output", lines);
  };

  const hasToolResults = messages.some((m) => m.type === "tool_result");
  const hasReasoning = messages.some(
    (m) =>
      (m.type === "thinking" && m.content.trim()) ||
      (m.type === "done" && parseThinking(m.content).thinking.trim()),
  );
  const contextShare = contextLimit && contextTokens ? contextTokens / contextLimit : null;
  /** Speed of the last answer, for the status line. */
  const lastSpeed = [...messages].reverse().find((m) => m.type === "done" && m.tokensPerSec)?.tokensPerSec ?? null;

  // ── Layout ────────────────────────────────────────────────────────────────
  // Start screen until the first message; after that the transcript fills the
  // screen above the prompt, with the session sidebar on wide terminals.
  const showSplash =
    messages.length === 0 &&
    agentStatus === "idle" &&
    !confirm &&
    !helpOpen &&
    !infoPopup &&
    !connectPopup &&
    !modelPicker &&
    !filePicker &&
    !paletteOpen &&
    !settingsOpen &&
    !historySearch &&
    !liveOutput;
  const splashPanelW = Math.max(24, Math.min(SPLASH_PANEL_WIDTH, termCols - 4));
  const showSidebar = !showSplash && termCols >= SIDEBAR_MIN_COLS;
  const mainW = termCols - (showSidebar ? SIDEBAR_WIDTH : 0);
  /** Width of everything inside the main column (one column of padding each side). */
  const contentW = Math.max(20, mainW - 2);
  const showHeader = !showSplash && !showSidebar;
  const promptW = showSplash ? splashPanelW : contentW;
  const editorW = Math.max(4, promptW - PROMPT_CHROME_COLS);
  const editorMaxRows = Math.max(2, Math.min(10, Math.floor(termRows / 4)));
  /** The prompt frame: top border, the text rows, bottom border (+ attachments). */
  const promptRows = find
    ? 3 /* the find bar in its place */
    : 2 + promptEditorRows(inputValue, editorW, editorMaxRows) + (attachments.length > 0 ? 1 : 0);
  /** The status line under the hints (setting "statusLine"); not on the start screen. */
  const statusCfg = statusLineConfig(config);
  const chromeRows =
    (updateInfo ? 1 : 0) + (showHeader ? 2 : 0) + 1 /* gap */ + promptRows + 1 /* footer */ + (statusCfg.enabled ? 1 : 0) +
    (queuedRows(queue) > 0 ? queuedRows(queue) + 1 /* gap */ : 0) +
    (!showSplash && goalRows(goal) > 0 ? goalRows(goal) + 1 /* gap */ : 0) +
    (!showSplash && threadsRows(threads) > 0 ? threadsRows(threads) + 1 /* gap */ : 0) +
    (voiceRows(voiceView) > 0 ? voiceRows(voiceView) + 1 /* gap */ : 0);

  // Approval dialog: never more than half the screen, so the transcript stays visible.
  const confirmDiffRows = cardHunks
    ? hunkListRows(cardHunks) + 1 /* key hint */ + ROWS_DIFF_HEADER
    : confirm?.diffPreview
    ? confirm.diffPreview.contextBefore.length +
      confirm.diffPreview.oldLines.length +
      confirm.diffPreview.newLines.length +
      confirm.diffPreview.contextAfter.length +
      ROWS_DIFF_HEADER
    : 0;
  const cardRuleHint = confirm ? ruleHint(confirm, contentW) : null;
  const confirmRows = confirm
    ? Math.min(
        ROWS_CONFIRM_CHROME + (confirm.dangerous ? 1 : 0) + confirmDiffRows,
        Math.floor(termRows / 2),
      )
    : 0;
  const confirmDiffMaxLines = Math.max(
    4,
    confirmRows - ROWS_CONFIRM_CHROME - (confirm?.dangerous ? 1 : 0) - ROWS_DIFF_HEADER,
  );
  /** Rows an overlay (info / help / palette) may use. */
  const overlayRows = Math.max(6, termRows - chromeRows);
  const infoPage = Math.max(1, overlayRows - INFO_FRAME_ROWS);
  const infoMaxScroll = infoPopup
    ? Math.max(0, infoPopup.content.split("\n").length - infoPage)
    : 0;

  // ── Transcript scrolling ──────────────────────────────────────────────────
  // Items sit bottom-aligned in a clipped viewport; scrolling pushes them down
  // with a negative bottom margin, so the position is exact. Heights are only
  // estimated to decide which items are worth rendering; Ink's measurement of
  // the previous frame replaces the estimate for the scroll range.
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  const layoutRef = useRef({ viewH: 0, total: 0 });
  const items = transcriptItems(messages);
  const heights = items.map((it) => estimateHeight(it, contentW));
  const viewRows = layoutRef.current.viewH || Math.max(3, termRows - chromeRows);
  const knownTotal = layoutRef.current.total || heights.reduce((a, b) => a + b, 0);
  const maxScroll = Math.max(0, knownTotal - viewRows);
  const safeOffset = Math.min(scrollOffset, maxScroll);
  const win = getItemWindow(heights, viewRows, safeOffset);
  // Scrolling glides: the wheel and PgUp/PgDn move a target, and the view
  // eases toward it a few rows per frame.
  const maxScrollRef = useRef(maxScroll);
  maxScrollRef.current = maxScroll;
  const scrollTargetRef = useRef(0);
  const scrollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const scrollTo = (target: number) => {
    scrollTargetRef.current = Math.max(0, Math.min(maxScrollRef.current, target));
    if (!animationsOn()) {
      setScrollOffset(scrollTargetRef.current);
      return;
    }
    if (scrollTimerRef.current) return;
    scrollTimerRef.current = setInterval(() => {
      setScrollOffset((cur) => {
        const goal = Math.min(scrollTargetRef.current, maxScrollRef.current);
        const from = Math.min(cur, maxScrollRef.current);
        const diff = goal - from;
        if (Math.abs(diff) <= 1) {
          if (scrollTimerRef.current) clearInterval(scrollTimerRef.current);
          scrollTimerRef.current = null;
          return goal;
        }
        return from + Math.sign(diff) * Math.max(1, Math.round(Math.abs(diff) * 0.35));
      });
    }, 16);
  };
  useEffect(
    () => () => {
      if (scrollTimerRef.current) clearInterval(scrollTimerRef.current);
    },
    [],
  );
  /** The scroll position the view is heading for (or at). */
  const scrollGoal = () => (scrollTimerRef.current ? scrollTargetRef.current : safeOffset);
  /** Scroll up by n rows, never past the top of the transcript. */
  const scrollUp = (n: number) => scrollTo(scrollGoal() + n);
  const scrollDown = (n: number) => scrollTo(scrollGoal() - n);

  useEffect(() => {
    const viewH = viewportRef.current ? measureElement(viewportRef.current).height : 0;
    const contentH = contentRef.current ? measureElement(contentRef.current).height : 0;
    const total = contentH + win.linesBelow + win.linesAbove;
    layoutRef.current = { viewH, total };
    // Scrolled past the real top (the estimate was too generous): snap back.
    if (viewH > 0 && win.start === 0 && scrollOffset > Math.max(0, total - viewH)) {
      setScrollOffset(Math.max(0, total - viewH));
    }
  });

  // Mouse wheel: scrolls an open info popup, otherwise the transcript.
  const onWheelRef = useRef<(dir: number) => void>(() => {});
  onWheelRef.current = (dir: number) => {
    if (infoPopup) {
      setInfoScroll((v) => Math.max(0, Math.min(infoMaxScroll, v + dir * 3)));
    } else if (!helpOpen && !paletteOpen && !settingsOpen && !historySearch) {
      if (dir < 0) scrollUp(3);
      else scrollDown(3);
    }
  };
  useEffect(() => {
    if (!wheel) return;
    const onWheel = (dir: number) => onWheelRef.current(dir);
    wheel.on("wheel", onWheel);
    return () => {
      wheel.off("wheel", onWheel);
    };
  }, [wheel]);

  // The layout changes under a resting mouse (scrolling, new output): keep
  // hover on whatever is under it now. And tell drag-to-select where the
  // columns are, so a selection stays in the one it started in.
  useEffect(() => {
    refreshHover();
  });
  useEffect(() => {
    setPanes(showSidebar ? [[0, mainW], [mainW, termCols]] : [[0, termCols]]);
  }, [showSidebar, mainW, termCols]);

  /** Live answer lines shown at the bottom of the transcript while streaming. */
  const maxStreamLines = Math.max(4, Math.floor(viewRows * 0.75));
  const innerStreamW = Math.max(10, contentW - 4);

  /**
   * Enter with the slash picker open runs the highlighted command, not the
   * half-typed prefix; a command that takes an argument is inserted instead.
   */
  const submitPrompt = (value: string) => {
    // Enter on an empty prompt sends what a stop left waiting.
    if (!value.trim() && resumeQueue()) return;
    const sel = showPicker && enterTakesPick ? slashCmds[pickerIdx] : undefined;
    if (sel && sel.cmd.trim() !== value.trim()) {
      if (sel.cmd.endsWith(" ")) {
        setEditor(sel.cmd);
        setPickerIdx(0);
        return;
      }
      handleSubmit(sel.cmd.trim());
      return;
    }
    // /find <text>: the find bar, opened on it.
    if (/^\/find(\s|$)/i.test(value.trim())) {
      clearInput();
      openFind(value.trim().slice(5).trim());
      return;
    }
    handleSubmit(value);
  };

  // ── Find in this chat (ctrl+f, /find): shared/transcriptFind.ts ──────────
  const findQuery = find?.query.value.trim() ?? "";
  const findHits = useMemo(() => (findQuery ? findMatches(items, findQuery) : []), [findQuery, messages]);
  /** What an entry lights up: the query, and whether it is the one jumped to. */
  const findMark = (index: number): FindMark | undefined =>
    findQuery && findHits.includes(index) ? { query: findQuery, current: !!find && find.at >= 0 && findHits[find.at] === index } : undefined;
  /** Scrolls entry `index` into view, its first hit a third down the view. */
  const showMatch = (index: number, query: string) => {
    scrollTo(offsetFor(heights, index, viewRows, hitRow(items[index], query, Math.max(10, contentW - 3))));
  };
  const runFind = (act: FindAction) => {
    const cur = findRef.current;
    if (!cur) return;
    switch (act.kind) {
      case "close":
        // The view stays where the search took it; esc in the prompt goes back down.
        setFind(null);
        return;
      case "page":
        if (act.dir < 0) scrollUp(SCROLL_PAGE);
        else scrollDown(SCROLL_PAGE);
        return;
      case "none":
        if (act.state) setFind(act.state);
        return;
      case "browse":
        if (cur.at >= 0) {
          setFind(act.state);
          return;
        }
        runFind({ kind: "step", dir: -1, state: act.state });
        return;
      case "query":
      case "step": {
        const q = act.state.query.value.trim();
        const hits = q ? findMatches(items, q) : [];
        const at = act.kind === "query" ? hits.length - 1 : stepMatch(cur.at, hits.length, act.dir);
        setFind({ ...act.state, at });
        if (at >= 0) showMatch(hits[at], q);
        return;
      }
    }
  };
  /** Opens the find bar (with a query from /find, which jumps to its newest hit at once). */
  const openFind = (query = "") => {
    if (items.length === 0) {
      showFlash("nothing to find yet");
      return;
    }
    const start = findStart(query);
    setFind(start);
    if (start.query.value.trim()) runFind({ kind: "query", state: { ...start, phase: "browse" } });
  };

  /** A command in the / menu was clicked: run it, or insert it if it takes an argument. */
  const pickCommand = (i: number) => {
    const sel = slashCmds[i];
    if (!sel) return;
    setPickerIdx(0);
    if (sel.cmd.endsWith(" ")) setEditor(sel.cmd);
    else handleSubmit(sel.cmd.trim());
  };

  /** Palette choice → the matching action. */
  const onPalettePick = (item: PaletteItem) => {
    setPaletteOpen(false);
    switch (item.kind) {
      case "command": {
        const full = allSlashCmds.find((c) => c.cmd.trim() === item.label);
        if (full?.cmd.endsWith(" ")) setEditor(full.cmd);
        else handleSubmit(item.label);
        return;
      }
      case "model":
        setModelForMode(item.label);
        return;
      case "session":
        handleSubmit(`/session load ${item.label}`);
        return;
      case "file":
        loadAttachment(item.label, cwd).then((att) => {
          if (att) setAttachments((prev) => [...prev, att]);
        });
        return;
    }
  };

  /** tab while the agent works: what is typed goes into the running turn (steer). */
  const steerInput = () => {
    const text = inputValue.trim();
    if (!text) return;
    if (steer(text)) clearInput();
    else submitPrompt(text);
  };

  /** Stop the running agent (ctrl+c, or a click on "ctrl+c stop"). */
  const abortRun = () => {
    // An automatic compaction before the turn stops too, and the prompt with it.
    const compacting = stopCompaction();
    if (!agentRef.current && !compacting) return false;
    bellRef.current?.cancel();
    agentRef.current?.abort();
    agentRef.current = null;
    // Your queued messages stay, paused (cancelDelivered): enter sends them, ctrl+c clears them.
    cancelDelivered();
    if (tokenFlushRef.current) {
      clearTimeout(tokenFlushRef.current);
      tokenFlushRef.current = null;
    }
    tokenBufRef.current = "";
    tokenCntRef.current = 0;
    setAgentStatus("idle");
    setCurrentTokens("");
    setConfirm(null);
    setLiveOutput(null);
    addMsg({ type: "error", content: "Aborted." });
    return true;
  };

  /** ctrl+v / alt+v: the image on the clipboard joins the attachments, as with /attach. */
  const pasteImage = () => {
    readClipboardImage().then((img) => {
      if (!img.ok) {
        addMsg({ type: "error", content: img.reason });
        return;
      }
      const att = clipboardAttachment(img, ++pastedImagesRef.current);
      setAttachments((prev) => [...prev, att]);
      showFlash(`attached ${att.name}, ${Math.max(1, Math.round(img.data.length / 1024))} KB`);
    });
  };

  /** A hint under the prompt was clicked: do what its key does. */
  const onHint = (h: Hint) => {
    if (find) {
      if (h.keys === "esc") runFind({ kind: "close" });
      else if (h.keys === "n") runFind({ kind: "step", dir: -1, state: find });
      else if (h.keys === "N") runFind({ kind: "step", dir: 1, state: find });
      else if (h.keys === "/") setFind({ ...find, phase: "typing" });
      else if (h.keys === "enter") runFind(findKey(find, "", { return: true }));
      else if (h.keys === "↑↓") runFind({ kind: "step", dir: -1, state: { ...find, phase: "browse" } });
      return;
    }
    switch (h.keys) {
      case "?":
        setHelpOpen(true);
        return;
      case "ctrl+p":
        setPaletteOpen(true);
        return;
      case "ctrl+o":
        showLastReasoning();
        return;
      case "ctrl+b":
        showLastToolOutput();
        return;
      case "ctrl+c":
        abortRun();
        return;
      case "tab":
        if (isRunning) steerInput();
        else if (suggestion) setEditor(inputValue + suggestion);
        else cycleMode(false);
        return;
      case "esc":
        if (helpOpen) setHelpOpen(false);
        else if (infoPopup) {
          setInfoPopup(null);
          setInfoScroll(0);
        } else if (showPicker) clearInput();
        return;
      case "enter":
        if (showPicker || (queue.paused && !inputValue.trim())) submitPrompt(inputValue);
        return;
      case "↑": {
        const text = inputValue === "" ? takeBackQueued() : null;
        if (text !== null) setEditor(text);
        return;
      }
      default:
        if (h.keys.startsWith("/")) handleSubmit(h.keys);
    }
  };

  /** The full output of one step, in the popup. */
  const showStepOutput = (item: TranscriptItem) => {
    const { msg, next } = item;
    if (msg.type === "command") {
      showInfo(msg.commandTitle || "output", msg.content.replace(/\n+$/, "").split("\n"));
      return;
    }
    const result =
      msg.type === "tool_result" ? msg : next?.type === "tool_result" && next.toolCall?.tool === msg.toolCall?.tool ? next : undefined;
    const call = msg.toolCall;
    if (!call) return;
    const args = JSON.stringify(call.arguments, null, 2).split("\n");
    const body = !result
      ? ["  (still running)"]
      : result.toolResult?.success
        ? (result.toolResult.output || "(no output)").split("\n")
        : [`error: ${result.toolResult?.error || "unknown"}`];
    const meta = result?.toolResult?.meta;
    const diff = meta?.diffPath
      ? [
          "",
          ...(meta.diffOld ?? []).map((l: string) => `-${l}`),
          ...(meta.diffNew ?? []).map((l: string) => `+${l}`),
        ]
      : [];
    showInfo(call.tool, [`**${call.tool}**`, ...args.map((l) => "  " + l), "", ...body.slice(0, 2000), ...diff]);
  };

  const onRowAction = (action: RowAction, item: TranscriptItem) => {
    if (action === "open") showStepOutput(item);
    else if (action === "copy") copyText(answerText(item.msg.content), "the answer");
    else if (action === "reuse" && !isRunning) setEditor(item.msg.content.slice(2).replace(/\s+\[[^\]]*\]$/, ""));
  };

  /** /settings changed something: apply what can't wait for a restart. */
  const onSettingChanged = (id: string) => {
    const p = prefs(cm.get());
    if (id === "animations") setAnimations(p.animations);
    if (id === "mouse") {
      setMouse?.(p.mouse);
      if (!p.mouse) pointerLeave();
    }
    if (id === "discord") {
      if (p.discord) discordPresence.connect().then(() => discordPresence.update(agentStatus, cwd)).catch(() => undefined);
      else discordPresence.destroy().catch(() => undefined);
    }
    if (id === "hub") Presence.get().refresh();
    setConfigVersion((n) => n + 1);
  };

  const onSettingAction = (id: string) => {
    if (id === "model") {
      setSettingsOpen(false);
      handleSubmit("/model");
    } else if (id === "permissions") {
      setSettingsOpen(false);
      handleSubmit("/permissions");
    } else if (id === "trusted") {
      setSettingsOpen(false);
      handleSubmit("/trust");
    } else if (id === "rules") {
      setSettingsOpen(false);
      handleSubmit(rules.length ? "/rules" : "/init");
    } else if (id === "memory") {
      // Your notes for every project show in /rules, beside the project's.
      setSettingsOpen(false);
      handleSubmit("/rules");
    } else if (id === "hooks") {
      setSettingsOpen(false);
      handleSubmit("/hooks");
    } else if (id === "mcp") {
      setSettingsOpen(false);
      handleSubmit("/mcp");
    }
  };

  // ── Keyboard ────────────────────────────────────────────────────────────────
  // One handler per UI mode, dispatched on the mode that owns the keyboard.
  // Modes are exclusive, so a key can never be claimed by two handlers.
  useInput((ch, key) => {
    const now = Date.now();
    const repeat = keyRepeat(lastKeyRef.current, ch, now);
    lastKeyRef.current = { ch, at: now };
    // Ctrl+C first: close whatever is on top, else abort the run, else clear
    // the prompt, else quit.
    if (key.ctrl && ch === "c") {
      switch (uiMode) {
        case "popup":
          setConnectPopup(false);
          setModelPicker(false);
          setFilePicker(false);
          setPaletteOpen(false);
          setSettingsOpen(false);
          setRewindOpen(false);
          setHistorySearch(false);
          btw.close();
          return;
        case "help":
          setHelpOpen(false);
          return;
        case "info":
          setInfoPopup(null);
          setInfoScroll(0);
          return;
        case "find":
          setFind(null);
          return;
        default:
          if (confirm?.answer) {
            // A foreign agent's request is on top: ctrl+c denies it.
            confirm.answer(false);
            setConfirm(null);
          } else if (abortRun()) {
            // stopped
          } else if (inputValue) {
            clearInput();
          } else if (queue.items.length > 0) {
            // What waits goes before the app does.
            const n = clearQueued();
            showFlash(`cleared ${n === 1 ? "1 queued message" : `${n} queued messages`}`);
          } else {
            exit();
          }
          return;
      }
    }

    switch (uiMode) {
      // Popups run their own useInput handlers.
      case "popup":
        return;

      case "help":
        if (key.escape || ch === "?") setHelpOpen(false);
        return;

      case "info":
        if (key.escape || ch === "q") {
          setInfoPopup(null);
          setInfoScroll(0);
        } else if (key.upArrow) {
          setInfoScroll((v) => Math.max(0, v - 1));
        } else if (key.downArrow) {
          setInfoScroll((v) => Math.min(infoMaxScroll, v + 1));
        } else if (key.pageUp) {
          setInfoScroll((v) => Math.max(0, v - infoPage));
        } else if (key.pageDown) {
          setInfoScroll((v) => Math.min(infoMaxScroll, v + infoPage));
        }
        return;

      case "confirm": {
        const act = cardKey(now, cardShownRef.current.at, repeat);
        // Moving between hunks may repeat while an arrow is held.
        const hunkMove = !!cardHunks && (key.upArrow || key.downArrow);
        if (act === "ignore" && !hunkMove) return;
        if (act === "prompt") {
          // The card just opened: this key was typed for the prompt. Enter sends nothing while the card is up.
          const typed = editKey(editorRef.current, ch, key, Math.max(1, editorW - 1));
          if (typed.kind === "edit") applyEdit(typed.state);
          return;
        }
        // Several hunks: arrows move between them, space takes or leaves the focused one.
        if (cardHunks) {
          const last = cardHunks.length - 1;
          if (key.upArrow) return setHunkPick({ ...hunkPick, focus: Math.max(0, hunkPick.focus - 1) });
          if (key.downArrow) return setHunkPick({ ...hunkPick, focus: Math.min(last, hunkPick.focus + 1) });
          if (ch === " ") return setHunkPick({ ...hunkPick, on: hunkPick.on.map((v, i) => (i === hunkPick.focus ? !v : v)) });
        }
        const rejected = cardHunks ? hunkPick.on.flatMap((v, i) => (v ? [] : [i])) : [];
        // Every hunk left out: nothing to allow (n denies).
        if (cardHunks && rejected.length === cardHunks.length && /^[yYtTaA]$/.test(ch)) return;
        const answer = (allowed: boolean, trust: boolean, rule = false) => {
          if (confirm?.answer) confirm.answer(allowed);
          else if (allowed && rejected.length) agentRef.current?.confirm(allowed, trust, rule, rejected);
          else agentRef.current?.confirm(allowed, trust, rule);
          setConfirm(null);
        };
        if (ch === "y" || ch === "Y") answer(true, false);
        else if ((ch === "t" || ch === "T") && confirm && !confirm.once && !isMcpTool(confirm.toolCall.tool)) answer(true, true);
        else if ((ch === "a" || ch === "A") && confirm?.rule && !confirm.once && !confirm.answer) answer(true, false, true);
        else if (ch === "n" || ch === "N" || key.escape) answer(false, false);
        return;
      }

      case "find":
        runFind(findKey(findRef.current ?? findStart(), ch, key));
        return;

      case "picker":
        if (key.upArrow) {
          setPickerMovedFor(inputValue);
          setPickerIdx((i) => Math.max(0, i - 1));
          return;
        }
        if (key.downArrow) {
          setPickerMovedFor(inputValue);
          setPickerIdx((i) => Math.min(slashCmds.length - 1, i + 1));
          return;
        }
        if (key.tab) {
          const sel = slashCmds[pickerIdx];
          if (sel) {
            setEditor(sel.cmd.endsWith(" ") ? sel.cmd : sel.cmd.trim());
            setPickerIdx(0);
          }
          return;
        }
        if (key.escape) {
          clearInput();
          setPickerIdx(0);
          return;
        }
        if (key.ctrl && ch === "k") {
          clearInput();
          return;
        }
        break; // typing keeps filtering — handled by the editor below

      case "chat": {
        if (key.ctrl && ch === "l") {
          setMessages([]);
          return;
        }
        if (key.ctrl && ch === "k") {
          clearInput();
          return;
        }
        if (key.ctrl && ch === "b") {
          showLastToolOutput();
          return;
        }
        // Full reasoning of the last answer.
        if (key.ctrl && ch === "o") {
          showLastReasoning();
          return;
        }
        if (key.ctrl && ch === "p") {
          setPaletteOpen(true);
          return;
        }
        // Thinking on, off or a level for this chat; the next request uses it.
        if (key.ctrl && ch === "t") {
          const next = cycleThinking(thinkingNow, thinkSupport);
          if (next) setThinkingOwn(next);
          showFlash(next ? `thinking ${next}` : "this model can not be told to think or not");
          return;
        }
        // Find text in this chat.
        if (key.ctrl && ch === "f") {
          openFind();
          return;
        }
        // Your earlier prompts, from every chat.
        if (key.ctrl && ch === "r") {
          setHistorySearch(true);
          return;
        }
        // An image on the clipboard becomes an attachment. alt+v too: many terminals paste text on ctrl+v themselves.
        if ((key.ctrl || key.meta) && ch === "v") {
          pasteImage();
          return;
        }
        // Vim: esc leaves insert mode (or a half-typed dd / cw) instead of clearing the prompt.
        if (key.escape && vimOn && (vimRef.current.mode === "insert" || vimRef.current.pending || inputValue !== "")) {
          const r = vimKey(editorRef.current, vimRef.current, ch, key, Math.max(1, editorW - 1));
          setVim(r.vim);
          if (r.kind === "edit") {
            editorRef.current = r.state;
            setEditorState(r.state);
          }
          return;
        }
        if (key.pageUp) {
          scrollUp(SCROLL_PAGE);
          return;
        }
        if (key.pageDown) {
          scrollDown(SCROLL_PAGE);
          return;
        }
        if (key.escape) {
          // esc esc on an empty prompt: go back to one of your messages (/rewind).
          const twice = inputValue === "" && now - lastEscRef.current < ESC_TWICE_MS;
          lastEscRef.current = inputValue === "" && !twice ? now : 0;
          if (twice && !isRunning) setRewindOpen(true);
          else if (inputValue === "" && safeOffset > 0) scrollTo(0);
          else clearInput();
          return;
        }
        if (!isRunning && ch === "?" && !key.ctrl && !key.meta && inputValue === "") {
          setHelpOpen(true);
          return;
        }
        if (!isRunning && key.tab) {
          if (suggestion) setEditor(inputValue + suggestion);
          else if (!argHint) cycleMode(!!key.shift);
          return;
        }
        // While the agent works, tab steers: the message goes into the running turn.
        if (isRunning && key.tab && !key.shift) {
          steerInput();
          return;
        }
        break; // the rest edits the prompt
      }
    }

    // ── Prompt editing (chat and picker modes) ──
    const wasNormal = vimOn && vimRef.current.mode === "normal";
    const vimResult = vimOn ? vimKey(editorRef.current, vimRef.current, ch, key, Math.max(1, editorW - 1)) : null;
    const result = vimResult ?? editKey(editorRef.current, ch, key, Math.max(1, editorW - 1));
    if (vimResult && vimResult.vim !== vimRef.current) setVim(vimResult.vim);
    if (result.kind === "submit") {
      submitPrompt(editorRef.current.value);
    } else if (result.kind === "edit" && wasNormal) {
      // A vim command (dd, x …) edits the text as it is: no paste or @ detection.
      if (result.state.value !== editorRef.current.value) setHistIndex(-1);
      editorRef.current = result.state;
      setEditorState(result.state);
    } else if (result.kind === "edit") {
      applyEdit(result.state);
    } else if (result.kind === "edge" && result.dir < 0 && uiMode === "chat" && inputValue === "" && queue.items.length > 0) {
      // ↑ on an empty prompt takes the last queued message back to edit (or clear) it.
      const text = takeBackQueued();
      if (text !== null) setEditor(text);
    } else if (result.kind === "edge" && uiMode === "chat" && !isRunning) {
      // ↑ on the first row / ↓ on the last row: prompt history.
      if (result.dir < 0) {
        const next = Math.min(histIndex + 1, history.length - 1);
        if (next < 0) return;
        setHistIndex(next);
        setEditor(history[next] || "");
      } else {
        if (histIndex === -1) return;
        const next = histIndex - 1;
        setHistIndex(next);
        setEditor(next === -1 ? "" : history[next] || "");
      }
    }
  });

  const hints = footerHints({
    uiMode,
    agentMode: mode,
    isRunning,
    queued: queue.items.length,
    queuePaused: queue.paused,
    hasSuggestion: !!suggestion,
    findPhase: find?.phase,
    hasToolResults,
    hasReasoning,
    contextShare: contextShare ?? undefined,
    background,
  });

  const projectLabel = basename(cwd) + (branch ? `:${branch}` : "");
  const providerName = providerLabel(llm.provider);

  // When the current run started, for the elapsed time on the working line.
  const runStartRef = useRef(0);
  if (isRunning && !runStartRef.current) runStartRef.current = Date.now();
  if (!isRunning) runStartRef.current = 0;

  // ── What the model is producing right now ─────────────────────────────────
  const stream = (() => {
    const parsed = parseThinking(currentTokens);
    const forceThinking =
      streamInThinkingRef.current &&
      !currentTokens.includes("</think>") &&
      !currentTokens.includes("</thinking>");
    const thinking = forceThinking ? currentTokens : parsed.thinking;
    const response = forceThinking ? "" : parsed.response;
    const stillThinking = forceThinking ? true : parsed.stillThinking;
    let answer = response.replace(/```json[\s\S]*?```/gi, "");
    const toolIdx = answer.search(/\{[\s\S]*?"tool"\s*:/);
    if (toolIdx !== -1) answer = answer.slice(0, toolIdx);
    answer = answer.replace(/(?:^|\n)DONE:\s*/gi, "\n").trim();
    let thought = thinking.trim();
    const idx = thought.search(/\{[^}]*"tool"\s*:/);
    if (idx !== -1) thought = thought.slice(0, idx);
    return {
      answer,
      thought: thought.replace(/\s+/g, " ").trim(),
      thinkingNow: stillThinking || (!!thinking && !answer),
      draft: toolDraft(response),
    };
  })();

  // The mode colour blends into the next one when tab switches modes.
  const modeAccent = useColorTween(modeColors[mode].accent, 260);

  // ── Prompt frame ───────────────────────────────────────────────────────────
  //   ┌─ build ─────────────── qwen3.5-9b  lm studio ─┐
  //   │ ▍Ask anything                                  │
  //   └──────────────────────────────── LocalCode:main ─┘
  const renderPrompt = (width: number) => {
    const color = isRunning ? theme.textFaint : modeAccent;
    const placeholder = isRunning
      ? width >= 56 ? "Queue a message   tab steers this turn" : "Queue a message"
      : mode === "plan"
        ? "Describe what you want to plan"
        : width >= 60
          ? "Ask anything   / commands   @ attach   ctrl+p palette"
          : width >= 40
            ? "Ask anything   / commands"
            : "Ask anything";
    const modelText = truncEnd(llm.model, Math.max(8, Math.floor(width / 2) - providerName.length - 4));
    const focused = uiMode === "chat" || uiMode === "picker";
    return (
      <Fieldset
        width={width}
        color={theme.border}
        title={[
          { text: modeColors[mode].label, color: modeAccent },
          // Vim keys on: which vim mode the prompt is in.
          ...(vimOn ? [{ text: `  ${vim.mode}`, color: vim.mode === "normal" ? theme.textMuted : theme.textFaint }] : []),
        ]}
        right={[
          { text: modelText, color: theme.textMuted },
          { text: "  " + providerName.toLowerCase(), color: theme.textFaint },
        ]}
        footer={[{ text: projectLabel, color: theme.textFaint }]}
      >
        {attachments.length > 0 && (
          <Text wrap="truncate-end">
            {attachments.map((att, i) => (
              <Text key={i} color={theme.primary}>{i > 0 ? "   " : ""}@{att.name}</Text>
            ))}
          </Text>
        )}
        <Box>
          <Box flexShrink={0} width={2}>
            <Text color={color}>▍</Text>
          </Box>
          <Box flexGrow={1} minWidth={0}>
            <PromptEditor
              value={inputValue}
              cursor={cursor}
              width={editorW}
              maxRows={editorMaxRows}
              placeholder={placeholder}
              ghost={suggestion || argHint}
              focused={focused}
            />
          </Box>
        </Box>
      </Fieldset>
    );
  };

  const renderFooter = (width: number) => (
    <Footer
      width={width}
      hints={hints}
      onHint={onHint}
      flash={flash}
      busy={
        isRunning ? (
          <Working
            label={
              confirm ? "Waiting for you"
              : liveOutput ? "Running"
              : stream.draft ? stream.draft.label
              : stream.answer && !stream.thinkingNow ? "Writing"
              : stream.thinkingNow ? "Thinking"
              : "Working"
            }
            detail={stream.draft ? `${formatTokens(stream.draft.chars)} chars` : undefined}
            startedAt={runStartRef.current || Date.now()}
          />
        ) : undefined
      }
    />
  );

  const renderUpdateBanner = () =>
    updateInfo ? (
      <UpdateBanner
        current={getAppVersion()}
        latest={updateInfo.latestVersion}
        onClick={() => {
          setUpdateInfo(null);
          handleSubmit("/update");
        }}
      />
    ) : null;

  // ── Live answer at the bottom of the transcript ───────────────────────────
  const renderStream = () => {
    if (!isRunning && !currentTokens) return null;
    const lines: string[] = [];
    for (const l of stream.answer ? stream.answer.split("\n") : []) {
      if (!l) { lines.push(""); continue; }
      for (let c = 0; c < l.length; c += innerStreamW) lines.push(l.slice(c, c + innerStreamW));
    }
    const shown = lines.slice(Math.max(0, lines.length - maxStreamLines));
    if (!stream.thought && shown.length === 0) return null;
    const thread = <Text color={theme.thread}>│ </Text>;
    return (
      <Box flexDirection="column" flexShrink={0}>
        {items.length > 0 && <Text color={theme.thread}>│</Text>}
        <Box>
          <Text color={theme.primary}>{ICON.agent} </Text>
          <Text color={theme.textMuted}>localcode</Text>
        </Box>
        {stream.thought && (stream.thinkingNow || shown.length === 0) ? (
          <Box>
            {thread}
            <Box flexGrow={1} minWidth={0}>
              <Text color={theme.textFaint} italic wrap="truncate-start">{ICON.thought} {stream.thought}</Text>
            </Box>
          </Box>
        ) : null}
        {shown.map((line, i) => (
          <Box key={i}>
            {thread}
            <Text color={theme.text} wrap="truncate-end">{line || " "}</Text>
            {i === shown.length - 1 && <Text color={theme.primary}>{ICON.cursor}</Text>}
          </Box>
        ))}
      </Box>
    );
  };

  // ── A command that is running right now, with its output as it arrives ────
  const renderLiveOutput = () => {
    if (!liveOutput) return null;
    const lines = liveOutput.text.replace(/\r/g, "").split("\n").filter((l, i, a) => l || i < a.length - 1);
    const shown = lines.slice(-LIVE_OUTPUT_LINES);
    return (
      <Box flexDirection="column" flexShrink={0}>
        {items.length > 0 && <Text color={theme.thread}>│</Text>}
        <Box>
          <Box flexShrink={0}>
            <Text color={theme.thread}>{ICON.tool} </Text>
          </Box>
          <Box flexGrow={1} minWidth={0}>
            <Text color={theme.text} wrap="truncate-end">{liveOutput.title}</Text>
          </Box>
          <Box flexShrink={0} marginLeft={2}>
            <Text color={theme.primary}>running</Text>
          </Box>
        </Box>
        {shown.length > 0 && (
          <Box
            flexDirection="column"
            borderStyle={THREAD_BORDER}
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={theme.thread}
            paddingLeft={4}
          >
            {lines.length > shown.length && (
              <Text color={theme.textFaint}>{ICON.ellipsis} {lines.length - shown.length} earlier lines</Text>
            )}
            {shown.map((l, i) => (
              <Text key={i} color={theme.textDim} wrap="truncate-end">{l || " "}</Text>
            ))}
          </Box>
        )}
      </Box>
    );
  };

  // ── Transcript ─────────────────────────────────────────────────────────────
  // Nothing inside the viewport may set overflow="hidden": Ink 4 replaces the
  // active clip with the innermost one instead of intersecting them, so a
  // clipped row would paint outside the viewport. Rows stay one line with
  // <Text wrap="truncate-…"> instead.
  const renderTranscript = () => (
    <Box flexDirection="column" flexGrow={1} minHeight={0}>
      <Box
        ref={viewportRef}
        flexGrow={1}
        minHeight={0}
        flexDirection="column"
        justifyContent="flex-end"
        overflow="hidden"
      >
        <Box
          ref={contentRef}
          flexDirection="column"
          flexShrink={0}
          width={contentW}
          marginBottom={-Math.max(0, safeOffset - win.linesBelow)}
        >
          <HitClip.Provider value={viewportRef}>
            {items.slice(win.start, win.end).map((it, j) => (
              <HistoryItem
                key={it.msg.id}
                find={findMark(win.start + j)}
                item={it}
                model={llm.model}
                mode={mode}
                debugMode={mode === "debug"}
                width={contentW}
                onAction={onRowAction}
              />
            ))}
          </HitClip.Provider>
          {renderLiveOutput()}
          {renderStream()}
        </Box>
      </Box>
      {safeOffset > 0 && <BelowNotice lines={safeOffset} onClick={() => scrollTo(0)} />}
    </Box>
  );

  // ── Session header (narrow terminals; wide ones have the sidebar) ─────────
  const renderHeader = () => {
    const first = messages.find((m) => m.type === "text" && m.content.startsWith("> "));
    const title = first ? first.content.slice(2).trim().replace(/\s+/g, " ") : "New session";
    const ctx = contextTokens
      ? contextLimit
        ? `${formatTokens(contextTokens)} / ${formatTokens(contextLimit)}`
        : `${formatTokens(contextTokens)} tokens`
      : "";
    const ctxColor =
      contextShare === null ? theme.textFaint
      : contextShare >= 0.95 ? theme.error
      : contextShare >= CONTEXT_WARN ? theme.warn
      : theme.textFaint;
    return (
      <Box paddingX={1} marginBottom={1} flexShrink={0}>
        <Box flexGrow={1} minWidth={0}>
          <Text wrap="truncate-end">
            <Text color={theme.textFaint}>session  </Text>
            <Text color={theme.textBright}>{title}</Text>
          </Text>
        </Box>
        {ctx && (
          <Box flexShrink={0}>
            <Text color={ctxColor}>   {ctx}</Text>
          </Box>
        )}
      </Box>
    );
  };

  // ── Start screen ───────────────────────────────────────────────────────────
  const renderSplash = () => {
    const pageRows = termRows - (updateInfo ? 1 : 0);
    const pickerRows = showPicker ? Math.min(slashCmds.length, PICKER_ROWS) + 2 : 0;
    const tipRows = 2;
    const free = pageRows - promptRows - pickerRows - 1 /* footer */;
    const bigLogo = termCols >= LOGO_WIDTH + 4 && free >= LOGO_HEIGHT + 2 + tipRows;
    const smallLogo = !bigLogo && free >= 2 + tipRows;
    const showTip = free >= tipRows + (bigLogo ? LOGO_HEIGHT + 2 : smallLogo ? 2 : 0);
    return (
      <Box flexDirection="column" width={termCols} height={termRows}>
        {renderUpdateBanner()}
        <Box
          flexGrow={1}
          minHeight={0}
          flexDirection="column"
          alignItems="center"
          justifyContent="center"
          overflow="hidden"
        >
          {(bigLogo || smallLogo) && (
            <Box marginBottom={bigLogo ? 2 : 1} flexShrink={0}>
              <Logo big={bigLogo} />
            </Box>
          )}
          {renderPrompt(splashPanelW)}
          {showPicker && (
            <Box width={splashPanelW} flexDirection="column" flexShrink={0}>
              <CommandPicker
                commands={slashCmds}
                selectedIdx={pickerIdx}
                width={splashPanelW}
                title={argComp?.title}
                onHover={setPickerIdx}
                onPick={pickCommand}
              />
            </Box>
          )}
          <Box width={splashPanelW} flexShrink={0}>
            {renderFooter(splashPanelW)}
          </Box>
          {showTip && (
            <Box marginTop={1} flexShrink={0}>
              {canContinue ? (
                <Box width={splashPanelW} justifyContent="center">
                  <Text wrap="truncate-end">
                    <Text color={theme.warn}>tip  </Text>
                    <Text color={theme.textMuted}>/continue</Text>
                    <Text color={theme.textFaint}> picks up your last session in this folder</Text>
                  </Text>
                </Box>
              ) : (
                <Tip width={splashPanelW} />
              )}
            </Box>
          )}
        </Box>
      </Box>
    );
  };

  if (showSplash) return renderSplash();

  return (
    <Box flexDirection="row" width={termCols} height={termRows}>
      {/* ── Main column ── */}
      <Box flexDirection="column" width={mainW} height={termRows} paddingX={1}>
        {renderUpdateBanner()}
        {showHeader && renderHeader()}

        {helpOpen || infoPopup || paletteOpen || settingsOpen ? (
          <Box flexGrow={1} minHeight={0} flexDirection="column" justifyContent="flex-end">
            {helpOpen ? (
              <HelpOverlay termCols={contentW} maxRows={overlayRows} />
            ) : settingsOpen ? (
              <SettingsPanel
                width={contentW}
                maxRows={overlayRows}
                onAction={onSettingAction}
                onChanged={onSettingChanged}
                onClose={() => setSettingsOpen(false)}
              />
            ) : paletteOpen ? (
              <CommandPalette
                width={contentW}
                maxRows={overlayRows}
                commands={allSlashCmds}
                sessions={cm.listSessions()}
                loadModels={() => LLMRouter.listModels(llm)}
                loadFiles={() => listCwdFiles(cwd)}
                currentModel={llm.model}
                onPick={onPalettePick}
                onCancel={() => setPaletteOpen(false)}
              />
            ) : (
              <InfoPopup
                title={infoPopup!.title}
                content={infoPopup!.content}
                scroll={infoScroll}
                maxRows={overlayRows}
                termCols={contentW}
              />
            )}
          </Box>
        ) : (
          renderTranscript()
        )}

        {/* Approval: the same labelled frame as the prompt, in brass — it needs you */}
        {confirm && !helpOpen && !infoPopup && (
          <Box marginTop={1} flexShrink={0}>
            <Fieldset
              width={contentW}
              color={confirm.dangerous ? theme.error : theme.warn}
              title={[
                {
                  text: confirm.dangerous ? `${ICON.danger} dangerous` : "permission",
                  color: confirm.dangerous ? theme.error : theme.warn,
                },
                // Asked by a subagent of this turn, not the agent itself.
                ...(confirm.subagent ? [{ text: ` from subagent ${confirm.subagent}`, color: theme.textMuted }] : []),
              ]}
              footer={[
                { text: "y", color: theme.textBright },
                { text: " allow   ", color: theme.textMuted },
                ...(offersTrust(confirm)
                  ? [
                      { text: "t", color: theme.textBright },
                      { text: " trust this folder   ", color: theme.textMuted },
                    ]
                  : []),
                ...(cardRuleHint
                  ? [
                      { text: "a", color: theme.textBright },
                      { text: ` always allow ${cardRuleHint}   `, color: theme.textMuted },
                    ]
                  : []),
                { text: "n", color: theme.textBright },
                { text: " deny", color: theme.textMuted },
              ]}
            >
              <Text color={theme.textBright} wrap="truncate-end">
                {/* Paths inside the project read relative, as everywhere else. */}
                {confirm.reason.split(cwd + (cwd.endsWith("\\") || cwd.endsWith("/") ? "" : sep)).join("")}
              </Text>
              {cardHunks && (
                <Box marginTop={1} flexDirection="column" flexShrink={0}>
                  <HunkList hunks={cardHunks} on={hunkPick.on} focus={hunkPick.focus} maxLines={confirmDiffMaxLines - 1} />
                  <Text wrap="truncate-end">
                    <Text color={theme.textBright}>space</Text>
                    <Text color={theme.textMuted}> take or leave   </Text>
                    <Text color={theme.textBright}>{ICON.upDown}</Text>
                    <Text color={theme.textMuted}> change   </Text>
                    {(() => {
                      const taken = hunkPick.on.filter(Boolean).length;
                      return taken === 0
                        ? <Text color={theme.warn}>no change taken, n denies</Text>
                        : <Text color={theme.textDim}>{taken} of {cardHunks.length} changes</Text>;
                    })()}
                  </Text>
                </Box>
              )}
              {confirm.diffPreview && !cardHunks && (
                <Box marginTop={1}>
                  <DiffView
                    filePath={confirm.diffPreview.filePath}
                    oldLines={confirm.diffPreview.oldLines}
                    newLines={confirm.diffPreview.newLines}
                    startLine={confirm.diffPreview.startLine}
                    contextBefore={confirm.diffPreview.contextBefore}
                    contextAfter={confirm.diffPreview.contextAfter}
                    maxLines={confirmDiffMaxLines}
                    width={contentW - 4}
                    bodyOnly
                  />
                </Box>
              )}
            </Fieldset>
          </Box>
        )}

        {connectPopup && (
          <ConnectPopup
            width={contentW}
            onConnect={(provider, baseURL) => {
              cm.setLLM({ provider: provider as any, baseURL });
              setConnectPopup(false);
              addMsg({ type: "done", content: `Connected to ${provider} at ${baseURL}` });
            }}
            onCancel={() => setConnectPopup(false)}
          />
        )}
        {modelPicker && (
          <ModelPicker
            width={contentW}
            models={modelList}
            loading={modelLoading}
            currentModel={llm.model}
            mode={mode}
            onSelect={(model) => {
              setModelPicker(false);
              setModelForMode(model);
            }}
            onCancel={() => setModelPicker(false)}
          />
        )}
        {btw.view && (
          <BtwCard
            width={contentW}
            maxRows={Math.min(16, Math.max(3, overlayRows - 6))}
            view={btw.view}
            onPage={btw.page}
            onClose={btw.close}
          />
        )}
        {rewindOpen && (
          <RewindPicker
            width={contentW}
            items={rewindItems()}
            preview={rewindPreview}
            onApply={(id, how, overwrite) => {
              setRewindOpen(false);
              applyRewind(id, how, overwrite);
            }}
            onCancel={() => setRewindOpen(false)}
          />
        )}
        {filePicker && (
          <FilePicker
            width={contentW}
            files={fileList}
            onSelect={async (path) => {
              setFilePicker(false);
              const att = await loadAttachment(path, cwd);
              if (att) setAttachments((prev) => [...prev, att]);
            }}
            onCancel={() => setFilePicker(false)}
          />
        )}
        {historySearch && (
          <HistorySearch
            width={contentW}
            maxRows={Math.min(14, overlayRows)}
            history={history}
            onPick={(text) => {
              setHistorySearch(false);
              setEditor(text);
              setHistIndex(-1);
            }}
            onCancel={() => setHistorySearch(false)}
          />
        )}
        {showPicker && (
          <CommandPicker
            commands={slashCmds}
            selectedIdx={pickerIdx}
            width={contentW}
            title={argComp?.title}
            onHover={setPickerIdx}
            onPick={pickCommand}
          />
        )}

        {/* The threads this session coordinates (/threads): the plan, and where each one stands. */}
        {!infoPopup && !helpOpen && !paletteOpen && !settingsOpen && !showSplash && threads && (
          <Box marginTop={1} flexShrink={0}>
            <ThreadsLine view={threads} width={contentW} />
          </Box>
        )}
        {/* The chat's goal (/goal): what it works toward, where it stands, its budget. */}
        {!infoPopup && !helpOpen && !paletteOpen && !settingsOpen && !showSplash && goal && (
          <Box marginTop={1} flexShrink={0}>
            <GoalLine goal={goal} width={contentW} />
          </Box>
        )}
        {/* Dictation (/voice): recording or transcribing, and how to stop it. */}
        {!infoPopup && !helpOpen && !paletteOpen && !settingsOpen && voiceView && (
          <Box marginTop={1} flexShrink={0}>
            <VoiceLine view={voiceView} width={contentW} />
          </Box>
        )}
        {!infoPopup && !helpOpen && !paletteOpen && !settingsOpen && queuedRows(queue) > 0 && (
          <Box marginTop={1} flexShrink={0}>
            <QueuedMessages
              queue={queue}
              width={contentW}
              onTakeBack={(i) => {
                const text = takeBackQueued(i);
                if (text !== null) setEditor(text);
              }}
            />
          </Box>
        )}
        {!infoPopup && !helpOpen && !paletteOpen && !settingsOpen && (
          <Box marginTop={1} flexShrink={0}>
            {find ? <FindBar width={contentW} state={find} count={findHits.length} at={find.at} /> : renderPrompt(contentW)}
          </Box>
        )}
        {renderFooter(contentW)}
        {statusCfg.enabled && (
          <StatusLine
            width={contentW}
            config={statusCfg}
            info={{
              model: llm.model,
              provider: providerName,
              mode,
              cwd,
              projectDir: startCwd,
              branch,
              contextTokens,
              contextLimit,
              tokensPerSec: lastSpeed,
              thinking: thinkingStatus(thinkingNow, thinkSupport),
              version: getAppVersion(),
              status: agentStatus,
            }}
          />
        )}
      </Box>

      {/* ── Session sidebar ── */}
      {showSidebar && (
        <Sidebar
          width={SIDEBAR_WIDTH}
          height={termRows}
          messages={messages}
          contextTokens={contextTokens}
          contextLimit={contextLimit}
          model={llm.model}
          provider={providerName}
          mode={mode}
          nativeTools={nativeTools}
          rules={rules}
          background={background}
        />
      )}
    </Box>
  );
};

// Ids must stay unique across sessions: /session load brings back messages
// with ids from an earlier run, and React keys items by id.
let _id = 0;
const ID_PREFIX = Date.now().toString(36);
function nextId(): string {
  return `${ID_PREFIX}-${++_id}`;
}

/**
 * A tool call the model is still writing — a long write_file can stream for
 * minutes, and without this the UI just said "Working…" the whole time.
 */
function toolDraft(response: string): { label: string; chars: number } | null {
  const at = response.search(/\{\s*"tool"\s*:/)
  if (at === -1) return null
  const body = response.slice(at)
  const tool = /"tool"\s*:\s*"([\w-]+)"/.exec(body)?.[1]
  if (!tool) return null
  const path = /"path"\s*:\s*"([^"]+)"/.exec(body)?.[1]
  const verb: Record<string, string> = {
    write_file: "Writing",
    append_file: "Appending to",
    edit_file: "Editing",
    run_shell: "Preparing a command",
  }
  // The path is still JSON-escaped here ("C:\\\\dir\\\\file"): any run of backslashes is a separator.
  const name = path ? path.replace(/\\+/g, "/").split("/").pop() : ""
  const label = verb[tool] ? `${verb[tool]}${name && tool !== "run_shell" ? " " + name : ""}` : `Preparing ${tool}`
  return { label, chars: body.length }
}

/** "↓ 42 lines below   esc  back to the latest", clickable. */
const BelowNotice: React.FC<{ lines: number; onClick: () => void }> = ({ lines, onClick }) => {
  const [ref, hover] = useHitbox({ onClick });
  const t = useTween(hover ? 1 : 0, 120);
  return (
    <Box ref={ref} paddingX={1} flexShrink={0}>
      <Text wrap="truncate-end">
        <Text color={mix(theme.textFaint, theme.primary, t)}>{ICON.down} </Text>
        <Text color={mix(theme.textMuted, theme.textBright, t)}>{lines} lines below</Text>
        <Text color={theme.textFaint}>   {hover ? "click or esc" : "esc"}  back to the latest</Text>
      </Text>
    </Box>
  );
};

/** "Update available 0.8.1 → 0.9.0   /update installs it", clickable. */
const UpdateBanner: React.FC<{ current: string; latest: string; onClick: () => void }> = ({ current, latest, onClick }) => {
  const [ref, hover] = useHitbox({ onClick });
  const t = useTween(hover ? 1 : 0, 120);
  return (
    <Box ref={ref} paddingX={1} flexShrink={0}>
      <Text wrap="truncate-end">
        <Text color={theme.warn}>Update available  </Text>
        <Text color={theme.textMuted}>{current} → {latest}</Text>
        <Text color={theme.textFaint}>   </Text>
        <Text color={mix(theme.textBright, theme.primaryBright, t)}>/update</Text>
        <Text color={theme.textFaint}>{hover ? "  click to install it now" : " installs it"}</Text>
      </Text>
    </Box>
  );
};
