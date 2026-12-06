# Changelog

## [0.15.0](https://github.com/LocalCode-AI/LocalCode/compare/localcode-agent-v0.14.1...localcode-agent-v0.15.0) (2026-12-06)


### ✨ Features

* Accept edits per chat for ACP clients (_localcode/acceptEdits): file changes inside the chat's folder go through without asking, while commands, the web, MCP tools, dangerous steps and files outside the folder still ask ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* ACP clients can make, edit and delete your own subagents (_localcode/subagents/list, save, delete), in the same files the agent reads ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* ACP clients can test the connection to every model server: whether it answers, how fast, how many models and whether it has the chosen one (_localcode/server/test) ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* Answer style in /settings: default, concise, explanatory, or learning, which leaves at most two small marked pieces for you to write ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* Claude Code's subagents show as LocalCode's own: each one's steps hang under the call that started it, live and in sessions opened from the terminal ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* Dictation uses the desktop app's own speech recognition when no transcription server is set ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* Several model servers work as one: put more under "more servers" in /settings (for example http://mac-mini.local:11434), and each request goes to one that has the model and the least to do; a server that is off is left out until it answers again ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* The desktop app's advent calendar installs its gifts through the agent, each only after you agreed (_localcode/advent/install), and counts your commits of the year in the folders you worked in (_localcode/advent/year) ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* The model list shows the models of every server, and a request that could not reach one server goes to the next before any of the answer came ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))


### 🐛 Bug Fixes

* A setting that refuses a value, such as an address that is none, says why ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))
* The Discord status works in the desktop app, and it shows up when Discord starts after LocalCode ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))


### 📖 Documentation

* The README covers several servers, the answer style, accept edits, subagents in the desktop app, its dictation and the Discord status ([e5cc7e0](https://github.com/LocalCode-AI/LocalCode/commit/e5cc7e00c9f1799615036efccf6eaee206a9551f))

## [0.14.1](https://github.com/LocalCode-AI/LocalCode/compare/localcode-agent-v0.14.0...localcode-agent-v0.14.1) (2026-12-02)


### 🐛 Bug Fixes

* A chat folder that no longer exists no longer makes every later git step say "Git is not installed" ([d700db2](https://github.com/LocalCode-AI/LocalCode/commit/d700db28cd55734ef7136e7159e0268ab49b65dd))
* A chat in a folder reached through a link (such as the temp folder on macOS) starts its branch in the matching subfolder and finds it again ([d700db2](https://github.com/LocalCode-AI/LocalCode/commit/d700db28cd55734ef7136e7159e0268ab49b65dd))


### 🔧 Under the hood

* The test that a newer chat search stops the one before it no longer depends on how fast the machine is ([d700db2](https://github.com/LocalCode-AI/LocalCode/commit/d700db28cd55734ef7136e7159e0268ab49b65dd))

## [0.14.0](https://github.com/LocalCode-AI/LocalCode/compare/localcode-agent-v0.13.0...localcode-agent-v0.14.0) (2026-12-02)


### ✨ Features

* /btw asks a side question about the chat in a card over the prompt; the model gets no tools and neither the question nor the answer joins the chat ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /context shows what fills the context window (system prompt, project rules, skills, tools with MCP, conversation, attachments) as a bar and in numbers, next to what the model server counted ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /diff comment &lt;file&gt;:&lt;line&gt; &lt;text&gt; collects comments on lines, and /diff send sends them to the agent as your message ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /diff revert &lt;file&gt; [&lt;n&gt;] takes a file or one change of it back after asking, and never overwrites a file that changed since you looked ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /diff shows what the agent changed in this chat, file by file with each change numbered; /diff git keeps the view since the last commit ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /fork (also /branch) goes on in a copy of the chat, up to one of your messages if you name it, and keeps the original as a session ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /goal gives a chat a goal the agent works toward over many turns, checking after each turn whether it is reached, until it is met, its budget (--steps, --time, --tokens) is used up or you pause it ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /help says when a command file has the name of a built-in command and is not used, and the desktop app says it once in the chat ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /jobs lists the commands running in the background with their runtime, /jobs &lt;id&gt; shows the newest output and /jobs stop &lt;id&gt; (or all) stops them ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /mcp add browser adds the Playwright MCP server (pinned version, in-memory profile) after showing the exact command and asking; /mcp remove removes one of your servers ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /model &lt;name&gt; switches the model of the current mode ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /remember --global (or # !note) adds a note for every project to ~/.localcode/LOCALCODE.md ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /search finds words in every chat on this computer, LocalCode's and other agents', with the place lit up ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /theme switches the terminal's colours at once: dark, light for light terminals, and high contrast, kept as the setting "theme" ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /threads shows the plan and each thread above the prompt, with start, stop, send and review, merge, keep or discard per thread ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /threads splits a goal into threads that run as parallel chats, each on a branch of its own, after you confirm the plan ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /usage shows tokens per day, each model's median speed, turn times, tool calls and changed files of today, 7 or 30 days, counted on this computer from your saved chats ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* /voice records with SoX (or ffmpeg on macOS and Linux) and puts what you said into the prompt without sending it; /voice cancel drops it, and the line above the prompt shows the time ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A background command that prints a local address (a dev server's http://localhost:5173/) carries it, so the desktop app can open it in its preview ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A fork of a chat on its own branch can get a new branch that starts where the original's is, uncommitted changes included ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A goal is saved with its chat and comes back paused after a restart, never running on its own ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A status line under the prompt shows the model, branch, context and speed, or the first line of your own statusLine command (setting "status line") ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A thread's permission card comes up in the terminal marked with the thread's name, allow once or deny ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A time an automation missed while LocalCode was closed runs once when it starts again, and its chat says so ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* ACP _localcode/threads/* and _localcode/threads/changed, and thread and coordinator links in the chat list ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* ACP clients get the numbers through _localcode/usage and the /usage command ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* ACP clients get thinking as a session config option (thought_level) and set it per chat with session/set_config_option ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* ACP clients set, edit, pause, resume and clear a chat's goal (_localcode/goal/*) and hear every change (_localcode/goal); /goal is in the command menu ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* ACP: _localcode/steer sends a message into the running turn, and _localcode/queue shows, edits, removes and resumes the messages waiting for it; session/cancel leaves them paused instead of dropping them ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* An automation runs without asking only what you allow it (edit, shell, git, web, a tool or a command); everything else waits for your answer in its chat ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* At most five background commands run at once, each keeps its newest 200 KB of output, and all of them end with their chat or when LocalCode quits, child processes included ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Automations run a prompt, /review or your own command in a project folder on a schedule (daily, weekdays, every N hours or once), each run in a new chat named after it ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* CLAUDE.md counts as project rules next to LOCALCODE.md and AGENTS.md; all of them are sent, a copy only once and within one size limit, and /rules shows what was left out ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Ctrl+C pauses the queued messages instead of dropping them; Enter on an empty prompt sends them, Up takes the last one back to edit ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* ctrl+f (or /find) finds text in the chat, lights up every hit and jumps between them with n and N ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* ctrl+r searches the prompts you sent before, in every chat, and puts the one you pick back into the prompt ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* ctrl+v or alt+v attaches the image on the clipboard (PowerShell on Windows, osascript on macOS, wl-paste or xclip on Linux) ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Dictation through your own Whisper server: set "transcription server", "transcription model" and "dictation language" in /settings (any OpenAI compatible /v1/audio/transcriptions, such as whisper.cpp, speaches or LocalAI) ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Each turn now keeps when it ended, the model that ran and the prompt tokens the server reported, so /usage can count them (stored locally only) ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* In the terminal a subagent's steps hang off its step as an indented branch that folds into its report when it is done, and its permission cards say which subagent asks ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* localcode automations list, add, run and remove manage automations from a terminal; run drives one from your own scheduler ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Over ACP a subagent's steps are tool calls with _meta.localcode.parent, its task call names it in _meta.localcode.subagent ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Reasoning models can think or not, per chat: ctrl+t or /think on|off|auto (low, medium, high for gpt-oss), shown in the status line, with "thinking" in /settings as the default ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Setting "threads at once" (default 1) limits how many threads run together; the others wait in line ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Tab completes what follows a command: models, themes, thinking levels, sessions, MCP servers, jobs, goal budgets and the choices of your own commands' argument-hint ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The / menu scrolls through long lists and says what it lists ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The agent can hand a wide search or a many-file question to a subagent with a fresh context and gets back only its short report, which keeps the context of local models small ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The agent can start a command in the background, like a dev server or a watcher, read its new output later and stop it; it asks like any other command and follows your permission rules ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The coordinator chat reports when a thread is done, fails or waits for you, and sums up once all threads ended ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The desktop app can ask side questions (_localcode/btw, streamed) and fork chats (_localcode/chats/fork); while a turn runs a fork copies only what is finished, and a goal comes along paused ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The desktop app can dictate through the agent (ACP: _localcode/voice/transcribe, result, cancel and status), and a transcription still running when the window reloads is not lost ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The desktop app can list, add and remove your notes for every project (_localcode/memory/*) ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The desktop app can list, read and stop a chat's background commands (_localcode/jobs/list, output, stop and the changed notification) ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The desktop app can list, sum up and revert a chat's changes (_localcode/changes/list, summary and revert) ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The desktop app can search inside all chats (_localcode/chats/search), quick for thousands of chats ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The desktop app's preview shows HTML pages, SVGs, pictures and Markdown files of a chat's folder through a file server of the agent's own on 127.0.0.1, which never hands out dot files or anything outside the folder ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The footer and the session sidebar say when something runs in the background ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The line above the prompt shows the chat's goal, where it stands and its budget; Ctrl+C pauses the goal and /continue brings it back paused ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* The thinking switch only appears where the server understands it: Ollama, LM Studio 0.4.8 or newer and llama.cpp; vLLM and others keep their own behavior ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Two subagents are built in: explore only reads and searches, general has the agent's tools with the same permissions, rules and hooks ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Vim keys in the prompt with normal and insert mode, turned on in /settings or with /vim ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* While the agent works, Enter queues your message and Tab steers the running turn: the agent gets it before its next step and the chat shows it as you, steering ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Your notes for every project now go with quick chats too, and a project's own rules win where they differ ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Your own slash commands: a Markdown file in ~/.localcode/commands (or a trusted project's .localcode/commands) becomes /name, with $ARGUMENTS and $1 to $9 filled in, and shows up in the / menu, /help and the desktop app ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Your own subagents are Markdown files in ~/.localcode/agents (a project's in .localcode/agents, in trusted folders) with a name, description, tools and an optional model ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Your own themes from ~/.localcode/themes/*.json, in the format the desktop app exports; files that are not a theme are skipped and /theme says why ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))


### 🐛 Bug Fixes

* A chat in its first turn stays in the chat list after a reload ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A chat keeps running when the desktop app's page reloads: the new page is told what still runs, and an open permission question is asked again instead of waiting forever ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A message sent into a running turn after its last step is no longer lost: it runs next as a message of its own ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A model that writes an empty thought with thinking off no longer shows an empty thinking block ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* A prompt history file that is not a list no longer breaks the prompt, and very long pastes are not kept in the history ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* An invalid value in /settings no longer closes the terminal app ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Answers meant for a page that reloaded no longer reach the new page under a request id it uses again ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Ollama's separate reasoning (message.thinking) shows as thinking instead of being dropped ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))
* Two of your messages in a row in a chat with another agent stay two when it is opened again ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))


### 📖 Documentation

* The README covers everything new: queued and steered messages, background commands, your own commands, /context, subagents, thinking, goals, /btw and /fork, threads, themes, automations, /usage, dictation, search, notes for every project, /diff and the browser template ([2b35cc5](https://github.com/LocalCode-AI/LocalCode/commit/2b35cc50fffd802b7131f82eae5fa7e9ae134fa6))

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
