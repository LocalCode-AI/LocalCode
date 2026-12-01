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

### You stay in control

- **A diff before every change.** Approve once (`y`), trust the folder (`t`), always allow just this command (`a`) or say no (`n`). Take only some parts of a change with `space`. Dangerous commands always ask.
- **Permission rules** like Claude Code's: allow `npm test` for good, always ask before `git push`, never run `rm -rf`. See `/permissions`.
- **`/undo`** reverts the last file change, **`/undo all`** everything the last task touched.
- **Rewind to any message.** `/rewind` (or `esc esc`) lists your messages: go back with the chat and the files, the chat only, or the files only. The message comes back to the prompt to edit.
- **A branch of its own.** `/worktree` (or `localcode --worktree`) lets the agent work on a new branch in a separate folder. Your folder stays as it is until you review and merge; or keep the branch for later, or discard it.
- **Plan mode** (`tab`) reads your code and writes a plan without changing anything. Say *"go"* and it builds.

### It knows your project

Drop a `LOCALCODE.md` into your repo (or run `/init`) and it goes along with every task:

```markdown
- Plain ES modules, no dependencies.
- Run the tests with `npm test`.
- Keep functions small; no classes.
```

To add a rule on the go, type `# use pnpm, not npm` (or `/remember use pnpm, not npm`). It lands as a bullet point in `LOCALCODE.md`, which is created if the project has none.

### Skills

A skill is a folder with a `SKILL.md` in it: a name, one line on when to use it, and the instructions (the [Agent Skills](https://agentskills.io) format). The agent sees the list and loads a skill when a task calls for it, and `/skill-name <task>` runs one straight away. `/skills` lists them; `/skills off <name>` and `/skills on <name>` switch one.

Your own skills go in `~/.localcode/skills` or `~/.agents/skills`. A project's `.localcode/skills` and `.agents/skills` count only in a folder you trust (`/trust .`).

### Hooks

Your own commands at agent events, like Claude Code's hooks: format every file the agent edits, check a command before it runs, add context to each prompt, get a ping when a task is done. `/hooks` lists them. See [Hooks](#hooks) below.

### MCP servers

Give the agent more tools from any [MCP](https://modelcontextprotocol.io) server: GitHub, a database, your issue tracker. Same config format as Claude Code, so an existing `.mcp.json` works as it is. A call asks first and shows the server, the tool and its arguments, until you allow that tool for good. `/mcp` lists the servers and their tools. See *MCP servers* under [Docs](#docs).

### Talk to your other agents

Your LocalCode chats can message each other, and so can Claude Code, Codex and other agents on your computer. Ask *"ask the api chat which port it uses"*, or *"start claude in ../web"*, and the answer comes back into your chat. Messages never leave your computer. See [Other agents](#other-agents) for the commands and what other agents can and cannot do.

### In the desktop app and your editor

`localcode acp` runs LocalCode as an [Agent Client Protocol](https://agentclientprotocol.com) agent over stdio. The LocalCode desktop app runs on it, and editors that speak ACP, such as Zed, can use it too. The desktop app also has quick chats: no project folder, just questions, answers and web searches. A quick chat never touches your files.

The desktop app can also chat with Claude Code, Codex, Gemini CLI and opencode. LocalCode starts each one through its ACP adapter in the folder you pick and passes the chat on. Its permission questions come to you, and the chat stays in your list. Other agents on your computer can message it too, and it can message them: every agent LocalCode starts gets `agents_list`, `agent_send` and `agent_read` as its own tools (`localcode agents mcp`), so Claude Code can ask Codex for a review and get the answer back. The desktop app also finds every Claude Code, Codex, Gemini CLI and opencode session on your computer, from the terminal, the desktop apps or an editor, and opens any of them as a chat. It only reads them (opencode's database too, opened read only). A session still open in a terminal keeps coming in: the chat shows each new step as it happens there, until you write in the app yourself. A chat that another agent starts is named after its first message.

### In scripts and CI

`localcode --json "fix the failing test"` runs one task without the TUI and prints a single JSON object on stdout: the answer (`result`), `stopReason`, every tool call with its status, token `usage` and `durationMs`. Everything else goes to stderr. `--json-stream` prints one JSON line per event instead, with the same result as the last line.

Nobody is there to answer a permission question, so anything that would ask is denied, and the result says what and which `--allow` would have granted it. Grant things up front with `--allow`, as often as needed: `edit` (file changes), `shell` (commands and the test runner), `git` (commit, branch, stash), `web` (HTTP requests), a tool name such as `run_tests`, or a command such as `"npm test"` (that command with plain arguments, nothing chained to it). Dangerous commands are only allowed when written out exactly. Folders you trust and your permission rules count as in the TUI.

```bash
localcode --json --allow edit --allow "npm test" "make the tests pass" | jq -r .result
```

The exit code is 0 when the task finished, 1 when it failed or something was denied, and 2 for bad arguments.

### Everything one keystroke away

`ctrl+p` searches commands, models, saved sessions and files in one list. `?` shows every shortcut. Sessions save automatically, and `localcode --continue` picks up where you left off.

<p align="center">
  <img src="docs/media/palette.png" width="760" alt="The ctrl+p palette listing commands next to the session sidebar" />
</p>

### The mouse just works

Point at a step to light it up, click it to see its full output, click an answer to copy it. Drag over any text and it is on your clipboard when you let go.

<p align="center">
  <img src="docs/media/mouse.png" width="760" alt="Text selected with the mouse in the conversation, the footer saying copied 3 lines" />
</p>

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
| `Ctrl+O` | Show the full reasoning of the last answer |
| `Ctrl+B` | Show the full tool output of the last task |
| `?` | Show all shortcuts (with an empty input) |
| `Ctrl+C` | Stop the running agent / clear the input / quit |
| `Ctrl+L` | Clear screen and chat |
| `Ctrl+K` | Clear input line |
| `Esc` | Close popup / cancel |

**Shell passthrough**: start a line with `$` or `!` to run it directly, e.g. `$ npm test`.

**Talk to it while it works**: type and press Enter while the agent is running. Short messages reach it right away; longer ones run after the current task.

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
| `/continue` | Pick up the last session in this folder (also: `localcode --continue`) |
| `/new` | Start a new conversation |
| `/retry` | Send your last message again |
| `/copy` | Copy the last answer to the clipboard |
| `/export [file]` | Save the conversation as a Markdown file |
| `/undo` | Revert the agent's last file change |
| `/undo all` | Revert every file change of the last task |
| `/rewind` | Go back to one of your messages: chat and files, chat only or files only (also `esc esc`) |
| `/diff` | Show what changed since the last commit |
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
| `/tools` | List the tools the agent can use in this mode |
| `/keys` | Keyboard shortcuts |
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
| `/trust <path>` | Trust a folder: auto-approve all write ops inside it |
| `/trust` | List all trusted paths |
| `/trust remove <path>` | Remove trust from a folder |
| `/permissions` | List your permission rules and the project's |
| `/permissions allow\|ask\|deny <rule>` | Add a rule, e.g. `/permissions allow shell(npm test)` |
| `/permissions remove <rule>` | Remove one of your rules |
| `/hooks` | List your hooks and the project's |
| `/mcp` | MCP servers: state, tools, and why one failed |
| `/mcp on\|off <name>` | Turn a server on or off (on also allows a project's server) |
| `/mcp restart <name>` | Start a server again |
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

A `LOCALCODE.md` in the project folder is sent with every task. Put build and test commands, conventions and things to avoid in it. `/init` creates one to fill in. Without it, an `AGENTS.md` is used if there is one. `/remember <note>` or a prompt starting with `#` adds a bullet point to whichever of the two is in use (and creates `LOCALCODE.md` if neither is); it only ever writes inside the project folder.

Preferences for all projects go in `~/.localcode/LOCALCODE.md`. The sidebar shows which files are active (`rules`). Keep them short, because they share the context window with the task.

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
<summary><b>Context, sessions and undo</b></summary>

The last 20 turns stay in context. The sidebar shows how much of the model's context window is in use; from 80 % on, LocalCode suggests `/compact` to summarize and free it up. Once a request uses 85 % of the window, LocalCode compacts on its own before your next prompt (never in the middle of a task) and says so in the conversation. Turn it off with **compact automatically** in `/settings`.

Every conversation is saved per project folder, and `localcode --continue` (or `/continue`) picks it up again.

Before the agent changes a file, LocalCode keeps a copy: `/undo` reverts the last change, `/undo all` everything the last task changed (files it created are removed). Changes made by shell commands can't be undone this way, which is why those always ask first.

`/rewind` (or `esc esc` on an empty prompt) goes back further: pick one of your messages, newest first, then **Chat and files**, **Chat only** or **Files only**. The chat loses that message and everything after it, and the message comes back to the prompt so you can edit and send it again. Files go back to how they were before that message. If you changed one of them yourself since the agent did, LocalCode names it before going back, so nothing of yours is overwritten without you seeing it. The file checkpoints are kept per chat in `~/.localcode/checkpoints` (files up to 5 MB, the latest 200 turns, removed with the chat or after 30 days untouched), so a chat in the desktop app can still go back after a restart. A session picked up with `/continue` can rewind its chat, but not its files.

For bigger work, let the agent work on a branch of its own: `/worktree` in a git repository (or `localcode --worktree` at the start) creates a git worktree with a new branch `localcode/<name>` from the commit your folder is on. It lives in `~/.localcode/worktrees`, outside your repository, so it never shows up in your `git status`, your searches or your builds. Uncommitted changes in your folder are not part of it. When you are done, `/worktree review` shows the diff, `/worktree merge` merges into the branch it came from (it asks first, commits what is not committed yet, and merges nothing when the two conflict), `/worktree keep` keeps the branch and removes the folder, and `/worktree discard` deletes both. Nothing is merged, pushed or deleted on its own.

</details>

<details>
<summary><b>Settings</b></summary>

`/settings` lists everything you can change, grouped, with the current value next to each. `↑` `↓` or the mouse pick a row, `Enter` or a click flips a switch or cycles a choice, `←` `→` step numbers.

| Group | Settings |
|---|---|
| Model and server | server (LM Studio, Ollama, OpenAI compatible), address, model, temperature, answer length, tool calls |
| Agent | install language servers, permission rules, trusted folders, project rules |
| Interface | animations, mouse, bell, update check |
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

</details>

<details>
<summary><b>Tools the agent has</b></summary>

- Read, write, edit, move, copy and delete files
- Search inside files and find files by name
- Run shell commands (PowerShell on Windows, bash on Linux/macOS)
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

LocalCode can show what it's doing in your Discord profile ("Thinking…", "Running agent") with the folder name. It is off by default; turn on **discord status** in `/settings`.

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
