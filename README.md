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

You need [Node.js 20+](https://nodejs.org) and a model running in [Ollama](https://ollama.com) or [LM Studio](https://lmstudio.ai).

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
| Model | **any model Ollama or LM Studio can run** | the vendor's |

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
- **`ctrl+c` really stops the model**, so your next request doesn't wait behind the abandoned one.

### You stay in control

- **A diff before every change.** Approve once (`y`), trust the folder (`t`) or say no (`n`). Dangerous commands always ask.
- **`/undo`** reverts the last file change, **`/undo all`** everything the last task touched.
- **Plan mode** (`tab`) reads your code and writes a plan without changing anything. Say *"go"* and it builds.

### It knows your project

Drop a `LOCALCODE.md` into your repo (or run `/init`) and it goes along with every task:

```markdown
- Plain ES modules, no dependencies.
- Run the tests with `npm test`.
- Keep functions small; no classes.
```

### Skills

A skill is a folder with a `SKILL.md` in it: a name, one line on when to use it, and the instructions (the [Agent Skills](https://agentskills.io) format). The agent sees the list and loads a skill when a task calls for it, and `/skill-name <task>` runs one straight away. `/skills` lists them; `/skills off <name>` and `/skills on <name>` switch one.

Your own skills go in `~/.localcode/skills` or `~/.agents/skills`. A project's `.localcode/skills` and `.agents/skills` count only in a folder you trust (`/trust .`).

### Talk to your other agents

Your LocalCode chats can message each other, and so can Claude Code, Codex and other agents on your computer. Ask *"ask the api chat which port it uses"*, or *"start claude in ../web"*, and the answer comes back into your chat. Messages never leave your computer. See [Other agents](#other-agents) for the commands and what other agents can and cannot do.

### In the desktop app and your editor

`localcode acp` runs LocalCode as an [Agent Client Protocol](https://agentclientprotocol.com) agent over stdio. The LocalCode desktop app runs on it, and editors that speak ACP, such as Zed, can use it too. The desktop app also has quick chats: no project folder, just questions, answers and web searches. A quick chat never touches your files.

The desktop app can also chat with Claude Code, Codex, Gemini CLI and opencode. LocalCode starts each one through its ACP adapter in the folder you pick and passes the chat on. Its permission questions come to you, and the chat stays in your list. Other agents on your computer can message it too, and it can message them: every agent LocalCode starts gets `agents_list`, `agent_send` and `agent_read` as its own tools (`localcode agents mcp`), so Claude Code can ask Codex for a review and get the answer back. The desktop app also finds every Claude Code and Codex session on your computer, from the terminal, the desktop apps or an editor, and opens any of them as a chat.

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

`/settings` lists everything you can change, with switches you flip right there: server, model, tool calls, animations, mouse, Discord status and more. Missing language servers install themselves, and `/update` brings in the newest version without leaving the app.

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
<summary><b>Connecting to Ollama or LM Studio</b></summary>

**Ollama**: install from [ollama.com](https://ollama.com), then `ollama serve` and `ollama pull <model>`.

**LM Studio**: download from [lmstudio.ai](https://lmstudio.ai), load a model and click **Start Local Server** (port 1234).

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
| `/continue` | Pick up the last session in this folder (also: `localcode --continue`) |
| `/new` | Start a new conversation |
| `/retry` | Send your last message again |
| `/copy` | Copy the last answer to the clipboard |
| `/export [file]` | Save the conversation as a Markdown file |
| `/undo` | Revert the agent's last file change |
| `/undo all` | Revert every file change of the last task |
| `/diff` | Show what changed since the last commit |
| `/review` | Let the agent review your uncommitted changes |
| `/mode build\|plan\|debug` | Switch mode (`tab` cycles them too) |
| `/compact` | Summarize and compress the conversation history |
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
- **`n`**: deny and stop the task

Dangerous operations (`rm -rf`, `sudo`, force-push, …) always ask, even in trusted folders. Manage trust with `/trust .`, `/trust <path>`, `/trust` (list) and `/trust remove <path>`.

Running the project's tests asks too, because a test script is the project's own code. In a folder you have not trusted, `/lsp` and the agent's checks use only checkers installed outside the project, and skip the ones that would run project code (ESLint, cargo, Gradle, Maven, Bundler, dotnet). Hover and go-to-definition start rust-analyzer and pylsp only in a trusted folder, and use LocalCode's own TypeScript server rather than the project's.

Trust is yours alone: a step that another agent asked for always asks you, with **allow** or **deny** only, even in a trusted folder.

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

A `LOCALCODE.md` in the project folder is sent with every task. Put build and test commands, conventions and things to avoid in it. `/init` creates one to fill in. Without it, an `AGENTS.md` is used if there is one.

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

The last 20 turns stay in context. The sidebar shows how much of the model's context window is in use; from 80 % on, LocalCode suggests `/compact` to summarize and free it up.

Every conversation is saved per project folder, and `localcode --continue` (or `/continue`) picks it up again.

Before the agent changes a file, LocalCode keeps a copy: `/undo` reverts the last change, `/undo all` everything the last task changed (files it created are removed). Changes made by shell commands can't be undone this way, which is why those always ask first.

</details>

<details>
<summary><b>Settings</b></summary>

`/settings` lists everything you can change, grouped, with the current value next to each. `↑` `↓` or the mouse pick a row, `Enter` or a click flips a switch or cycles a choice, `←` `→` step numbers.

| Group | Settings |
|---|---|
| Model and server | server, address, model, temperature, answer length, tool calls |
| Agent | install language servers, dangerous commands, trusted folders, project rules |
| Interface | animations, mouse, update check |
| Integrations | Discord status (off until you turn it on) |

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
