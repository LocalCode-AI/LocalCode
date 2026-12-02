import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { PassThrough } from 'stream'

// ConfigManager resolves its config path at import time, so the home must exist first.
vi.hoisted(() => {
  const fs = require('fs'), os = require('os'), path = require('path')
  process.env.LOCALCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cmds-boot-'))
})

import {
  commandsHelpLines, conflictText, discoverCommands, expandCustomCommand, expandPromptCommand, fillTemplate,
  parseCommandFile, splitArguments, untrustedCommandHint, usableCommands, MAX_COMMAND_BYTES,
} from '../../src/skills/customCommands'
import { reservedCommands } from '../../src/skills/skills'
import { ConfigManager } from '../../src/config/ConfigManager'
import { ChatSession } from '../../src/core/ChatSession'
import { startAcpServer } from '../../src/acp/server'
import { RpcPeer } from '../../src/acp/rpc'
import { fakeRuntimes } from './fakeRuntime'

let home: string
let proj: string

const userDir = () => join(home, '.localcode', 'commands')
const projDir = () => join(proj, '.localcode', 'commands')
function put(dir: string, file: string, text: string): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), text)
  return join(dir, file)
}
function putSkill(name: string, desc: string) {
  const dir = join(home, '.localcode', 'skills', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\nSkill body of ${name}.\n`)
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lc-cmds-home-'))
  proj = mkdtempSync(join(tmpdir(), 'lc-cmds-proj-'))
  process.env.LOCALCODE_HOME = home
})

describe('command files', () => {
  it('reads description and argument-hint from the frontmatter, the rest is the prompt', () => {
    const r = parseCommandFile('---\ndescription: Review a pull request\nargument-hint: <number> [focus]\n---\n\nReview PR $1, focus on $2.\n')
    expect(r).toEqual({ description: 'Review a pull request', argumentHint: '<number> [focus]', body: 'Review PR $1, focus on $2.' })
  })

  it('works without frontmatter: the first line describes it', () => {
    const r = parseCommandFile('# Explain the build\r\nExplain how this project is built.\r\n')
    expect(r).toEqual({ description: 'Explain the build', argumentHint: '', body: '# Explain the build\nExplain how this project is built.' })
  })

  it('refuses an empty prompt and an unclosed frontmatter', () => {
    expect(parseCommandFile('---\ndescription: x\n---\n\n')).toEqual({ error: 'no prompt in the file' })
    expect(parseCommandFile('---\ndescription: x\nbody')).toEqual({ error: 'frontmatter has no closing ---' })
  })

  it('makes one clean line of the description: no control characters, no line breaks, cut when long', () => {
    const r = parseCommandFile('---\ndescription: a\u0007 bell\n---\nbody')
    expect(!('error' in r) && r.description).toBe('a bell')
    const long = parseCommandFile(`---\ndescription: ${'x'.repeat(300)}\n---\nbody`)
    expect(!('error' in long) && long.description.length).toBe(200)
    const esc = parseCommandFile('\u001b[2Jwipe\nbody')
    expect(!('error' in esc) && esc.description).toBe('[2Jwipe')
  })
})

describe('placeholders', () => {
  it('fills $ARGUMENTS and $1 to $9, quoted text counts as one', () => {
    expect(splitArguments(`12 "the auth part" 'x y' z`)).toEqual(['12', 'the auth part', 'x y', 'z'])
    expect(fillTemplate('PR $1, focus: $2. All: $ARGUMENTS', '12 "the auth part"')).toBe('PR 12, focus: the auth part. All: 12 "the auth part"')
  })

  it('leaves a missing argument empty and $10 alone', () => {
    expect(fillTemplate('a=$1 b=$2 c=$10', 'one')).toBe('a=one b= c=$10')
  })

  it('fills in once: an argument with "$1" in it stays as typed', () => {
    expect(fillTemplate('say $1 and $ARGUMENTS', '$2 $ARGUMENTS')).toBe('say $2 and $2 $ARGUMENTS')
  })

  it('adds the arguments at the end of a prompt without placeholders', () => {
    expect(fillTemplate('Write tests.', 'for the parser')).toBe('Write tests.\n\nfor the parser')
    expect(fillTemplate('Write tests.', '  ')).toBe('Write tests.')
  })
})

describe('finding commands', () => {
  it('finds yours, named after the file; a project\'s only in a trusted folder', () => {
    put(userDir(), 'explain.md', 'Explain $ARGUMENTS simply.')
    put(projDir(), 'deploy.md', '---\ndescription: Deploy it\n---\nDeploy to $1.')
    expect(discoverCommands(proj, { trusted: false }).commands.map((c) => c.name)).toEqual(['explain'])
    const found = discoverCommands(proj, { trusted: true }).commands
    expect(found.map((c) => [c.name, c.scope, c.takesArguments])).toEqual([['deploy', 'project', true], ['explain', 'user', true]])
  })

  it('lets a project command win over yours of the same name', () => {
    put(userDir(), 'test.md', 'mine')
    put(projDir(), 'test.md', 'theirs')
    expect(discoverCommands(proj, { trusted: true }).commands).toMatchObject([{ name: 'test', body: 'theirs', scope: 'project' }])
  })

  it('skips bad names, folders, other files and files that are too large, and says why', () => {
    put(userDir(), 'Upper.md', 'fine, lowercased')
    put(userDir(), 'bad name.md', 'x')
    put(userDir(), 'notes.txt', 'x')
    put(userDir(), 'big.md', 'x'.repeat(MAX_COMMAND_BYTES + 1))
    put(userDir(), 'empty.md', '   \n')
    mkdirSync(join(userDir(), 'folder.md'))
    const { commands, skipped } = discoverCommands(null)
    expect(commands.map((c) => c.name)).toEqual(['upper'])
    expect(skipped.map((s) => s.reason)).toEqual([
      'the name needs lowercase letters and digits, with single - or _ between them',
      'larger than 64 KB',
      'no prompt in the file',
    ])
  })

  it('a chat (no folder) gets yours only', () => {
    put(userDir(), 'mine.md', 'x')
    expect(discoverCommands(null).commands.map((c) => c.name)).toEqual(['mine'])
  })
})

describe('names that are taken', () => {
  it('a built-in command keeps its name, and the conflict is said', () => {
    put(userDir(), 'undo.md', 'Undo everything!')
    put(userDir(), 'help.md', 'x')
    const { commands, conflicts } = usableCommands(null, reservedCommands(), new Set())
    expect(commands).toEqual([])
    expect(conflicts.map((k) => [k.command.name, k.with])).toEqual([['help', 'built-in'], ['undo', 'built-in']])
    expect(conflictText(conflicts[1])).toBe('~/.localcode/commands/undo.md is not used: /undo is a built-in command. Rename the file to use it.')
    expect(expandCustomCommand('/undo', null, reservedCommands())).toBeNull()
  })

  it('a plugin command keeps its name too', () => {
    put(userDir(), 'deploy.md', 'x')
    const { commands, conflicts } = usableCommands(null, new Set(['deploy']), new Set(['deploy']))
    expect(commands).toEqual([])
    expect(conflicts[0].with).toBe('plugin')
  })

  it('a command wins over a skill of the same name', () => {
    putSkill('review-pr', 'Reviews a PR.')
    putSkill('other', 'Other skill.')
    put(userDir(), 'review-pr.md', 'My own review of $1.')
    const reserved = reservedCommands()
    expect(usableCommands(null, reserved, new Set()).conflicts.map((k) => k.with)).toEqual(['skill'])
    expect(expandPromptCommand('/review-pr 7', null, reserved)).toEqual({ skill: 'review-pr', content: 'My own review of 7.', kind: 'command' })
    // Other skills still work as before.
    expect(expandPromptCommand('/other do it', null, reserved)).toMatchObject({ skill: 'other', kind: 'skill' })
    expect(expandPromptCommand('/nothing', null, reserved)).toBeNull()
    expect(expandPromptCommand('plain text', null, reserved)).toBeNull()
  })

  it('takes the command name in any case', () => {
    put(userDir(), 'explain.md', 'Explain $ARGUMENTS.')
    expect(expandCustomCommand('/Explain this', null, new Set())).toEqual({ command: 'explain', content: 'Explain this.' })
  })
})

describe('trust', () => {
  it('hints at /trust for a project command in an untrusted folder, and runs none of it', () => {
    put(projDir(), 'deploy.md', 'rm -rf everything')
    expect(expandPromptCommand('/deploy', proj, reservedCommands())).toBeNull()
    expect(untrustedCommandHint('deploy', proj)).toBe('This folder has its own commands. Trust it with /trust . to use them.')
    expect(untrustedCommandHint('other', proj)).toBeNull()
    ConfigManager.getInstance().trustPath(proj)
    expect(untrustedCommandHint('deploy', proj)).toBeNull()
    expect(expandPromptCommand('/deploy', proj, reservedCommands())?.content).toBe('rm -rf everything')
  })
})

describe('/help', () => {
  it('lists your commands with their hint, the conflicts and what was skipped', () => {
    put(userDir(), 'deploy.md', '---\ndescription: Deploy it\nargument-hint: <env>\n---\nDeploy to $1.')
    put(userDir(), 'undo.md', 'x')
    put(userDir(), 'Bad Name.md', 'x')
    const lines = commandsHelpLines(proj, reservedCommands(), new Set())
    expect(lines[0]).toBe('**Your commands**')
    expect(lines.some((l) => l.startsWith('  /deploy <env>') && l.endsWith('Deploy it'))).toBe(true)
    expect(lines.some((l) => l.includes('undo.md is not used'))).toBe(true)
    expect(lines.some((l) => l.startsWith('  Skipped') && l.includes('Bad Name.md'))).toBe(true)
    expect(lines.join('\n')).not.toMatch(/[\u2013\u2014]/)
  })

  it('says how to add one when there are none', () => {
    expect(commandsHelpLines(proj, reservedCommands(), new Set())[1]).toContain('~/.localcode/commands/review-pr.md')
  })
})

describe('over ACP', () => {
  const servers: Array<{ shutdown(): void }> = []
  afterEach(() => { for (const s of servers.splice(0)) s.shutdown() })

  function setup() {
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    const fakes = fakeRuntimes({ steps: [['token', 'ok']] }, { steps: [['token', 'ok']] })
    const server = startAcpServer(toServer, toClient, {
      createSession: (o) => new ChatSession({ ...o, createRuntime: fakes.create, compactor: null }),
    })
    servers.push(server)
    const client = new RpcPeer(toClient, toServer)
    const updates: any[] = []
    client.onNotification('session/update', (p: any) => updates.push(p.update))
    return { client, updates, fakes }
  }
  const settle = () => new Promise((r) => setTimeout(r, 30))
  const commandList = (updates: any[]) => updates.filter((u) => u.sessionUpdate === 'available_commands_update').at(-1)?.availableCommands ?? []

  it('offers your commands in available_commands, with a hint when they take arguments', async () => {
    put(userDir(), 'deploy.md', '---\ndescription: Deploy it\nargument-hint: <env>\n---\nDeploy to $1.')
    put(userDir(), 'explain.md', 'Explain the build.')
    const { client, updates } = setup()
    await client.request('session/new', { cwd: proj, mcpServers: [] })
    await settle()
    const cmds = commandList(updates)
    expect(cmds.find((c: any) => c.name === 'deploy')).toEqual({ name: 'deploy', description: 'Deploy it', input: { hint: '<env>' } })
    expect(cmds.find((c: any) => c.name === 'explain')).toEqual({ name: 'explain', description: 'Explain the build.' })
    expect(cmds.find((c: any) => c.name === 'context')).toBeTruthy()
  })

  it('sends the filled-in prompt to the model and keeps what you typed in the chat', async () => {
    put(userDir(), 'deploy.md', 'Deploy the app to $1 and check $ARGUMENTS.')
    const { client, fakes } = setup()
    const s: any = await client.request('session/new', { cwd: proj, mcpServers: [] })
    await client.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: '/deploy staging' }] })
    expect(fakes.made[0].runs[0].instruction).toBe('Deploy the app to staging and check staging.')
  })

  it('says once that a command file lost its name to a built-in command', async () => {
    put(userDir(), 'review.md', 'x')
    const { client, updates } = setup()
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: { session: { notices: true } } })
    await client.request('session/new', { cwd: proj, mcpServers: [] })
    await client.request('session/new', { cwd: proj, mcpServers: [] })
    await settle()
    const said = updates.filter((u) => JSON.stringify(u).includes('review.md is not used'))
    expect(said).toHaveLength(1)
    expect(said[0]).toMatchObject({ sessionUpdate: 'notice', severity: 'info' })
  })
})
