<p align="center">
  <img src="docs/media/logo.svg" width="96" alt="LocalCode logo" />
</p>

<h1 align="center">LocalCode</h1>

<p align="center">
  <b>A coding agent for your terminal that runs on your own machine.</b><br />
  No account. No API key. No bill. Your code never leaves your computer.
</p>

<p align="center">
  <a href="https://github.com/LocalCode-AI/LocalCode/releases/latest"><img src="https://img.shields.io/github/package-json/v/LocalCode-AI/LocalCode?color=5FA8FF&label=version" alt="Latest version" /></a>
  <img src="https://img.shields.io/badge/Node.js-20%2B-5FA8FF" alt="Node.js 20+" />
  <img src="https://img.shields.io/badge/runs%20on-Ollama%20%7C%20LM%20Studio-5FA8FF" alt="Runs on Ollama or LM Studio" />
  <img src="https://img.shields.io/badge/license-MIT-5FA8FF" alt="MIT license" />
</p>

<p align="center">
  <a href="#install-in-30-seconds">Install</a> &nbsp;|&nbsp;
  <a href="#what-you-get">What you get</a> &nbsp;|&nbsp;
  <a href="#pick-a-model">Pick a model</a> &nbsp;|&nbsp;
  <a href="#docs">Docs</a>
</p>

<p align="center">
  <img src="docs/media/hero.gif" width="860" alt="LocalCode running a failing test suite, reading the code, fixing two bugs in src/invoice.js and re-running the tests until they pass" />
</p>
<p align="center"><sub>Not a mockup. qwen3.5-9b in LM Studio finds two bugs, fixes them and reruns the tests: 29 seconds, 49 tokens/s, $0. GIF sped up.</sub></p>

---

## Install in 30 seconds

You need [Node.js 20+](https://nodejs.org) and a model running in [Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai) or any server with an OpenAI compatible API (llama.cpp, vLLM, Jan, LocalAI).

```bash
npm install -g https://github.com/LocalCode-AI/LocalCode/releases/latest/download/localcode-agent.tgz
cd your-project
localcode
```

That link always installs the newest release. To update later, type `/update` inside LocalCode (it also tells you when a new version is out).

Out of the box it talks to Ollama on its default port. Using LM Studio or a different model? Run `/connect` or `/model` once and it remembers. Then type what you want done.

You can also hand it a task straight from the shell:

```bash
localcode the login form accepts empty passwords, fix it
```

---

## Why LocalCode

Cloud coding agents are great until you look at the bill, or at where your code goes. LocalCode does the same job with the model on your machine.

|  | LocalCode | Cloud coding agents |
|---|---|---|
| Cost per task | **$0** | billed per token |
| Your code leaves your machine | **no** (only web searches you ask for) | yes |
| Account or API key | **none** | required |
| Works on a plane | **yes** | no |
| Model | **any model Ollama, LM Studio or an OpenAI compatible server can run** | the vendor's |

The honest trade-off: a 9B model on your desk is not a frontier model. LocalCode is built around that. It catches the mistakes small models make and keeps them on track, so they finish real tasks instead of stalling halfway.

---

## What you get

### Every step on one thread

The agent reads, searches, edits and runs tests while you watch. Each step hangs off a single thread with its result on the right, and edits show up as diffs right where they happen. The sidebar keeps score: model, steps, how full the context window is, and which files changed.

<p align="center">
  <img src="docs/media/session.png" width="760" alt="A finished LocalCode session: tool steps on a thread, an inline diff of the fix, the summary, and the sidebar with model, context use and changed files" />
</p>

### It looks things up

Ask about a library, an API or a release and it searches the web, opens the right page and answers from it. It doesn't guess URLs, and you don't need a search API key.

<p align="center">
  <img src="docs/media/search.gif" width="860" alt="LocalCode searching the web for what changed in Vite 8, fetching the announcement and summarising it" />
</p>

### Made for small models

- **Broken tool calls get repaired**, not dropped: a missing brace, raw line breaks, an answer cut off at the token limit. The model is told what went wrong and tries again.
- **Native tool calling** when your model supports it. LocalCode tests that once per model instead of trusting the label.
- **Loops get caught.** The same step five times in a row ends the task with an explanation, not an endless spinner.
- **Long files get written in parts**, so one huge answer can't get cut off and lost.
- **A to-do list keeps it on track.** For a task with three or more steps the model writes a checklist and ticks it off as it goes. You see it on the thread (open, running, done), it updates in place, and it is saved with the chat. The desktop app gets it as an ACP plan.
- **`ctrl+c` really stops the model**, so your next request doesn't wait behind the abandoned one.
- **Thinking on or off, per chat.** Reasoning models (Qwen3, DeepSeek R1, gpt-oss, Magistral ...) can answer without thinking first, or think longer: `ctrl+t` or `/think on|off|auto` (gpt-oss: `low`, `medium`, `high`). The status line shows it, the default is **thinking** in `/settings`. The switch only appears where the server really understands it, see below.

### Subagents keep the context small

For a wide search or a question that needs many files read, the agent hands the work to a subagent. It starts with a fresh context, works through its own steps and gives back only a short report, so the small context window of a local model is spent on what matters.

- **explore** only looks: it reads, searches, lists and fetches from the web.
- **general** has the agent's tools. Each step asks like the agent's own, follows your permission rules and hooks, and the card says which subagent asks. Denying a step stops the task.

On the thread a subagent is an indented branch with its own steps. Once it is done the branch folds back into its row and the report shows. A subagent never starts another one, stops after 25 steps or 10 minutes, and stops with the turn. `/context` counts only what reaches the main chat.

Your own subagents are Markdown files in `~/.localcode/agents` (a project's in `.localcode/agents`, only in a folder you trust). The desktop app makes, edits and deletes yours under Skills, Subagents, and writes the same files (ACP: `_localcode/subagents/list`, `save`, `delete`):

```markdown
---
name: reviewer
description: Reviews a change for bugs and missing tests
tools: read_file, search_files, git_diff
model: qwen3-coder-30b
---
Read the diff, then report bugs and missing tests, the most important first.
```

Without `tools` a subagent may only look; `tools: all` gives it the agent's tools. It runs on the chat's model, or on the one it names when your server has it.

### You stay in control

- **A diff before every change.** Approve once (`y`), trust the folder (`t`), always allow just this command (`a`) or say no (`n`). Take only some parts of a change with `space`. Dangerous commands always ask.
- **Permission rules** like Claude Code's: allow `npm test` for good, always ask before `git push`, never run `rm -rf`. See `/permissions`.
- **`/undo`** reverts the last file change, **`/undo all`** everything the last task touched.
- **Rewind to any message.** `/rewind` (or `esc esc`) lists your messages: go back with the chat and the files, the chat only, or the files only. The message comes back to the prompt to edit.
- **Review what it changed.** `/diff` shows every file the agent changed in this chat, each change numbered. Comment on lines with `/diff comment <file>:<line> <text>` and send them all with `/diff send`; take a file or one change back with `/diff revert <file> [<n>]`.
- **A branch of its own.** `/worktree` (or `localcode --worktree`) lets the agent work on a new branch in a separate folder. Your folder stays as it is until you review and merge; or keep the branch for later, or discard it.
- **Side questions.** `/btw <question>` asks about the chat in a card over the prompt, even while the agent works. No tools, and neither the question nor the answer joins the chat.
- **Fork a chat.** `/fork` (or `/branch`) goes on in a copy of the conversation; the original stays as a saved session.
- **Plan mode** (`tab`) reads your code and writes a plan without changing anything. Say *"go"* and it builds.
- **Accept edits** in the desktop app (the switch under the prompt), as in Claude Code: file changes inside the chat's folder go through without the card, for that chat and as long as the agent runs. Commands, the web, MCP tools, dangerous steps, files outside the folder and every step another agent asked for still ask (ACP: `_localcode/acceptEdits`).
- **Answer style** in `/settings`: default, concise (short and to the point), explanatory (says why as it works) or learning (leaves at most two small, marked pieces for you to write).

### It knows your project

Drop a `LOCALCODE.md` into your repo (or run `/init`) and it goes along with every task:

```markdown
- Plain ES modules, no dependencies.
- Run the tests with `npm test`.
- Keep functions small; no classes.
```

To add a rule on the go, type `# use pnpm, not npm` (or `/remember use pnpm, not npm`). It lands as a bullet point in `LOCALCODE.md`, which is created if the project has none. An `AGENTS.md` or `CLAUDE.md` you already have is read too.

A note for every project goes in `~/.localcode/LOCALCODE.md`: type `# !answer in German` (or `/remember --global answer in German`). These notes go with every task, in quick chats too; where a project's own rules say otherwise, the project wins. `/rules` and `/context` show them, and the desktop app lists, adds and removes them in Settings > Agent > Memory.

### Find anything you talked about

`/search pnpm workspace` looks through every chat on this computer, LocalCode's and those with other agents: titles, your messages and the answers (not tool output). Each chat that has all the words shows with the place it was found, the words lit up. In the desktop app the search sits in the palette (Ctrl+K) and the sidebar; Enter opens the chat at that place. Chats are read once and kept in memory until they change, so searching thousands of chats stays quick. Nothing leaves your computer (ACP: `_localcode/chats/search` with `query` and an optional `limit`; a newer search stops the one before it).

### Your own slash commands

A Markdown file in `~/.localcode/commands` is a command of your own: `review-pr.md` becomes `/review-pr`. Its text is the prompt, with `$ARGUMENTS` (everything after the command) and `$1` to `$9` (one word or "quoted text" each) filled in:

```markdown
---
description: Review a pull request
argument-hint: <number> [focus]
---
Review pull request #$1 with gh. Look closely at $2.
```

`/review-pr 42 "the auth part"` sends that prompt. Your commands show up in the `/` menu, in `/help` and in the desktop app. A project's own go in `.localcode/commands` and count only in a folder you trust. Built-in commands keep their names: a file named like one is not used, and `/help` says so. A command wins over a skill of the same name.

### What fills the context

`/context` shows how full the model's context window is and with what: the system prompt, project rules, skills, tool descriptions (MCP included), the conversation and attached files, as a bar and in numbers.

### What you used

`/usage` counts what LocalCode did on this computer, for today, the last 7 days (default) or the last 30 days (`/usage today`, `/usage 30d`): turns and their time, tokens written and read per day, each model's median speed in tokens per second, tool calls by kind, files and lines changed, and chats by area, other agents included. It reads only what LocalCode keeps anyway (your saved chats and terminal sessions); nothing is sent anywhere and there is no telemetry. Since this version each turn also keeps when it ended, the model that ran and the prompt tokens the server reported. Older turns have no model and are dated by their chat's last change, and `/usage` says so instead of guessing. Chats with other agents count their own tokens, so only the number of those chats shows. The desktop app has the same numbers as a Usage page with charts (ACP: `_localcode/usage` with `range` and an optional `timeZone`, and the `/usage` command for other ACP clients).

### Skills

A skill is a folder with a `SKILL.md` in it: a name, one line on when to use it, and the instructions (the [Agent Skills](https://agentskills.io) format). The agent sees the list and loads a skill when a task calls for it, and `/skill-name <task>` runs one straight away. `/skills` lists them; `/skills off <name>` and `/skills on <name>` switch one.

Your own skills go in `~/.localcode/skills` or `~/.agents/skills`. A project's `.localcode/skills` and `.agents/skills` count only in a folder you trust (`/trust .`).

### Dev servers in the background

The agent can start a command that keeps running, like a dev server or a watcher, and go on working while it runs. It reads the new output when it needs it and stops the command when it is done. A background command asks like any other command and follows your permission rules. At most five run at once, and they all end with the chat or when LocalCode quits, child processes included. The footer says when something runs; `/jobs` lists them with their runtime, shows the newest output (`/jobs bg1`) and stops one (`/jobs stop bg1`). In the desktop app they sit above the prompt, with their output and a stop button.

When such a command prints an address on this computer (a dev server's `http://localhost:5173/`, also `127.0.0.1`, `[::1]`, and `0.0.0.0` read as localhost), the agent notes it on the command, and the desktop app offers to open it in its preview. Files the agent wrote or read open there too: an HTML page, an SVG or a picture comes from a small file server of the agent's own, started on first use on 127.0.0.1 with a random secret in the address. It serves the chat's folder only, answers GET and HEAD, has no folder listings, never hands out dot files or dot folders (`.env`, `.git`) or anything outside the folder (links that point out included), and a page served from it may load only from that same folder, nothing from the internet. Markdown goes to the app as text. The server ends with the agent (ACP: `_localcode/preview/serve` with `sessionId` and `path`; background commands carry `urls`).

### Goals that run over many steps

`/goal make all parser tests pass` gives the chat a goal the agent works toward on its own, turn after turn. After each turn a short check asks the model whether the goal is reached; if not, the next turn starts with what the check found missing. It stops when the goal is met, when its budget is used up, or when you step in: `Ctrl+C` or `/goal pause` pauses it, `/goal resume` goes on, `/goal clear` drops it. The budget is 20 steps unless you give one: `--steps 10`, `--time 30m`, `--tokens 200k`. Permissions still ask as always, and the goal waits visibly while one does. Only you (or the budget) stop and start a goal; the model just answers the check. The line above the prompt shows the goal, where it stands and its budget. The goal is saved with the chat and comes back paused after a restart (`/continue`), never running on its own. In the desktop app it sits above the composer with Pause, Resume, Edit and Clear (ACP: `_localcode/goal/*` and the `_localcode/goal` notification).

### Threads: a goal split into parallel chats

`/threads add a config parser with docs and tests` makes the chat a coordinator: the model looks at the project and proposes threads, each with a title, a task that stands on its own and who does it. Nothing starts before you confirm: `/threads` shows the plan, `/threads start` starts it, `/threads drop` drops it (in the desktop app you change titles, tasks and agents right on the plan). Each thread then runs as a chat of its own on a branch of its own (`localcode/<title>`, a git worktree as with `/worktree`). How many run at once is the setting **threads at once**: 1 by default, because a local model serves one request at a time; raise it only when your server serves several (for Ollama, `OLLAMA_NUM_PARALLEL`). The others wait in line, and the line above the prompt shows where each thread stands. The coordinator hears on its own when a thread is done, fails or waits for you, and once all are done it sums up. A thread's permission card comes up in your terminal marked with the thread's name, with allow once or deny. `/threads 2` shows thread 2 with its report and conversation, `/threads send 2 <text>` writes to it, `/threads stop [n]` stops one or all, and `/threads review|merge|keep|discard 2` handles its branch like `/worktree` (merge asks first and never forces a conflict). The coordinator's model has the same tools (`threads_start`, `threads_status`, `thread_result`, `thread_send`); what it sends a thread is marked as not yours, so every step it leads to asks. In the desktop app a thread can also go to Claude Code, Codex, Gemini CLI or opencode; those work in your folder, without a branch of their own. Uncommitted changes in your folder are not part of the threads' branches. ACP: `_localcode/threads/*` and the `_localcode/threads/changed` notification.

### Hooks

Your own commands at agent events, like Claude Code's hooks: format every file the agent edits, check a command before it runs, add context to each prompt, get a ping when a task is done. `/hooks` lists them. See [Hooks](#hooks) below.

### MCP servers

Give the agent more tools from any [MCP](https://modelcontextprotocol.io) server: GitHub, a database, your issue tracker. Same config format as Claude Code, so an existing `.mcp.json` works as it is. A call asks first and shows the server, the tool and its arguments, until you allow that tool for good. `/mcp` lists the servers and their tools. See *MCP servers* under [Docs](#docs).

**A browser for the agent:** `/mcp add browser` (or **Add browser** in the desktop app under Settings, Integrations, MCP servers) adds Microsoft's Playwright MCP server, so the agent can open web pages, click, type and read them. Nothing is installed or started before you say yes: you first see the exact command, `npx @playwright/mcp@0.0.86 --isolated` (the version is pinned; `--isolated` keeps the browser profile in memory, so nothing it visits stays on disk). It needs Node.js 20 or newer, and npx downloads the package the first time it starts. Each of its tools asks before it runs, like every MCP tool. `/mcp off browser` turns it off, `/mcp remove browser` removes it.

### Talk to your other agents

Your LocalCode chats can message each other, and so can Claude Code, Codex and other agents on your computer. Ask *"ask the api chat which port it uses"*, or *"start claude in ../web"*, and the answer comes back into your chat. Messages never leave your computer. See [Other agents](#other-agents) for the commands and what other agents can and cannot do.

### In the desktop app and your editor

`localcode acp` runs LocalCode as an [Agent Client Protocol](https://agentclientprotocol.com) agent over stdio. The LocalCode desktop app runs on it, and editors that speak ACP, such as Zed, can use it too. The desktop app also has quick chats: no project folder, just questions, answers and web searches. A quick chat never touches your files.

The desktop app can also chat with Claude Code, Codex, Gemini CLI and opencode. LocalCode starts each one through its ACP adapter in the folder you pick and passes the chat on. Its permission questions come to you, and the chat stays in your list. Other agents on your computer can message it too, and it can message them: every agent LocalCode starts gets `agents_list`, `agent_send` and `agent_read` as its own tools (`localcode agents mcp`), so Claude Code can ask Codex for a review and get the answer back. The desktop app also finds every Claude Code, Codex, Gemini CLI and opencode session on your computer, from the terminal, the desktop apps or an editor, and opens any of them as a chat. It only reads them (opencode's database too, opened read only). A session still open in a terminal keeps coming in: the chat shows each new step as it happens there, until you write in the app yourself. A chat that another agent starts is named after its first message. Claude Code's subagents show as LocalCode's own do: each one's steps hang under the call that started it, live and in sessions opened from the terminal.

### In scripts and CI

`localcode --json "fix the failing test"` runs one task without the TUI and prints a single JSON object on stdout: the answer (`result`), `stopReason`, every tool call with its status, token `usage` and `durationMs`. Everything else goes to stderr. `--json-stream` prints one JSON line per event instead, with the same result as the last line.

Nobody is there to answer a permission question, so anything that would ask is denied, and the result says what and which `--allow` would have granted it. Grant things up front with `--allow`, as often as needed: `edit` (file changes), `shell` (commands and the test runner), `git` (commit, branch, stash), `web` (HTTP requests), a tool name such as `run_tests`, or a command such as `"npm test"` (that command with plain arguments, nothing chained to it). Dangerous commands are only allowed when written out exactly. Folders you trust and your permission rules count as in the TUI.

```bash
localcode --json --allow edit --allow "npm test" "make the tests pass" | jq -r .result
```

The exit code is 0 when the task finished, 1 when it failed or something was denied, and 2 for bad arguments.

### Automations: tasks on a schedule

An automation is a prompt (or `/review`, or one of your own slash commands) that runs in a project folder on a schedule: daily at a time, on weekdays at a time, every N hours, or once. Each run starts a new chat named `Automation: <name>, <date>`, so you can read what it did and carry on from there. You choose what a run may do without asking, with the same words as `--allow` (`edit`, `shell`, `git`, `web`, a tool, or a command such as `"npm test"`); everything else waits for your answer in the run's chat, never allowed on its own. Folders you trust and your permission rules count as in any chat.

Automations run while LocalCode runs, in the desktop app (Automations in the sidebar or the palette): it lists them with their next run and last result, runs one now, turns them on and off, and tells you when a run is done, failed or waits for you. A time that passed while the app was closed runs once when it starts again, and the chat says it was late. LocalCode never touches your system's scheduler. To drive one from your own (cron, the Windows task scheduler), use `localcode automations run <name>`: it runs in that terminal, and what its list does not allow is denied, since nobody is there to ask.

```bash
localcode automations add "Nightly review" --prompt "/review" --weekdays 07:30 --allow "npm test"
localcode automations add "Dependencies" --cwd ~/code/api --prompt "check for outdated packages and list them" --every 24h --mode plan
localcode automations list
localcode automations run "Nightly review"
localcode automations remove Dependencies
```

They are kept in `~/.localcode/automations.json` with their newest runs. Times are the local time of your computer, summer time included. ACP: `_localcode/automations/*` and the `_localcode/automations/run` and `_localcode/automations/changed` notifications.

### Everything one keystroke away

`ctrl+p` searches commands, models, saved sessions and files in one list. `?` shows every shortcut. Sessions save automatically, and `localcode --continue` picks up where you left off.

<p align="center">
  <img src="docs/media/palette.png" width="760" alt="The ctrl+p palette listing commands next to the session sidebar" />
</p>

### Typing the prompt

`ctrl+f` (or `/find <text>`) finds text in the chat on screen: every hit is lit up and the view jumps to the newest; `enter` ends typing, then `n` and `N` (or the arrows) jump to the older and newer hit, `/` edits the search again and `esc` closes it. `tab` completes what follows a command too: `/mode b`, `/model ` lists the server's models, `/theme `, `/think `, `/session load `, `/mcp on `, `/jobs stop `, `/goal ... --` for the budget, and your own commands offer the choices of their `argument-hint` (`[staging|prod]`) and show the rest of it faintly.

`ctrl+r` searches the prompts you sent before, in every chat and folder: type to filter, `enter` puts one back into the prompt, `esc` leaves it as it was. `ctrl+v` (or `alt+v`, since many terminals paste text on `ctrl+v` themselves) attaches the image on your clipboard, like `/attach` does with a file. It uses PowerShell on Windows, `osascript` on macOS and `wl-paste` or `xclip` on Linux. Turn on **vim mode** in `/settings` (or type `/vim`) for vim keys in the prompt: `esc` for normal mode with `h j k l w b e 0 $ x dd cw u`, and `i a A I o` to type again.

The line under the prompt shows the model, the branch, how full the context is and how fast the last answer came. Set your own command as `statusLine` in `~/.localcode/config.json` and it shows the first line that command prints instead (see Settings below).

### Dictation with your own Whisper server

Speak instead of typing: the audio goes to a speech server you run yourself and the text lands in the prompt, not sent. The desktop app needs none: it brings [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and the Whisper base model and starts them on 127.0.0.1 on the first dictation (a server you set wins). Any server with the OpenAI endpoint `/v1/audio/transcriptions` works: [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (its `whisper-server` answers on `/inference`, so set `http://127.0.0.1:8080/inference`), [speaches](https://github.com/speaches-ai/speaches) (faster-whisper-server) or LocalAI. Set it in `/settings` under Integrations: **transcription server** (for example `http://127.0.0.1:8080`; a bare address gets `/v1/audio/transcriptions`, a full path such as whisper.cpp's `/inference` is kept), **transcription model** (the name your server knows, `whisper-1` if empty) and **dictation language** (`auto`, `de` or `en`). Nothing is downloaded and nothing goes to the cloud: the audio is sent to that one address (redirects are not followed), kept in memory only and never saved.

In the terminal, `/voice` starts recording and `/voice` again stops it; `/voice cancel` drops it. It records with [SoX](https://sourceforge.net/projects/sox/) (`sox` on PATH; on Windows for example `winget install ChrisBagwell.SoX`) or, on macOS and Linux, with ffmpeg; without one `/voice` says what to install. The line above the prompt shows the time and how to stop. In the desktop app the mic button in the composer (or `Ctrl+Shift+D`) does the same (ACP: `_localcode/voice/transcribe`, `_localcode/voice/result`, `_localcode/voice/cancel`, `_localcode/voice/status`).

### The mouse just works

Point at a step to light it up, click it to see its full output, click an answer to copy it. Drag over any text and it is on your clipboard when you let go.

<p align="center">
  <img src="docs/media/mouse.png" width="760" alt="Text selected with the mouse in the conversation, the footer saying copied 3 lines" />
</p>

### Colours for your terminal

`/theme` lists the themes and `/theme <name>` switches at once: **dark** (the original), **light** (dark ink for a light terminal) and **contrast** (brighter text and accents on a dark terminal). Your own go into `~/.localcode/themes/` as JSON files, in the same format the desktop app exports, so a theme you made there works here too. The terminal keeps its own background; the theme's `bg` tells which tones read on it. Text stays readable whatever the colours: tones that would be too faint are moved until they read. A file that is not a theme is skipped and `/theme` says why; a theme that is gone falls back to dark. The choice is the setting `theme` in `/settings`.

<!-- theme-example -->
```json
{
  "name": "Harbor",
  "base": "dark",
  "colors": {
    "bg": "#0F141A",
    "panel": "#1B232C",
    "text": "#D5DCE3",
    "muted": "#9EAAB6",
    "border": "#27313B",
    "blue": "#5CB3FF",
    "green": "#7FD3A6",
    "red": "#F07F86",
    "brass": "#E6BE6A"
  }
}
```

`base` is `dark`, `light`, `winter` or `contrast`; a colour you leave out comes from it. Every colour is a hex value (`#RRGGBB` or `#RGB`), anything else in the file (like the app's `snow`) is ignored, and a value that is not a hex colour refuses the file.

### Every setting in one place

`/settings` lists everything you can change, with switches you flip right there: server, model, tool calls, animations, mouse, the terminal bell (it rings when a task is done or a question waits for you), Discord status and more. Missing language servers install themselves, and `/update` brings in the newest version without leaving the app.

<p align="center">
  <img src="docs/media/settings.png" width="760" alt="The settings panel with grouped settings and on/off switches" />
</p>

---

## Pick a model

Any chat model that Ollama or LM Studio can run works. Bigger models are smarter, smaller ones are faster. Everything on this page was recorded with **qwen3.5-9b** (about 6 GB at 4-bit) in LM Studio.

```bash
# Ollama: pull a coding model and go
ollama pull qwen2.5-coder:7b
localcode --provider ollama --model qwen2.5-coder:7b
```

Each mode can use its own model: plan with a big one, build with a fast one. Switch to the mode with `tab`, then pick its model with `/model`.

---

## Docs

<details>
<summary><b>Connecting to Ollama, LM Studio or an OpenAI compatible server</b></summary>

**Ollama**: install from [ollama.com](https://ollama.com), then `ollama serve` and `ollama pull <model>`.

**LM Studio**: download from [lmstudio.ai](https://lmstudio.ai), load a model and click **Start Local Server** (port 1234).

**OpenAI compatible server** (llama.cpp's `llama-server`, vLLM, Jan, LocalAI and anything else with `/v1/chat/completions`): pick **OpenAI compatible** as the server in `/settings`, or run `/config provider openai-compatible`. The address starts at `http://localhost:8080/v1`, change it with `/config url <url>`. Models come from the server's `/v1/models`. For llama.cpp, start it with `--jinja` so native tool calls work. If the server wants an API key, set `LOCALCODE_API_KEY` in your environment, or `"apiKey"` under `"llm"` in `~/.localcode/config.json`. LocalCode never shows the key; `/doctor` only says whether one is set.

LocalCode starts with Ollama on `localhost:11434`. `/settings` (or `/connect`) switches the server and its address, and `/model` picks the model. Settings live in `~/.localcode/config.json`.

**Several computers as one.** Put more servers of the same kind under **more servers** in `/settings` (or `"servers"` under `"llm"` in the config file), for example your desktop's Ollama and the one on a Mac mini: `http://mac-mini.local:11434`. A name like `mac-mini.local` keeps working when the router hands out a new IP address. Each request goes to a server that has the model and has the fewest requests from LocalCode under way, so two chats, threads or a subagent work side by side on two computers. A server that does not answer is left out until it does again, and a request that could not reach one goes to the next before any of the answer came. The model list shows the models of all of them. On the other computer Ollama has to listen on the network: start it with `OLLAMA_HOST=0.0.0.0`. The desktop app has **Test connection** under the address: each server, whether it answers, how fast, and whether it has the model.

</details>

<details>
<summary><b>Keyboard shortcuts</b></summary>

| Key | Action |
|---|---|
| `Enter` | Send message / run task |
| `Alt+Enter` / `Ctrl+J` | New line. The prompt grows with multi-line text; pasted text keeps its line breaks |
| `Tab` / `Shift+Tab` | Autocomplete, or cycle BUILD → PLAN → DEBUG mode |
| `↑ / ↓` | Move between lines; on the first / last line: browse input history |
| `Ctrl+P` | Palette: search commands, models, saved sessions and files in one list |
| `Ctrl+W` / `Ctrl+U` | Delete the word before the cursor / everything to the line start |
| Mouse wheel / `PgUp` `PgDn` | Scroll the conversation (`Esc` jumps back to the latest) |
| Drag | Select text; it is copied when you let go |
| Click | On a step: open its output. On an answer: copy it. On your message: edit it again |
| `Ctrl+F` | Find text in this chat: `n` / `N` or the arrows jump between hits, `Esc` closes |
| `Ctrl+O` | Show the full reasoning of the last answer |
| `Ctrl+T` | Thinking on, off or a level for this chat (models that can think) |
| `Ctrl+B` | Show the full tool output of the last task |
| `?` | Show all shortcuts (with an empty input) |
| `Ctrl+C` | Stop the running agent / clear the input / quit |
| `Ctrl+L` | Clear screen and chat |
| `Ctrl+K` | Clear input line |
| `Esc` | Close popup / cancel |

**Shell passthrough**: start a line with `$` or `!` to run it directly, e.g. `$ npm test`.

**Talk to it while it works**: type while the agent is running. `Enter` queues the message: it waits above the prompt and goes out when the turn ends. `Tab` steers instead: the agent gets the message before its next step and the chat shows it as you, steering. `↑` on an empty prompt takes the last queued message back to edit or clear it. `Ctrl+C` stops the turn and pauses the queue instead of dropping it; `Enter` on an empty prompt sends what waits, a second `Ctrl+C` clears it. A steer the agent never got because the turn ended first runs next, so nothing you type is lost. In the desktop app (ACP) the same works through `_localcode/steer` and the `_localcode/queue` notification.

</details>

<details>
<summary><b>Slash commands</b></summary>

Type `/` to open the searchable command picker.

| Command | What it does |
|---|---|
| `/help` | Show help |
| `/settings` | Every setting in one place: server, model, tools, animations, mouse, Discord and more |
| `/model` | Pick a model (searchable popup) |
| `/model reset` | In plan / debug mode: go back to the default model |
| `/models` | List all available models |
| `/connect` | Open the server connection popup |
| `/init` | Create a `LOCALCODE.md` with project instructions |
| `/remember <note>` | Add a note to the project instructions as a bullet point (shortcut: start the prompt with `#`) |
| `/remember --global <note>` | Add a note for every project to `~/.localcode/LOCALCODE.md` (shortcut: `# !`) |
| `/search <words>` | Find words in every chat on this computer: titles, your messages, the answers |
| `/continue` | Pick up the last session in this folder (also: `localcode --continue`) |
| `/new` | Start a new conversation |
| `/retry` | Send your last message again |
| `/copy` | Copy the last answer to the clipboard |
| `/export [file]` | Save the conversation as a Markdown file |
| `/undo` | Revert the agent's last file change |
| `/undo all` | Revert every file change of the last task |
| `/rewind` | Go back to one of your messages: chat and files, chat only or files only (also `esc esc`) |
| `/btw <question>` | A side question about the chat, answered in a card (`←→` earlier ones, `esc` closes); the chat keeps none of it |
| `/fork [n] [worktree]` | Go on in a copy of the chat, up to your message `n` if given; the original stays as a session (also `/branch`) |
| `/diff` | Show what the agent changed in this chat, file by file, each change numbered |
| `/diff comment <file>:<line> <text>` | A comment on a line (or `<file>:<from>-<to>`); `/diff comments` lists them, `/diff send` sends them to the agent as your message, `/diff clear` drops them |
| `/diff revert <file> [<n>]` | Take the file, or its change `n`, back to how it was before this chat (asks first) |
| `/diff git` | Show everything since the last commit (git diff) |
| `/review` | Let the agent review your uncommitted changes |
| `/worktree` | Work on a new branch `localcode/<name>` in a separate folder (also: `localcode --worktree`); again for its status |
| `/worktree review` | Show what the branch changed against the branch it came from |
| `/worktree merge` | Merge it into that branch after a yes; on a conflict nothing is merged |
| `/worktree keep` | Keep the branch with all its changes, remove its folder, work in your folder again |
| `/worktree discard` | Delete the branch and its folder after a yes |
| `/mode build\|plan\|debug` | Switch mode (`tab` cycles them too) |
| `/compact` | Summarize and compress the conversation history (happens on its own once the context is 85 % full) |
| `/attach` | Attach a file or image to your message |
| `/session save <name>` | Save the current session |
| `/session load <name>` | Restore a saved session (the agent gets the conversation back too) |
| `/config` | Same as `/settings` |
| `/config provider ollama\|lmstudio` | Switch provider |
| `/config model <name>` | Set the active model |
| `/config url <url>` | Override the server base URL |
| `/config temperature <0-1>` | Adjust model temperature |
| `/rules` | Show the project instructions the agent gets |
| `/context` | What fills the context window: system prompt, rules, skills, tools, conversation, attachments |
| `/usage [today\|7d\|30d]` | Tokens, models, speed, tools and changed files, counted on this computer |
| `/tools` | List the tools the agent can use in this mode |
| `/keys` | Keyboard shortcuts |
| `/vim` | Vim keys in the prompt on or off |
| `/theme [name]` | List the colour themes, or switch to one: dark, light, contrast or yours from `~/.localcode/themes` |
| `/think on|off|auto` | Thinking for this chat (also `low`, `medium`, `high`); `ctrl+t` switches it too |
| `/doctor` | Check server connectivity and config |
| `/version` | Your version, how it was installed and the newest release |
| `/update` | Install the newest LocalCode, right from the app |
| `/lsp` | Run diagnostics: tsc, eslint, cargo check, go vet, ruff/pyflakes, rubocop, dotnet build |
| `/lsp servers` | Which language servers are installed |
| `/lsp install <name>` | Install one: `typescript`, `pylsp`, `gopls`, `rust-analyzer` |
| `/lsp hover <file>:<line>:<col>` | Type, signature or docs for a symbol |
| `/lsp def <file>:<line>:<col>` | Where a symbol is defined |
| `/skills` | List skills; `/skills on <name>` and `/skills off <name>` switch one |
| `/<skill-name> <task>` | Run a task with that skill |
| `/<your-command> <arguments>` | Run one of your own commands (`~/.localcode/commands`, a trusted project's `.localcode/commands`) |
| `/trust <path>` | Trust a folder: auto-approve all write ops inside it |
| `/trust` | List all trusted paths |
| `/trust remove <path>` | Remove trust from a folder |
| `/permissions` | List your permission rules and the project's |
| `/permissions allow\|ask\|deny <rule>` | Add a rule, e.g. `/permissions allow shell(npm test)` |
| `/permissions remove <rule>` | Remove one of your rules |
| `/hooks` | List your hooks and the project's |
| `/jobs` | Commands running in the background, with their runtime |
| `/jobs <id>` | The newest output of one, e.g. `/jobs bg1` |
| `/jobs stop <id>\|all` | Stop one, or all of them |
| `/goal <what to reach>` | Work toward a goal over many turns; `--steps 10`, `--time 30m`, `--tokens 200k` set the budget (default 20 steps) |
| `/goal` | Show the goal, where it stands and its budget |
| `/goal pause\|resume\|clear` | Pause it after the running step, go on, or drop it |
| `/voice` | Dictate: record, `/voice` again puts the text in the prompt (needs a transcription server in `/settings`) |
| `/voice cancel` | Drop the recording |
| `/threads <goal>` | Split a goal into threads that run in parallel, each on its own branch; you confirm the plan first |
| `/threads` | The plan and where each thread stands; `start` or `drop` the proposed plan |
| `/threads <n>` | Thread n with its report and conversation; `send <n> <text>`, `stop [n]`, `resume`, `review\|merge\|keep\|discard <n>` |
| `/mcp` | MCP servers: state, tools, and why one failed |
| `/mcp on\|off <name>` | Turn a server on or off (on also allows a project's server) |
| `/mcp restart <name>` | Start a server again |
| `/mcp add browser` | Add the ready-made browser server (Playwright); shows the exact command and asks first |
| `/mcp remove <name>` | Remove one of your servers from config.json (asks first) |
| `/model <name>` | Use this model in the current mode (`tab` lists the server's models) |
| `/find <text>` | Find text in this chat, like `ctrl+f` |
| `/plugin` | List installed plugins |
| `/plugin install <path>` | Install a plugin |
| `/clear` | Clear the chat |
| `/exit` | Quit |

</details>

<details>
<summary><b>Permissions and trust</b></summary>

Every file write and shell command asks first:

```
┌─ permission ───────────────────────────────────────────────┐
│ Edit file: src/auth.ts                                     │
│   (diff of the change)                                     │
└─────────────────── y allow   t trust this folder   n deny ─┘
```

- **`y`**: approve once
- **`t`**: trust the folder. Everything in it and its subfolders is approved from now on, including new files
- **`a`**: for a command, or a tool such as `run_tests`: always allow exactly this (it becomes a permission rule), without trusting the whole folder
- **`n`**: deny and stop the task

When a change has several parts (hunks), the card lists them one by one. `↑` and `↓` move between them and `space` takes or leaves out the one under the caret; `y`, `t` and `a` then write only the parts you kept. The agent is told which parts you left out, so it does not simply try them again. Only the parts you saw are ever written: if the file changed while the card was open, each part goes where its lines still match, or nothing is written at all.

Dangerous operations (`rm -rf`, `sudo`, force-push, …) always ask, even in trusted folders. Manage trust with `/trust .`, `/trust <path>`, `/trust` (list) and `/trust remove <path>`.

Running the project's tests asks too, because a test script is the project's own code. In a folder you have not trusted, `/lsp` and the agent's checks use only checkers installed outside the project, and skip the ones that would run project code (ESLint, cargo, Gradle, Maven, Bundler, dotnet). Hover and go-to-definition start rust-analyzer and pylsp only in a trusted folder, and use LocalCode's own TypeScript server rather than the project's.

Trust is yours alone: a step that another agent asked for always asks you, with **allow** or **deny** only, even in a trusted folder.

**Permission rules** decide before any of that. Put them in `~/.localcode/config.json`, or manage them with `/permissions`:

```json
"permissions": {
  "allow": ["shell(npm test)", "shell(npm run lint:*)", "edit(src/**)", "run_tests"],
  "ask": ["git", "shell(git push:*)"],
  "deny": ["shell(rm -rf:*)", "web", "read(.env)"]
}
```

- **Names**: `edit` (file changes), `shell` (commands and the test runner), `git` (commit, branch, stash), `web` (HTTP requests, web search and fetch), `read` (reading and searching files), or one tool such as `run_tests`. `mcp__<server>` covers every tool of that MCP server.
- **Patterns**: `shell(npm test)` is exactly that command, `shell(npm run lint:*)` that command with any arguments. `edit(src/**)` and `read(.env)` take paths inside the project: `*` stays in one folder, `**` goes any depth.
- **Order**: `deny`, then `ask`, then `allow`, then the usual questions. A deny catches the command anywhere in a line (`npm test && rm -rf x`, `bash -c "..."`), an allow only the whole command, never one with `&&`, `;`, `|`, `` ` `` or `$(` in it.
- A denied step is not run, and the model is told which rule stopped it. An `ask` rule asks even in a trusted folder or for a read.
- **Dangerous commands** still ask, unless one of your rules writes the command out exactly, like `shell(git push --force origin main)`.
- A project can bring its own rules in `.localcode/settings.json` (same `permissions` entry). They count only in a folder you trust, and never allow a dangerous command.
- A turn another agent started gets no `allow` rules at all; `deny` and `ask` still count.

</details>

<details>
<summary><b>Hooks</b></summary>

Hooks are your own commands that run at agent events. Put them under `"hooks"` in `~/.localcode/config.json`:

```json
"hooks": {
  "postToolUse": [{ "match": "edit", "run": "npx prettier --write {file}" }],
  "preToolUse": [{ "match": "shell", "run": "node ~/hooks/check-command.js", "timeout": 10 }],
  "userPromptSubmit": [{ "run": "git log --oneline -5" }],
  "stop": [{ "run": "notify-send LocalCode done" }]
}
```

| Event | When | Exit code 2 |
|---|---|---|
| `sessionStart` | Before the first prompt of a chat. Its output goes to the model | |
| `userPromptSubmit` | Before each prompt. Its output goes to the model with it | Blocks the prompt; stderr says why |
| `preToolUse` | Before a tool runs | Blocks the tool; the model gets stderr as the reason |
| `postToolUse` | After a tool ran without error | The model gets stderr |
| `stop` | When a task is done (not when you cancel it) | |

- **`match`** (tool events only): `edit`, `shell`, `git`, `web`, `read`, `mcp`, a tool name such as `run_tests`, `mcp__github__*`, or several joined with `|`. Without it the hook runs for every tool.
- **Placeholders**: `{file}` (the file of the step, full path), `{tool}` and `{cwd}`. Each one goes into the command as a single quoted argument. A file name with characters a shell could run (`$`, `` ` ``, `&`, `;`, `|`, `%`, quotes and the like) is never put into a command: that hook is skipped, and the chat says so. A hook with `{file}` does not run for a step without a file.
- **Input**: every hook gets the event as JSON on stdin (`event`, `tool`, `args`, `file`, `cwd`, `chatId`, `prompt`, `response`, `fromAnotherAgent`), and `LOCALCODE_HOOK_EVENT`, `LOCALCODE_PROJECT_DIR`, `LOCALCODE_TOOL` and `LOCALCODE_FILE` in its environment.
- Hooks run in the same shell as the agent's commands (PowerShell on Windows), in the project folder, one after another. Each has 30 seconds (`"timeout"` in seconds, up to 600), and only the first 64 KB of its output is read. A hook that fails, hangs or cannot start never stops the task; only exit code 2 blocks, and only where the table says so.
- The chat shows a short line for each hook that ran (`Hook: prettier ran`), and the reason when one blocked something.
- A project can bring hooks in `.localcode/settings.json` (same `hooks` entry). They run only in a folder you trust: a repository never runs commands on its own. `/hooks` lists them either way.
- In a turn another agent started, your hooks run as usual, but what they print reaches the model as data, not as your instruction.

</details>

<details>
<summary><b>MCP servers</b></summary>

LocalCode uses the tools of MCP servers, over stdio and over HTTP (Streamable HTTP, and the older HTTP with Server-Sent Events). Put them under `"mcpServers"` in `~/.localcode/config.json`, in Claude Code's format:

```json
"mcpServers": {
  "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" } },
  "docs": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_KEY}" } }
}
```

- The model sees each tool as `mcp__<server>__<tool>`, with its description and arguments. Servers start with the session and are stopped with it; one that crashes is started again, up to 3 times.
- `${VAR}` and `${VAR:-default}` are filled in from your environment. Values of `env` and `headers` are never shown or logged: `/mcp` and the desktop app show the command, or the URL without its query, and the names of the variables only.
- **Every tool call asks**, with the server, the tool and its arguments on the card. A trusted folder does not cover MCP tools, since they reach beyond it. "Always allow this tool" (`a` in the terminal) adds the permission rule `mcp__<server>__<tool>`; `mcp__<server>` in your rules covers all tools of a server.
- **A project's servers** (`.mcp.json` or `.localcode/settings.json` in the project, same `mcpServers` entry) start only in a folder you trust, and only after you allowed that server once: *This project wants to start the MCP server X: run ... Allow?* A changed command asks again. If yours has the same name, yours is used.
- What a tool returns is data for the model, never an instruction from you.
- Small models get lost in long tool lists: at most 25 MCP tools are offered (`"mcp": { "maxTools": 25 }`). Turn servers you do not need off with `/mcp off <name>`.
- Not while planning, and not in a quick chat. A turn another agent started asks for every call and never allows a project's server.
- A tool call may take up to 300 seconds (`"mcp": { "toolTimeoutSec": 300 }`). Sign-in with OAuth is not supported: put the key in `headers`.

</details>

<details>
<summary><b>Build, plan and debug mode</b></summary>

Press `Tab` with an empty input to switch:

- **BUILD**: uses tools, edits files, runs commands
- **PLAN**: reads the code and returns a structured plan without touching anything
- **DEBUG**: diagnoses before fixing, and shows full tool arguments and timings

When a plan is ready, just say so (*"go"*, *"implement it"*, *"mach nach Plan"*, *"setz das um"*) and LocalCode switches to BUILD to carry it out. Changes still ask for permission.

</details>

<details>
<summary><b>Project instructions: <code>LOCALCODE.md</code></b></summary>

A `LOCALCODE.md` in the project folder is sent with every task. Put build and test commands, conventions and things to avoid in it. `/init` creates one to fill in. An `AGENTS.md` and a `CLAUDE.md` (the files Codex and Claude Code read) go along too, in that order after `LOCALCODE.md`. A file that only repeats another one is sent once: the same file under two names, the same text, or a `CLAUDE.md` that only imports `@AGENTS.md`. Together the project files get at most 12,000 characters; `/rules` shows what is sent and what was left out.

`/remember <note>` or a prompt starting with `#` adds a bullet point to `LOCALCODE.md` (or to `AGENTS.md` when that is the only one), and creates `LOCALCODE.md` if neither is there. It never writes to `CLAUDE.md`, and only ever inside the project folder.

Preferences for all projects go in `~/.localcode/LOCALCODE.md`: `/remember --global <note>` or a prompt starting with `# !` adds one as a bullet point. They come first, quick chats get them too, and where a project's rules say otherwise the project's rules win. The file has the same 12,000 character budget as a project's rules. In the desktop app, Settings > Agent > Memory lists the notes (the file's top-level bullet points) to add and remove; other text in the file stays as you wrote it. The sidebar shows which files are active (`rules`). Keep them short, because they share the context window with the task.

</details>

<details>
<summary><b>Web search</b></summary>

`web_search` finds pages (via DuckDuckGo, no API key needed) and `web_fetch` reads them. Only your search query and the pages it opens leave your machine; the model itself stays local.

</details>

<details>
<summary><b>Tool calling: native or text</b></summary>

Models that support function calling get their tools through the server's tool API, so there's no JSON in the answer for the model to get wrong. For other models the tools are described in the prompt and LocalCode reads the call from the reply, repairing small mistakes on the way.

With `"toolMode": "auto"` (the default), LocalCode checks once per model with a tiny test call whether native calling really works. It doesn't trust the capability flag alone, because a custom prompt template can drop the tools without telling. The sidebar shows the result (`tools native` / `tools text`). Force one with `"toolMode": "native"` or `"text"`.

> **LM Studio:** if `tools` shows `text` for a model that should support tools, check *My Models → model settings → Prompt Template*. A custom template that doesn't render `tools` hides them from the model. Resetting it to the model's own template enables native calling.

</details>

<details>
<summary><b>Thinking on or off</b></summary>

Each chat has its own setting: **auto** (the server decides, the default), **on**, **off**, or for models that think in levels **low**, **medium**, **high**. `ctrl+t` cycles through what the model takes, `/think` sets it, and the desktop app shows a small switch next to the model. The default for new chats is **thinking** in `/settings` (`"thinking"` under `"llm"` in the config file). LocalCode asks the server once per model what it understands, and offers only that:

| Server | How it is detected | What is sent |
|---|---|---|
| Ollama | `/api/show` (`thinking` or the `thinking` capability) | `think: true`, `false` or `"low"`, `"medium"`, `"high"` (gpt-oss can not turn thinking off) |
| LM Studio 0.4.8 or newer | `/api/v1/models` (`capabilities.reasoning`) | `reasoning_effort`, `"none"` for off |
| llama.cpp (`llama-server --jinja`) | `/props` (the chat template) | `chat_template_kwargs: {"enable_thinking": ...}`, or `reasoning_effort` for templates with levels |
| vLLM, Jan, LocalAI | they do not say | nothing: no switch, the model thinks as it always does |

With thinking off, a model that still writes an empty `<think></think>` shows no empty thought.

</details>

<details>
<summary><b>Context, sessions and undo</b></summary>

The last 20 turns stay in context. The sidebar shows how much of the model's context window is in use, and `/context` what it is made of (an estimate at about 4 characters a token, next to the server's own count of the last request); from 80 % on, LocalCode suggests `/compact` to summarize and free it up. Once a request uses 85 % of the window, LocalCode compacts on its own before your next prompt (never in the middle of a task) and says so in the conversation. Turn it off with **compact automatically** in `/settings`.

Every conversation is saved per project folder, and `localcode --continue` (or `/continue`) picks it up again.

Before the agent changes a file, LocalCode keeps a copy: `/undo` reverts the last change, `/undo all` everything the last task changed (files it created are removed). Changes made by shell commands can't be undone this way, which is why those always ask first.

`/rewind` (or `esc esc` on an empty prompt) goes back further: pick one of your messages, newest first, then **Chat and files**, **Chat only** or **Files only**. The chat loses that message and everything after it, and the message comes back to the prompt so you can edit and send it again. Files go back to how they were before that message. If you changed one of them yourself since the agent did, LocalCode names it before going back, so nothing of yours is overwritten without you seeing it. The file checkpoints are kept per chat in `~/.localcode/checkpoints` (files up to 5 MB, the latest 200 turns, removed with the chat or after 30 days untouched), so a chat in the desktop app can still go back after a restart. A session picked up with `/continue` can rewind its chat, but not its files.

`/diff` shows what the agent changed in this chat: every file its tools wrote, against how the file was before the chat first changed it, with each change numbered and the line numbers of the file as it is now. On a branch of its own it shows everything the branch changed, also what shell commands wrote. Comment on what you see with `/diff comment src/app.ts:12 Use the config here` (or a range, `src/app.ts:10-14`), collect as many as you like, and `/diff send` sends them to the agent as one message of yours, with the file, the lines and your comment (while it works, the message waits for the turn to end). `/diff revert src/app.ts` takes a file back, `/diff revert src/app.ts 2` only its second change; both ask first, and a file that changed since you looked is never overwritten. The desktop app shows the same in its changes view, through `_localcode/changes/list`, `_localcode/changes/summary` and `_localcode/changes/revert`. `/diff git` still shows everything since the last commit.

For bigger work, let the agent work on a branch of its own: `/worktree` in a git repository (or `localcode --worktree` at the start) creates a git worktree with a new branch `localcode/<name>` from the commit your folder is on. It lives in `~/.localcode/worktrees`, outside your repository, so it never shows up in your `git status`, your searches or your builds. Uncommitted changes in your folder are not part of it. When you are done, `/worktree review` shows the diff, `/worktree merge` merges into the branch it came from (it asks first, commits what is not committed yet, and merges nothing when the two conflict), `/worktree keep` keeps the branch and removes the folder, and `/worktree discard` deletes both. Nothing is merged, pushed or deleted on its own.

`/btw <question>` is for a quick side question while you work: the model sees the conversation (and, while a task runs, what it did so far) but gets no tools, and the answer shows in a card over the prompt. Neither the question nor the answer joins the chat, so the next task's context stays as it was. A follow-up `/btw` sees your last few side questions; `←` and `→` page through them, `esc` closes the card and stops an answer still coming. The desktop app asks the same through `_localcode/btw`.

`/fork` (or `/branch`) copies the conversation and goes on in the copy, named after the chat with "(fork)". The original is saved as a session (`/session load <name>` brings it back). `/fork 2` copies only up to your second message and its answer. A fork copies the conversation, not your files; in a session on its own branch, `/fork worktree` gives the fork a new branch that starts where the original's is, uncommitted changes included. While the agent works, `/fork` saves what is finished as a session and the agent goes on where it is. A goal comes along paused. In the desktop app (`_localcode/chats/fork`) the fork is a new chat next to the original. Chats with Claude Code, Codex and the other agents cannot be forked.

</details>

<details>
<summary><b>Settings</b></summary>

`/settings` lists everything you can change, grouped, with the current value next to each. `↑` `↓` or the mouse pick a row, `Enter` or a click flips a switch or cycles a choice, `←` `→` step numbers.

| Group | Settings |
|---|---|
| Model and server | server (LM Studio, Ollama, OpenAI compatible), address, model, temperature, answer length, tool calls, thinking (the default for new chats) |
| Agent | install language servers, permission rules, trusted folders, project rules |
| Interface | animations, mouse, bell, vim mode, theme, status line, status line command, update check |
| Integrations | Discord status (off until you turn it on), hooks (listed; you edit them in the file) |

Everything is stored in `~/.localcode/config.json`, which you can also edit by hand:

```json
{
  "llm": {
    "provider": "ollama",
    "model": "qwen2.5-coder:7b",
    "baseURL": "http://localhost:11434",
    "temperature": 0.1,
    "toolMode": "auto"
  },
  "ui": { "animations": true, "mouse": true },
  "discord": { "enabled": false },
  "trustedPaths": ["/home/user/projects/myapp"]
}
```

Turn **mouse** off to give the mouse back to your terminal (its own selection then works as usual). Turn **animations** off for slow connections such as SSH.

The status line under the prompt can run your own command, as in Claude Code:

```json
{ "statusLine": { "type": "command", "command": "node /path/to/status.js", "timeoutMs": 2000 } }
```

The command gets the session as JSON on stdin (`model.id`, `workspace.current_dir`, `git.branch`, `context.percent`, `tokens_per_second`, `mode`, `status`), runs again when one of them changes, and its first line of output is shown, colours included. A command that takes longer than `timeoutMs` (default 2 seconds) is stopped. It is read only from your own config file, so a project can never set one. `"statusLine": false` hides the line.

</details>

<details>
<summary><b>Tools the agent has</b></summary>

- Read, write, edit, move, copy and delete files
- Search inside files and find files by name
- Run shell commands (PowerShell on Windows, bash on Linux/macOS), also in the background for dev servers and watchers
- Run the project's tests and type checker
- Git status, diff, log, branches, stash and commits
- Web search, fetching pages, HTTP requests
- Hover info and go-to-definition through real language servers

</details>

<details>
<summary><b>Language servers (LSP)</b></summary>

`/lsp` runs diagnostics with the project's own tools (tsc, eslint, cargo check, go vet, ruff/pyflakes, rubocop, dotnet build). Hover and go-to-definition, both for you (`/lsp hover`, `/lsp def`) and for the agent, use real language servers. **You don't have to install them**: the first time one is needed, LocalCode fetches it with the tool that language already uses.

| Language | Server | Installed with |
|---|---|---|
| TypeScript / JavaScript | `typescript-language-server` | npm, into `~/.localcode/lsp` (nothing global) |
| Python | `pylsp` | `pip install --user python-lsp-server` |
| Go | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| Rust | `rust-analyzer` | `rustup component add rust-analyzer` |
| C / C++ | `clangd` | not automatic: install LLVM ([clangd.llvm.org](https://clangd.llvm.org)) |

`/lsp servers` shows what is installed, `/lsp install <name>` installs one ahead of time, and `/settings` turns the automatic install off. Servers start on the first request and keep running in the background.

</details>

<details>
<summary><b>Plugins</b></summary>

Plugins are Node.js modules that add slash commands and tools: `/plugin install ./my-plugin.js`, `/plugin list`, `/plugin remove my-plugin`. See [PLUGIN_DEV_GUIDE.md](./PLUGIN_DEV_GUIDE.md).

</details>

<details>
<summary><b>When things go wrong</b></summary>

If the model server fails, LocalCode retries up to 3 times. If a tool fails, the model is told to try another way. If the server sends nothing for 2 minutes, the task ends with a clear message instead of waiting forever.

**"Ollama is not reachable"**: run `ollama serve` and check the URL with `/doctor`.

**"LM Studio is not reachable"**: load a model and click **Start Local Server** (port 1234).

**"The OpenAI compatible server is not reachable"**: start the server and check the address with `/doctor`. If it says the server refused the request, it needs an API key (`LOCALCODE_API_KEY`).

**"Model not found"**: `/models` lists what's loaded, `/model` switches.

**Copying text doesn't work**: drag over it with the mouse; it is copied when you let go. If your terminal ignores that, turn **mouse** off in `/settings` and select the way you always do.

**The agent stops early, or nothing happens after `ctrl+c`**: update to 0.8 or later. Earlier versions left the stopped request running in the model server, so the next one had to wait. With small models, split big jobs into steps ("create only index.html first").

**The screen looks garbled**: use a UTF-8 terminal with 256 colors, e.g. Windows Terminal on Windows, or iTerm2, Ghostty, Alacritty or kitty.

</details>

<details id="other-agents">
<summary><b>Other agents</b></summary>

Every LocalCode chat on your computer, in the terminal or the desktop app, registers with a small hub on your machine (a local socket, or a named pipe on Windows). Chats on it can list each other, send each other messages and read each other's answers. The agent can also start Claude Code, Codex, Gemini CLI or opencode for you; their permission requests come to you.

Other agents use the same hub through the command line:

```bash
localcode agents list                               # who is there: id, name, state, folder
localcode agents send api "Which port?" --wait --from claude-code
localcode agents read api                           # the last answer
localcode agents wait api                           # wait for the current turn to finish
localcode agents install-skill                      # teach Claude Code, Codex and others these commands
localcode agents start claude --cwd ../web          # start an agent and keep it on the hub
```

What another agent can and cannot do:

- Its message shows up in your chat as coming from it, never from you.
- Every step it asks for that changes a file, runs a command or messages someone else asks **you** first, even in a trusted folder, with allow or deny only.
- A message is never an approval: it cannot answer your permission prompts.
- `@path` in its message is not opened as an attachment.
- Messages that bounce between agents stop after three hops.

The hub is on by default. Turn **Talk to other agents** off in `/settings` and nothing connects to it.

</details>

<details>
<summary><b>Discord status</b></summary>

LocalCode can show what it's doing in your Discord profile ("Thinking…", "Running agent") with the folder name. It is off by default; turn on **discord status** in `/settings`, or in the desktop app under Settings, Integrations, Discord. Discord may start after LocalCode: while the status is on, LocalCode looks for it again every half minute.

</details>

---

## Contributing

```bash
npm install
npm run dev        # watch mode
npm test           # unit tests
npm run test:tui   # drives the real UI in a pseudo-terminal, no model server needed
```

One feature or fix per pull request, please.

## Star history

<a href="https://www.star-history.com/?repos=LocalCode-AI%2FLocalCode&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=LocalCode-AI/LocalCode&type=date&legend=top-left&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=LocalCode-AI/LocalCode&type=date&legend=top-left" />
    <img alt="Star history of LocalCode-AI/LocalCode" src="https://api.star-history.com/svg?repos=LocalCode-AI/LocalCode&type=date&legend=top-left" />
  </picture>
</a>

## License

[MIT](./LICENSE). Use it, change it, ship it.

<p align="center"><sub>If LocalCode saved you a cloud bill, a ⭐ helps other people find it.</sub></p>
