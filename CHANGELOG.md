# Changelog

## [0.13.0](https://github.com/LocalCode-AI/LocalCode/compare/localcode-agent-v0.12.1...localcode-agent-v0.13.0) (2026-12-01)


### ✨ Features

* /doctor, /models and the "not reachable" message also cover the OpenAI compatible server, and /doctor shows whether an API key is set ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* /hooks lists your hooks and the project's, and says when a project's hooks do not run because the folder is not trusted ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* /mcp lists the MCP servers with their state and tools, and /mcp on, off and restart switch them; /tools lists their tools ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* /permissions lists, adds and removes permission rules ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* /remember &lt;note&gt;, or a prompt starting with #, adds the note to the project rules in LOCALCODE.md, in the TUI and the desktop app ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* /rewind (or esc esc) goes back to one of your messages: chat and files, chat only, or files only, and puts the message back in the prompt ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* /worktree and localcode --worktree let the agent work on a new branch localcode/&lt;name&gt; in a separate folder, outside your repository ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* /worktree review, merge, keep and discard: see the branch's diff, merge it after a yes (nothing is merged on a conflict), keep the branch or delete it ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* A chat opened from a session still open in a terminal shows each new step from there as it happens, until you write in it ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* A chat that another agent starts is named after its first message instead of "New chat" ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* A permission card can always allow just that command or tool ("a" in the terminal) instead of trusting the whole folder ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* a preToolUse or userPromptSubmit hook that exits with code 2 blocks the step or the prompt, and its reason reaches the model or the chat ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* A project's MCP server starts only in a trusted folder and after you allowed it once; a changed command asks again ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* ACP clients can answer a permission with the parts of a change to leave out (_meta.localcode.rejectHunks); other clients still allow or deny a change whole ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* ACP method _localcode/rewind with a dry run, and replayed messages carry their number ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* At most 25 MCP tools are offered to the model ("mcp.maxTools"), so small models keep their footing ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* Clients over ACP get the to-do list as a plan update, live and when a chat is loaded ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* each hook that ran, failed, timed out or blocked something shows a short line in the chat, such as "Hook: prettier ran" ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* Every MCP tool call asks first and shows the server, the tool and its arguments; "Always allow this tool" adds a permission rule ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* File checkpoints are kept per chat, so a chat can still rewind its files after a restart ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* hooks run your own commands at agent events (sessionStart, userPromptSubmit, preToolUse, postToolUse, stop), set under "hooks" in ~/.localcode/config.json or in a trusted project's .localcode/settings.json ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* In script mode anything that would ask for permission is denied unless granted with --allow (edit, shell, git, web, a tool or a command such as "npm test") ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* localcode --json runs a task without the TUI and prints one JSON result; --json-stream prints one JSON line per event ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* LocalCode works with any OpenAI compatible server (llama.cpp, vLLM, Jan, LocalAI): pick "OpenAI compatible" as the server, with an optional API key from LOCALCODE_API_KEY ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* MCP servers restart after a crash (up to 3 times) and show why they stopped, without the values of their keys ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* Permission rules allow, ask or deny tools and commands, like shell(npm test), edit(src/**) or git, in config.json or a trusted project's .localcode/settings.json ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* Rewind names files you changed since the agent did before it goes back over them ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* Sessions of Gemini CLI and opencode on this computer are found and open as chats, like those of Claude Code and Codex ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* Take only some parts of a change on the permission card: arrows move between the parts, space leaves one out, and the agent is told which parts you rejected ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* The agent keeps a to-do list for tasks with three or more steps and ticks it off as it works, shown on the thread in the terminal and saved with the chat ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* The conversation is compacted on its own before the next prompt once the context is 85% full, and the chat says so (setting "compact automatically") ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* the desktop app and other clients can start, review, merge, keep and discard a chat's branch (_localcode/worktree/*), and the chat list names each chat's branch and project ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* The terminal bell rings when a task is done or a permission question waits for you (setting "bell", on by default) ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* Use the tools of MCP servers, set under "mcpServers" in config.json or in a project's .mcp.json (same format as Claude Code), over stdio and HTTP ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))


### 🐛 Bug Fixes

* Errors no longer show up as "Error: Error: ..." ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* localcode --help lists the servers LocalCode supports (LM Studio, Ollama, OpenAI compatible) instead of providers it never had ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* localcode --provider also switches to that server's usual address, and an unknown provider is refused with the list of known ones ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* The "dangerous commands" setting, which never had an effect, is gone; a rule that names a dangerous command exactly lets it run ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* The help for a permission question says that trusting a folder is remembered ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))


### 📖 Documentation

* The README covers automatic compacting, the to-do list, /remember, OpenAI compatible servers, script mode and the bell ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))
* The README covers permission rules, hooks, MCP servers, rewind, branches per chat, and Gemini CLI and opencode sessions ([8766d06](https://github.com/LocalCode-AI/LocalCode/commit/8766d0643884e76535e0d45143f3192b08df40a8))

## [0.12.1](https://github.com/LocalCode-AI/LocalCode/compare/localcode-agent-v0.12.0...localcode-agent-v0.12.1) (2026-12-01)


### 🐛 Bug Fixes

* Steps of a session found on this computer show paths inside its project folder as the project sees them (src/app.ts) instead of the full path ([cf192a7](https://github.com/LocalCode-AI/LocalCode/commit/cf192a77375df1895c1cd6bd1e02e0c14179d0be))

## [0.12.0](https://github.com/LocalCode-AI/LocalCode/compare/localcode-agent-v0.11.0...localcode-agent-v0.12.0) (2026-12-01)


### ✨ Features

* **agents:** `_localcode/agents/kinds` tells the desktop app which agents are installed and what each one needs ([eb01830](https://github.com/LocalCode-AI/LocalCode/commit/eb01830e2a4095c8cebed7fadc6e67dba074cfd5))
* **agents:** a chat with another agent is on the hub too, so your other agents can message it; their messages never offer "always allow" ([eb01830](https://github.com/LocalCode-AI/LocalCode/commit/eb01830e2a4095c8cebed7fadc6e67dba074cfd5))
* **agents:** chats with other agents are kept and can be reopened; an agent that can load its own session picks the conversation up again ([eb01830](https://github.com/LocalCode-AI/LocalCode/commit/eb01830e2a4095c8cebed7fadc6e67dba074cfd5))
* **agents:** Claude Code, Codex and the other agents LocalCode starts can talk to each other: each gets agents_list, agent_send and agent_read as its own tools through `localcode agents mcp`, under its name on the hub ([eb01830](https://github.com/LocalCode-AI/LocalCode/commit/eb01830e2a4095c8cebed7fadc6e67dba074cfd5))
* **agents:** the desktop app can chat with Claude Code, Codex, Gemini CLI and opencode: `localcode acp` starts the agent through its ACP adapter and passes the chat on ([eb01830](https://github.com/LocalCode-AI/LocalCode/commit/eb01830e2a4095c8cebed7fadc6e67dba074cfd5))
* **agents:** the desktop app finds every Claude Code and Codex session on this computer, from the terminal, the Claude desktop app or an editor, shows which ones are still open, and opens one as a chat that the next message resumes ([eb01830](https://github.com/LocalCode-AI/LocalCode/commit/eb01830e2a4095c8cebed7fadc6e67dba074cfd5))


### 📖 Documentation

* The README mentions chats with other agents in the desktop app ([eb01830](https://github.com/LocalCode-AI/LocalCode/commit/eb01830e2a4095c8cebed7fadc6e67dba074cfd5))

## [0.11.0](https://github.com/LocalCode-AI/LocalCode/compare/localcode-agent-v0.10.0...localcode-agent-v0.11.0) (2026-12-01)


### ✨ Features

* **agents:** `localcode agents list|send|read|wait` lets other tools and agents message LocalCode sessions, and `localcode agents install-skill` teaches Claude Code, Codex and others how ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* **agents:** LocalCode can start Claude Code, Codex, Gemini CLI or opencode with agent_start or `localcode agents start`; their permission requests always come to you ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* **agents:** LocalCode sessions on one computer can talk to each other: agents_list, agent_send and agent_read for the model, and the "Talk to other agents" setting ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* desktop app support: `localcode acp` runs LocalCode as an Agent Client Protocol agent for the desktop app and for editors like Zed ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* quick chats without a project folder, with no file or shell access, for the desktop app's Chat area ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* **skills:** /skills lists your skills and switches them on or off ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* **skills:** Agent Skills: LocalCode finds SKILL.md folders in ~/.localcode/skills, ~/.agents/skills and trusted projects, offers them to the model and runs them with /skill-name ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))


### 🐛 Bug Fixes

* `[@path](https://github.com/path)` in another agent's message is no longer opened as an attachment ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* `web_fetch` keeps Chrome's sandbox on (except when running as root on Linux) ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* A message from another agent never uses your folder trust: every step that changes files or runs commands asks you, with allow or deny only ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* A permission card that opens while you type no longer takes your keys: y, t and n wait a moment and ignore a held key ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* Agent names, folders and other agents' messages are cleaned of control characters before LocalCode shows them ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* Chat titles are cut at a word instead of in the middle of one ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* In a folder you have not trusted, `/lsp` and `lsp_check` no longer run the project's own programs (npx, ./gradlew, bundle exec, build scripts) ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* In a folder you have not trusted, `lsp_hover` and `lsp_definition` no longer start language servers that can run project code ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* Running the project's tests (`run_tests`) now asks first, unless you trust the folder ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* Security: the URL in `web_fetch`, the git tool arguments and `lsp_check` paths no longer go through a shell, closing the command injection in 0.10.0 ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* Settings changed in the terminal and in the desktop app no longer overwrite each other ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* Stopping a turn from the desktop app also stops the shell command it started and its child processes ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* The skill catalog stays within a size budget, so many skills no longer flood a small model's context ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))


### 📖 Documentation

* LocalCode now lives at github.com/LocalCode-AI/LocalCode; install links, the update check and the README point there ([7a1b7c2](https://github.com/LocalCode-AI/LocalCode/commit/7a1b7c25d8c39463b9197ef69393122016aba9a1))
* The README covers skills, `localcode acp`, `localcode agents`, the "Talk to other agents" setting and quick chats ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* vscode-extension is no longer part of this repository ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))


### 🔧 Under the hood

* LocalCode now needs Node.js 20 or newer ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))
* terminal UI tests run on macOS again (node-pty spawn helper lost its execute bit) ([36fad0d](https://github.com/LocalCode-AI/LocalCode/commit/36fad0d13ac5f65441653919192a3b00744406a8))
* terminal UI tests run reliably on macOS and slow CI runners ([bc73c36](https://github.com/LocalCode-AI/LocalCode/commit/bc73c36816a57bb9f357161bf7836b7c0e9dd6a7))
* Tests now run on Linux and macOS with Node 20 and 22 ([91a1d52](https://github.com/LocalCode-AI/LocalCode/commit/91a1d5267d9f794404ef456d70521f85af0f08f9))

## [0.10.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.9.0...localcode-agent-v0.10.0) (2026-11-25)


### ✨ Features

* add settings management and UI configuration ([035b320](https://github.com/lsheasel/LocalCode/commit/035b3204306cca99c200ffef34909bb81dd5c7e6))

## [0.9.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.8.1...localcode-agent-v0.9.0) (2026-11-18)


### ✨ Features

* install from GitHub releases with npm install -g https://github.com/lsheasel/LocalCode/releases/latest/download/localcode-agent.tgz ([d373fe2](https://github.com/lsheasel/LocalCode/commit/d373fe20b0ab238b2d902cf80fc51b483258c405))


### 🐛 Bug Fixes

* the update notice offers a command that really installs the new version ([d373fe2](https://github.com/lsheasel/LocalCode/commit/d373fe20b0ab238b2d902cf80fc51b483258c405))
* the update notice shows the version number instead of the release tag ([d373fe2](https://github.com/lsheasel/LocalCode/commit/d373fe20b0ab238b2d902cf80fc51b483258c405))


### 📖 Documentation

* install instructions point at the latest release; palette screenshot with the new command order ([d373fe2](https://github.com/lsheasel/LocalCode/commit/d373fe20b0ab238b2d902cf80fc51b483258c405))


### 🔧 Under the hood

* attach the npm package to every GitHub release ([d373fe2](https://github.com/lsheasel/LocalCode/commit/d373fe20b0ab238b2d902cf80fc51b483258c405))

## [0.8.1](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.8.0...localcode-agent-v0.8.1) (2026-11-17)


### 📖 Documentation

* how to write commits and highlights that make good release notes ([a5722a1](https://github.com/lsheasel/LocalCode/commit/a5722a1dbb0b5efe9d7a04618852337c58026552))
* resolve a leftover merge conflict in the changelog ([a5722a1](https://github.com/lsheasel/LocalCode/commit/a5722a1dbb0b5efe9d7a04618852337c58026552))


### 🔧 Under the hood

* put hand-written highlights from .github/release-notes at the top of each GitHub release ([a5722a1](https://github.com/lsheasel/LocalCode/commit/a5722a1dbb0b5efe9d7a04618852337c58026552))
* sort release notes into features, fixes, performance, docs and under the hood ([a5722a1](https://github.com/lsheasel/LocalCode/commit/a5722a1dbb0b5efe9d7a04618852337c58026552))

## [0.8.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.7.0...localcode-agent-v0.8.0) (2026-11-17)


### Features

* **tui:** add end-to-end tests for terminal UI interactions ([7794ce1](https://github.com/lsheasel/LocalCode/commit/7794ce127454fcb68cb85ce5c64aca63f13ce718))
* **unit:** introduce unit tests for agent and tool functionalities ([7794ce1](https://github.com/lsheasel/LocalCode/commit/7794ce127454fcb68cb85ce5c64aca63f13ce718))


### Bug Fixes

* remove node-pty from external dependencies in build configuration ([7794ce1](https://github.com/lsheasel/LocalCode/commit/7794ce127454fcb68cb85ce5c64aca63f13ce718))

## [0.7.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.6.0...localcode-agent-v0.7.0) (2026-05-22)


### Features

* add attachment handling and utility functions ([bdecad0](https://github.com/lsheasel/LocalCode/commit/bdecad0fc395eb3fe609a980532bd35eb03c9f39))

## [0.6.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.5.0...localcode-agent-v0.6.0) (2026-05-16)


### Features

* update version to 0.6.0 and add background update check functionality ([d710d3b](https://github.com/lsheasel/LocalCode/commit/d710d3bd362b2cfa1099b145cae3ed45470bb64d))

## [0.5.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.4.0...localcode-agent-v0.5.0) (2026-05-16)


### Features

* **lsp:** add hover and definition tools for LSP integration ([c0e3783](https://github.com/lsheasel/LocalCode/commit/c0e3783d11894bf7eb158612f40a0bffc352163e))
* **LSP integration:** a real Language Server Protocol client (`LspClient`, `LspManager`) that talks to language servers via JSON-RPC over stdin/stdout
* **`lsp_hover` agent tool:** the agent can look up type information and documentation for any symbol at a file position
* **`lsp_definition` agent tool:** the agent can find where any symbol is defined (file and line)
* **`/lsp hover <file>:<line>:<col>`:** hover info from the language server, right in the TUI
* **`/lsp def <file>:<line>:<col>`:** go-to-definition, right in the TUI
* Supported servers: `typescript-language-server` (TS/JS), `rust-analyzer` (Rust), `gopls` (Go), `pylsp` (Python), `clangd` (C/C++)
* Servers start on first use and keep running in the background

## [0.4.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.3.0...localcode-agent-v0.4.0) (2026-05-14)


### Features

* add plugin management functionality ([9cbfd71](https://github.com/lsheasel/LocalCode/commit/9cbfd71fef9c965cf1ad02dea5e5fd7209f799a1))

## [0.3.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.2.0...localcode-agent-v0.3.0) (2026-05-12)


### Features

* implement plugin system with dynamic loading and management ([5467f9a](https://github.com/lsheasel/LocalCode/commit/5467f9a6a5f87b20282231efc1b08858fe64eea5))

## [0.2.0](https://github.com/lsheasel/LocalCode/compare/localcode-agent-v0.1.10...localcode-agent-v0.2.0) (2026-05-12)


### Features

* add release configuration and manifest files for automated versioning ([d03ae49](https://github.com/lsheasel/LocalCode/commit/d03ae49a5d24f451af6d87a30a903563921316fd))
* enhance tool commands and diagnostics ([efc6304](https://github.com/lsheasel/LocalCode/commit/efc6304cd6970f3b7c997a09e767bdc0e0e22b79))
* Implement configuration management and LLM providers ([2ed6ad3](https://github.com/lsheasel/LocalCode/commit/2ed6ad3263f1c5d7cb69fb5d5f2a8ab5faec96c3))
* implement dynamic app version retrieval and update user agent headers ([768c4fb](https://github.com/lsheasel/LocalCode/commit/768c4fba2d786a14f2ef568a105c8f9fce801788))
