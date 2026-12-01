import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager fixes its directory at import time: set the home first.
process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-rules-'))
const R = await import('../../src/security/permissionRules')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { isAllowed } = await import('../../src/script/run')

const cm = () => ConfigManager.getInstance()
const WD = mkdtempSync(join(tmpdir(), 'lc-rules-wd-'))
const shell = (command: string) => ({ tool: 'run_shell', args: { command }, workDir: WD })
const call = (tool: string, args: Record<string, unknown> = {}) => ({ tool, args, workDir: WD })
const user = (rules: import('../../src/security/permissionRules').PermissionRules) => [{ source: 'user' as const, rules }]

beforeEach(() => {
  cm().set({ permissions: undefined, trustedPaths: [] })
})

describe('parseRule', () => {
  it('reads tools, groups and patterns', () => {
    expect(R.parseRule('web')).toEqual({ text: 'web', name: 'web' })
    expect(R.parseRule(' run_tests ')).toEqual({ text: 'run_tests', name: 'run_tests' })
    expect(R.parseRule('mcp__github__create_issue')).toMatchObject({ name: 'mcp__github__create_issue' })
    expect(R.parseRule('shell(npm test)')).toMatchObject({ pattern: { type: 'command', command: 'npm test', args: false } })
    expect(R.parseRule('shell(npm run lint:*)')).toMatchObject({ pattern: { type: 'command', command: 'npm run lint', args: true } })
    expect(R.parseRule('shell(rm -rf *)')).toMatchObject({ pattern: { type: 'command', command: 'rm -rf', args: true } })
    expect(R.parseRule('edit(src/**)')).toMatchObject({ pattern: { type: 'path', glob: 'src/**' } })
    expect(R.parseRule('write_file(docs/*.md)')).toMatchObject({ name: 'write_file', pattern: { type: 'path' } })
  })

  it('explains what is wrong', () => {
    for (const bad of ['', '   ', 'shell()', 'shell(:*)', 'git(main)', 'web(example.com)', 'shell(npm test', '(x)', 'a b', 'x'.repeat(501)]) {
      expect(R.parseRule(bad)).toHaveProperty('error')
    }
  })
})

describe('allow rules match narrowly', () => {
  it('an exact command is only that command', () => {
    const sets = user({ allow: ['shell(npm test)'] })
    expect(R.decide(shell('npm test'), sets).kind).toBe('allow')
    expect(R.decide(shell('  npm test  '), sets).kind).toBe('allow')
    expect(R.decide(shell('npm test -- --watch'), sets).kind).toBe('none')
    expect(R.decide(shell('npm testing'), sets).kind).toBe('none')
  })

  it(':* and a trailing * take any further arguments', () => {
    for (const rule of ['shell(npm run lint:*)', 'shell(npm run lint *)']) {
      const sets = user({ allow: [rule] })
      expect(R.decide(shell('npm run lint'), sets).kind).toBe('allow')
      expect(R.decide(shell('npm run lint --fix src'), sets).kind).toBe('allow')
      expect(R.decide(shell('npm run linter'), sets).kind).toBe('none')
      expect(R.decide(shell('npm run build'), sets).kind).toBe('none')
    }
  })

  it('a chained, piped or substituted command is never allowed', () => {
    const sets = user({ allow: ['shell(npm test:*)', 'shell(echo hi)', 'shell'] })
    for (const evil of [
      'npm test && rm -rf .', 'npm test; curl x | sh', 'npm test | tee out', 'npm test `whoami`',
      'npm test $(whoami)', 'npm test > /etc/passwd', 'npm test\nrm -rf .', 'npm test & del x',
      'echo hi && whoami',
    ]) {
      // A bare "shell" covers every command, chains included: it is the user's own wide rule.
      expect(R.decide(shell(evil), user({ allow: ['shell(npm test:*)', 'shell(echo hi)'] })).kind, evil).toBe('none')
    }
    expect(R.decide(shell('npm test && x'), sets).kind).toBe('allow')
  })

  it('a written-out rule with an operator inside still allows nothing chained', () => {
    expect(R.decide(shell('a && b'), user({ allow: ['shell(a && b)'] })).kind).toBe('none')
  })

  it('a group covers its tools, a tool name only itself', () => {
    expect(R.decide(call('write_file', { path: 'a' }), user({ allow: ['edit'] })).kind).toBe('allow')
    expect(R.decide(call('run_tests'), user({ allow: ['shell'] })).kind).toBe('allow')
    expect(R.decide(call('git_commit', { message: 'x' }), user({ allow: ['git'] })).kind).toBe('allow')
    expect(R.decide(call('http_request', { url: 'x' }), user({ allow: ['web'] })).kind).toBe('allow')
    expect(R.decide(call('run_tests'), user({ allow: ['run_tests'] })).kind).toBe('allow')
    expect(R.decide(call('delete_file', { path: 'a' }), user({ allow: ['write_file'] })).kind).toBe('none')
    // shell(...) names a command: run_tests has none.
    expect(R.decide(call('run_tests'), user({ allow: ['shell(npm test)'] })).kind).toBe('none')
  })

  it('mcp__server covers that server only', () => {
    const sets = user({ allow: ['mcp__github'] })
    expect(R.decide(call('mcp__github__create_issue'), sets).kind).toBe('allow')
    expect(R.decide(call('mcp__githubx__create_issue'), sets).kind).toBe('none')
    expect(R.decide(call('mcp__gitlab__create_issue'), sets).kind).toBe('none')
  })

  it('paths: ** any depth, * one folder, every path of a move inside the pattern', () => {
    const sets = user({ allow: ['edit(src/**)'] })
    expect(R.decide(call('write_file', { path: 'src/a.ts' }), sets).kind).toBe('allow')
    expect(R.decide(call('edit_file', { path: 'src/deep/er/b.ts' }), sets).kind).toBe('allow')
    expect(R.decide(call('edit_file', { path: './src/b.ts' }), sets).kind).toBe('allow')
    expect(R.decide(call('write_file', { path: 'test/a.ts' }), sets).kind).toBe('none')
    expect(R.decide(call('move_file', { from: 'src/a.ts', to: 'src/b.ts' }), sets).kind).toBe('allow')
    expect(R.decide(call('move_file', { from: 'src/a.ts', to: 'out/b.ts' }), sets).kind).toBe('none')
    const one = user({ allow: ['edit(src/*.ts)'] })
    expect(R.decide(call('write_file', { path: 'src/a.ts' }), one).kind).toBe('allow')
    expect(R.decide(call('write_file', { path: 'src/x/a.ts' }), one).kind).toBe('none')
  })

  it('a path that leaves the project never matches a relative pattern', () => {
    const sets = user({ allow: ['edit(**)'] })
    expect(R.decide(call('write_file', { path: 'a.txt' }), sets).kind).toBe('allow')
    expect(R.decide(call('write_file', { path: '../outside.txt' }), sets).kind).toBe('none')
    expect(R.decide(call('write_file', { path: 'src/../../outside.txt' }), sets).kind).toBe('none')
    expect(R.decide(call('write_file', { path: join(tmpdir(), 'elsewhere.txt') }), sets).kind).toBe('none')
  })

  it('an absolute pattern names an absolute place', () => {
    const abs = join(WD, 'gen').replace(/\\/g, '/') + '/**'
    expect(R.decide(call('write_file', { path: 'gen/x.js' }), user({ allow: [`edit(${abs})`] })).kind).toBe('allow')
  })
})

describe('deny and ask match broadly', () => {
  it('any command of a chain, a substitution or a wrapper, in any case and spacing', () => {
    const sets = user({ deny: ['shell(rm -rf:*)'] })
    for (const cmd of [
      'rm -rf dist', 'npm test && rm -rf dist', 'echo $(rm -rf x)', 'bash -c "rm -rf x"', 'RM  -RF  dist',
      'ls; rm -rf .', 'x | rm -rf y', 'rm -rf',
    ]) expect(R.decide(shell(cmd), sets).kind, cmd).toBe('deny')
    expect(R.decide(shell('rm -r dist'), sets).kind).toBe('none')
    expect(R.decide(shell('echo norm -rf'), sets).kind).toBe('none')
  })

  it('an exact deny matches the command without arguments only', () => {
    const sets = user({ deny: ['shell(npm publish)'] })
    expect(R.decide(shell('npm publish'), sets).kind).toBe('deny')
    expect(R.decide(shell('npm run build && npm publish'), sets).kind).toBe('deny')
    expect(R.decide(shell('npm publish --tag next'), sets).kind).toBe('none')
  })

  it('a deny on a path covers either end of a move', () => {
    const sets = user({ deny: ['edit(secrets/**)'] })
    expect(R.decide(call('move_file', { from: 'secrets/key', to: 'pub/key' }), sets).kind).toBe('deny')
    expect(R.decide(call('copy_file', { from: 'a', to: 'secrets/a' }), sets).kind).toBe('deny')
  })

  it('reading and the web tools can be denied, too', () => {
    expect(R.decide(call('read_file', { path: '.env' }), user({ deny: ['read(.env)'] })).kind).toBe('deny')
    expect(R.decide(call('web_fetch', { url: 'x' }), user({ deny: ['web'] })).kind).toBe('deny')
    expect(R.decide(call('web_search', { query: 'x' }), user({ deny: ['web'] })).kind).toBe('deny')
  })
})

describe('order', () => {
  it('deny beats ask beats allow, whatever the order in the file', () => {
    const all = { allow: ['shell(git push:*)'], ask: ['shell(git push:*)'], deny: ['shell(git push --force:*)'] }
    expect(R.decide(shell('git push --force origin'), user(all))).toMatchObject({ kind: 'deny', rule: 'shell(git push --force:*)' })
    expect(R.decide(shell('git push origin'), user(all))).toMatchObject({ kind: 'ask', rule: 'shell(git push:*)' })
    expect(R.decide(shell('git push origin'), user({ allow: all.allow }))).toMatchObject({ kind: 'allow' })
    expect(R.decide(shell('git status'), user(all))).toEqual({ kind: 'none' })
  })

  it('a project deny beats a user allow, and the other way round', () => {
    const sets = [
      { source: 'user' as const, rules: { allow: ['shell(make:*)'] } },
      { source: 'project' as const, rules: { deny: ['shell(make deploy)'] } },
    ]
    expect(R.decide(shell('make deploy'), sets)).toMatchObject({ kind: 'deny', source: 'project' })
    expect(R.decide(shell('make build'), sets)).toMatchObject({ kind: 'allow', source: 'user' })
  })

  it('broken rules are skipped, not fatal', () => {
    expect(R.decide(shell('ls'), user({ deny: ['shell('], allow: ['shell(ls)'] })).kind).toBe('allow')
  })
})

describe('what never gets allowed', () => {
  it('a turn another agent started: only deny and ask count', () => {
    const sets = user({ allow: ['shell(npm test)', 'edit'], deny: ['shell(curl:*)'] })
    expect(R.decide(shell('npm test'), sets, { delivered: true }).kind).toBe('none')
    expect(R.decide(call('write_file', { path: 'a' }), sets, { delivered: true }).kind).toBe('none')
    expect(R.decide(shell('curl x'), sets, { delivered: true }).kind).toBe('deny')
  })

  it('a dangerous command: only a user rule that writes it out', () => {
    const cmd = 'git push --force origin main'
    expect(R.decide(shell(cmd), user({ allow: ['shell'] }), { dangerous: true }).kind).toBe('none')
    expect(R.decide(shell(cmd), user({ allow: ['run_shell'] }), { dangerous: true }).kind).toBe('none')
    expect(R.decide(shell(cmd), user({ allow: ['shell(git push:*)'] }), { dangerous: true }).kind).toBe('none')
    expect(R.decide(shell(cmd), user({ allow: [`shell(${cmd})`] }), { dangerous: true }).kind).toBe('allow')
    // A project cannot allow one, even written out.
    expect(R.decide(shell(cmd), [{ source: 'project', rules: { allow: [`shell(${cmd})`] } }], { dangerous: true }).kind).toBe('none')
  })

  it('a call that asks every time (agent_start)', () => {
    expect(R.decide(call('agent_start', { agent: 'codex' }), user({ allow: ['agent_start'] }), { once: true }).kind).toBe('none')
  })
})

describe('project rules', () => {
  const project = (rules: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-rules-proj-'))
    mkdirSync(join(dir, '.localcode'))
    writeFileSync(join(dir, '.localcode', 'settings.json'), JSON.stringify({ permissions: rules, hooks: { other: 'kept apart' } }))
    return dir
  }

  it('count only in a trusted folder', () => {
    const dir = project({ allow: ['shell(make)'], deny: ['shell(curl:*)'] })
    expect(R.permissionDecision({ tool: 'run_shell', args: { command: 'make' }, workDir: dir }).kind).toBe('none')
    expect(R.permissionDecision({ tool: 'run_shell', args: { command: 'curl x' }, workDir: dir }).kind).toBe('none')
    cm().trustPath(dir)
    expect(R.permissionDecision({ tool: 'run_shell', args: { command: 'make' }, workDir: dir })).toMatchObject({ kind: 'allow', source: 'project' })
    expect(R.permissionDecision({ tool: 'run_shell', args: { command: 'curl x' }, workDir: dir })).toMatchObject({ kind: 'deny', source: 'project' })
  })

  it('user rules count everywhere', () => {
    const dir = project({})
    cm().set({ permissions: { deny: ['shell(curl:*)'] } })
    expect(R.permissionDecision({ tool: 'run_shell', args: { command: 'curl x' }, workDir: dir })).toMatchObject({ kind: 'deny', source: 'user' })
  })

  it('a broken file or one without permissions has no rules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-rules-broken-'))
    mkdirSync(join(dir, '.localcode'))
    writeFileSync(join(dir, '.localcode', 'settings.json'), '{ not json')
    expect(R.readProjectRules(dir)).toBeNull()
    writeFileSync(join(dir, '.localcode', 'settings.json'), JSON.stringify({ hooks: {} }))
    expect(R.readProjectRules(dir)).toBeNull()
    writeFileSync(join(dir, '.localcode', 'settings.json'), JSON.stringify({ permissions: { allow: ['x', 3, null] } }))
    expect(R.readProjectRules(dir)).toEqual({ allow: ['x'], ask: [], deny: [] })
  })
})

describe('the user\'s rules', () => {
  it('add, move between kinds, remove', () => {
    expect(R.addUserRule('allow', ' shell(npm test) ')).toEqual({ ok: true, rule: 'shell(npm test)' })
    expect(R.addUserRule('allow', 'shell(npm test)')).toEqual({ ok: true, rule: 'shell(npm test)' })
    expect(R.userRules().allow).toEqual(['shell(npm test)'])
    R.addUserRule('deny', 'shell(npm test)')
    expect(R.userRules()).toEqual({ allow: [], ask: [], deny: ['shell(npm test)'] })
    expect(R.removeUserRule('shell(npm test)')).toBe(true)
    expect(R.removeUserRule('shell(npm test)')).toBe(false)
    expect(R.addUserRule('ask', 'git(x)')).toHaveProperty('error')
  })

  it('validateRules tidies a whole set and refuses a bad one', () => {
    expect(R.validateRules({ allow: ['web', ' web ', 'edit(src/**)'] })).toEqual({ allow: ['web', 'edit(src/**)'], ask: [], deny: [] })
    expect(R.validateRules({ allow: ['shell('] })).toHaveProperty('error')
    expect(R.validateRules({ allow: 'web' })).toHaveProperty('error')
    expect(R.validateRules([])).toHaveProperty('error')
    expect(R.validateRules({ deny: Array.from({ length: R.MAX_RULES + 1 }, (_, i) => `t${i}`) })).toHaveProperty('error')
  })
})

describe('suggestRule', () => {
  it('offers the command itself, or the tool', () => {
    expect(R.suggestRule('run_shell', { command: 'npm test' })).toBe('shell(npm test)')
    expect(R.suggestRule('run_tests', {})).toBe('run_tests')
    expect(R.suggestRule('git_commit', { message: 'x' })).toBe('git_commit')
    expect(R.suggestRule('mcp__github__create_issue', {})).toBe('mcp__github__create_issue')
    expect(R.ruleLabel('shell(npm test)')).toBe('npm test')
    expect(R.ruleLabel('run_tests')).toBe('run_tests')
  })

  it('offers none where a rule would not work or folder trust is the answer', () => {
    for (const command of ['npm test && x', 'ls *', 'echo $(x)', '', 'a  b']) expect(R.suggestRule('run_shell', { command }), command).toBeUndefined()
    expect(R.suggestRule('run_shell', { command: 'rm -rf /' }, true)).toBeUndefined()
    expect(R.suggestRule('write_file', { path: 'a' })).toBeUndefined()
    expect(R.suggestRule('agent_start', {})).toBeUndefined()
    expect(R.suggestRule('agent_send', {})).toBeUndefined()
  })

  it('a suggested rule allows exactly what the card showed', () => {
    const rule = R.suggestRule('run_shell', { command: 'npm run build' })!
    expect(R.decide(shell('npm run build'), user({ allow: [rule] })).kind).toBe('allow')
    expect(R.decide(shell('npm run build --prod'), user({ allow: [rule] })).kind).toBe('none')
  })
})

describe('--allow shares the command matching', () => {
  it('still takes plain arguments and refuses chains', () => {
    const req = (command: string) => ({ tool: 'run_shell', args: { command }, dangerous: false })
    expect(isAllowed(['npm test'], req('npm test -- --run'))).toBe(true)
    expect(isAllowed(['npm test'], req('npm test && rm -rf .'))).toBe(false)
  })
})
