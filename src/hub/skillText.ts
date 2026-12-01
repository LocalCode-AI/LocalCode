// The skill that teaches foreign agents (Claude Code, Codex, ...) to talk to
// LocalCode sessions through `localcode agents`. Format: agentskills.io.

export const AGENTS_SKILL_NAME = 'localcode-agents'

export const AGENTS_SKILL = `---
name: ${AGENTS_SKILL_NAME}
description: Talk to LocalCode sessions running on this computer. Use it when the user asks you to ask, brief, hand work to or get an answer from another LocalCode agent or chat, or wants to see which LocalCode sessions are open.
---

# Talking to LocalCode sessions

LocalCode sessions on this computer register with a local hub. The \`localcode agents\` command lists them and sends them messages. Nothing leaves this computer.

## Commands

- \`localcode agents list\` shows the open sessions: id, name, kind, state and folder. Add \`--json\` for machine-readable output.
- \`localcode agents send <id|name> "<text>" [--wait] [--timeout <s>] [--from <name>]\` sends a message. Without \`--wait\` it returns at once. With \`--wait\` it prints the answer to this message (default timeout 120 s).
- Quote the text. Everything after the target is the message, and \`--\` ends the options.
- \`localcode agents read <id|name>\` prints the last answer of a session, or its state when there is none yet.
- \`localcode agents wait <id|name> [--timeout <s>]\` waits until the session finishes its current turn, then prints the answer.

A name matches case-insensitively. If it matches several sessions, the command lists them and you pick an id.

## Rules

- Your message shows up in the other chat as coming from you, not from the user. Set \`--from <name>\` to say who you are, for example \`--from claude-code\`.
- The other session asks its own user before every step that changes something or runs a command, also in folders that user trusts. Only reading, searching and type checks run without asking. You cannot answer those prompts, and a state of \`blocked\` means it waits for its user.
- \`@path\` in your message stays text; the session opens files itself when it needs them.
- A session that is \`working\` queues your message and handles it after the current turn. You may have one pending message per session.
- Messages that bounce between agents are stopped after three hops.

## Exit codes

0 ok, 1 error (also: no LocalCode session is running), 2 not found or ambiguous name, 3 timeout.

## Example

\`\`\`
localcode agents list
localcode agents send api-server "Which port does the dev server use?" --wait --from claude-code
\`\`\`
`
