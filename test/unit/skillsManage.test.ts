import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ConfigManager resolves its config path at import time, so the home must exist first.
vi.hoisted(() => {
  const fs = require('fs'), os = require('os'), path = require('path')
  process.env.LOCALCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-manage-boot-'))
})

import { saveSkill, deleteSkill, discoverSkills, readSkill, isEditableSkill, skillsCommand, untrustedSkillHint, reservedCommands } from '../../src/skills/skills'
import { ConfigManager } from '../../src/config/ConfigManager'
import { globalCommandRegistry } from '../../src/plugins/registry'

let home: string
let proj: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lc-manage-home-'))
  proj = mkdtempSync(join(tmpdir(), 'lc-manage-proj-'))
  process.env.LOCALCODE_HOME = home
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(proj, { recursive: true, force: true })
})

describe('saving skills', () => {
  it('save then list', () => {
    const desc = 'Use when: the user says "review" # now'
    const { path } = saveSkill({ name: 'review-pr', description: desc, body: 'Step one.\r\nStep two.', scope: 'user' })
    expect(path).toBe(join(home, '.localcode', 'skills', 'review-pr', 'SKILL.md'))
    const text = readFileSync(path, 'utf-8')
    expect(text).toBe('---\nname: review-pr\ndescription: "Use when: the user says \\"review\\" # now"\n---\n\nStep one.\nStep two.\n')
    const [s] = discoverSkills(null).skills
    expect(s.name).toBe('review-pr')
    expect(s.description).toBe(desc)
    expect(s.warnings).toEqual([])
    expect(readSkill(s).body).toBe('Step one.\nStep two.')
    expect(isEditableSkill(s, null, false)).toBe(true)
  })

  it('descriptions are always double-quoted', () => {
    const { path } = saveSkill({ name: 'a', description: 'Does a.', body: 'x', scope: 'user' })
    expect(readFileSync(path, 'utf-8')).toContain('\ndescription: "Does a."\n')
  })

  it('values YAML would retype or reject round trip', () => {
    const cases = ['[x]', 'true', '123', '- a', '&x', '`tick`', 'say "hi"', 'back\\slash', 'end \\', '"quoted"', '{a: 1}', 'null', '*ref', '!tag', '% x', '@x']
    cases.forEach((desc, i) => {
      const { path } = saveSkill({ name: `c${i}`, description: desc, body: 'x', scope: 'user' })
      const line = readFileSync(path, 'utf-8').split('\n').find(l => l.startsWith('description: '))!
      expect(line).toBe(`description: ${JSON.stringify(desc)}`)
      expect(discoverSkills(null).skills.find(s => s.name === `c${i}`)!.description).toBe(desc)
    })
  })

  it('refuses a save that would land beyond the 200-skill limit', () => {
    const lc = join(home, '.localcode', 'skills')
    for (let i = 0; i < 200; i++) {
      mkdirSync(join(lc, `s${i}`), { recursive: true })
      writeFileSync(join(lc, `s${i}`, 'SKILL.md'), `---\nname: s${i}\ndescription: S.\n---\nx\n`)
    }
    expect(discoverSkills(null).skills).toHaveLength(200)
    // A name that sorts after all of them in the same root would be the 201st.
    expect(() => saveSkill({ name: 'zz', description: 'Z.', body: 'x', scope: 'user' }))
      .toThrow('More than 200 skills; this one was not loaded.')
    expect(existsSync(join(lc, 'zz'))).toBe(false)
    // Overwriting one that is listed still works.
    saveSkill({ name: 's5', description: 'New.', body: 'y', scope: 'user', overwrite: true })
    expect(discoverSkills(null).skills.find(s => s.name === 's5')!.description).toBe('New.')
  })

  it('refuses bad input with plain sentences', () => {
    const base = { description: 'd', body: '', scope: 'user' as const }
    expect(() => saveSkill({ ...base, name: 'Bad Name' })).toThrow(/lowercase letters/)
    expect(() => saveSkill({ ...base, name: 'x'.repeat(65) })).toThrow(/1 to 64/)
    expect(() => saveSkill({ ...base, name: 'a', description: '  ' })).toThrow(/description/)
    expect(() => saveSkill({ ...base, name: 'a', description: 'd'.repeat(1025) })).toThrow(/1024/)
  })

  it('save refuses untrusted project', () => {
    const input = { name: 'p', description: 'd', body: 'b', scope: 'project' as const }
    expect(() => saveSkill({ ...input, cwd: proj })).toThrow('Trust this folder first to keep skills in it.')
    expect(() => saveSkill(input)).toThrow('Trust this folder first to keep skills in it.')
    expect(existsSync(join(proj, '.localcode'))).toBe(false)
    ConfigManager.getInstance().trustPath(proj)
    const { path } = saveSkill({ ...input, cwd: proj })
    expect(path).toBe(join(proj, '.localcode', 'skills', 'p', 'SKILL.md'))
    const found = discoverSkills(proj).skills
    expect(found[0].scope).toBe('project')
    expect(isEditableSkill(found[0], proj, true)).toBe(true)
  })

  it('save refuses existing without overwrite', () => {
    saveSkill({ name: 'a', description: 'one', body: 'b1', scope: 'user' })
    expect(() => saveSkill({ name: 'a', description: 'two', body: 'b2', scope: 'user' })).toThrow('A skill named a already exists.')
    saveSkill({ name: 'a', description: 'two', body: 'b2', scope: 'user', overwrite: true })
    const [s] = discoverSkills(null).skills
    expect(s.description).toBe('two')
    expect(readSkill(s).body).toBe('b2')
  })

  it('a save over an .agents skill creates the .localcode copy and leaves .agents alone', () => {
    const dir = join(home, '.agents', 'skills', 'a')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: a\ndescription: Old.\n---\nOld body\n')
    const { path } = saveSkill({ name: 'a', description: 'New.', body: 'n', scope: 'user' })
    expect(path).toBe(join(home, '.localcode', 'skills', 'a', 'SKILL.md'))
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toContain('Old body')
    const [s] = discoverSkills(null).skills
    expect(s.description).toBe('New.')
  })
})

describe('saving edge cases', () => {
  it('backslashes and indentation round trip', () => {
    const desc = 'Path C:\\tmp\\x says "hi" \\'
    saveSkill({ name: 'bs', description: desc, body: '\n\n    indented()\nrest   \n\n', scope: 'user' })
    const [s] = discoverSkills(null).skills
    expect(s.description).toBe(desc)
    expect(readSkill(s).body).toBe('    indented()\nrest')
    expect(readFileSync(s.file, 'utf-8')).toContain('\n---\n\n    indented()\nrest\n')
  })

  it('a project save over a user skill needs no overwrite, a user save under a project skill does', () => {
    ConfigManager.getInstance().trustPath(proj)
    saveSkill({ name: 'a', description: 'User.', body: 'u', scope: 'user' })
    saveSkill({ name: 'a', description: 'Project.', body: 'p', scope: 'project', cwd: proj })
    expect(discoverSkills(proj).skills[0].scope).toBe('project')
    expect(() => saveSkill({ name: 'a', description: 'x', body: 'y', scope: 'project', cwd: proj })).toThrow(/already exists/)
    saveSkill({ name: 'b', description: 'P.', body: 'p', scope: 'project', cwd: proj })
    expect(() => saveSkill({ name: 'b', description: 'U.', body: 'u', scope: 'user', cwd: proj })).toThrow(/takes precedence/)
  })

  it('a folder that differs from the name is not editable', () => {
    const dir = join(home, '.localcode', 'skills', 'bar')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: Foo.\n---\nx\n')
    const [s] = discoverSkills(null).skills
    expect(s.name).toBe('foo')
    expect(s.warnings.length).toBe(1)
    expect(isEditableSkill(s, null, false)).toBe(false)
  })

  it('refuses a save that another folder of the same or a higher root would shadow, even with overwrite', () => {
    const dir = join(home, '.localcode', 'skills', 'bar')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: Foo.\n---\nx\n')
    for (const overwrite of [false, true]) {
      expect(() => saveSkill({ name: 'foo', description: 'F.', body: 'y', scope: 'user', overwrite })).toThrow(`Another skill named foo in ${dir} takes precedence.`)
    }
    expect(existsSync(join(home, '.localcode', 'skills', 'foo'))).toBe(false)
    // A nested same-name skill in the same root counts the same way.
    const nested = join(home, '.localcode', 'skills', 'grp', 'baz')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'SKILL.md'), '---\nname: baz\ndescription: Baz.\n---\nx\n')
    expect(() => saveSkill({ name: 'baz', description: 'B.', body: 'y', scope: 'user', overwrite: true })).toThrow(/takes precedence/)
  })

  it('a truncated body is not editable and is never overwritten', () => {
    const dir = join(home, '.localcode', 'skills', 'big')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: big\ndescription: Big.\n---\n${'x'.repeat(70 * 1024)}\n`)
    const [s] = discoverSkills(null).skills
    expect(s.truncated).toBe(true)
    expect(isEditableSkill(s, null, false)).toBe(false)
    expect(() => saveSkill({ name: 'big', description: 'Big.', body: readSkill(s).body, scope: 'user', overwrite: true }))
      .toThrow('This skill is too large to edit here. Edit SKILL.md directly.')
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).not.toContain('[cut off]')
  })
})

describe('deleting skills', () => {
  it('deletes a project skill, and a user skill is not found in the project scope', () => {
    ConfigManager.getInstance().trustPath(proj)
    saveSkill({ name: 'p', description: 'P.', body: 'x', scope: 'project', cwd: proj })
    saveSkill({ name: 'u', description: 'U.', body: 'x', scope: 'user' })
    expect(() => deleteSkill({ name: 'u', scope: 'project', cwd: proj })).toThrow('No skill named u in that scope.')
    deleteSkill({ name: 'p', scope: 'project', cwd: proj })
    expect(existsSync(join(proj, '.localcode', 'skills', 'p'))).toBe(false)
    expect(discoverSkills(proj).skills.map(s => s.name)).toEqual(['u'])
  })

  it('deleting a switched-off skill clears its off switch', () => {
    const cm = ConfigManager.getInstance()
    saveSkill({ name: 'gone', description: 'G.', body: 'x', scope: 'user' })
    cm.setSkillEnabled('gone', false)
    deleteSkill({ name: 'gone', scope: 'user' })
    expect(cm.disabledSkills()).not.toContain('gone')
    saveSkill({ name: 'gone', description: 'G.', body: 'x', scope: 'user' })
    expect(cm.isSkillEnabled('gone')).toBe(true)
  })

  it('keeps the off switch while a same-name skill remains', () => {
    const cm = ConfigManager.getInstance()
    cm.trustPath(proj)
    saveSkill({ name: 'dup', description: 'U.', body: 'x', scope: 'user' })
    saveSkill({ name: 'dup', description: 'P.', body: 'x', scope: 'project', cwd: proj })
    cm.setSkillEnabled('dup', false)
    deleteSkill({ name: 'dup', scope: 'project', cwd: proj })
    expect(cm.disabledSkills()).toContain('dup')
    cm.setSkillEnabled('dup', true)
  })

  it('delete only in .localcode', () => {
    const agents = join(home, '.agents', 'skills', 'b')
    mkdirSync(agents, { recursive: true })
    writeFileSync(join(agents, 'SKILL.md'), '---\nname: b\ndescription: B.\n---\nx\n')
    saveSkill({ name: 'a', description: 'A.', body: 'x', scope: 'user' })
    writeFileSync(join(home, '.localcode', 'skills', 'a', 'notes.txt'), 'n')

    expect(() => deleteSkill({ name: 'b', scope: 'user' })).toThrow('Only skills in a .localcode/skills folder can be deleted here.')
    expect(existsSync(join(agents, 'SKILL.md'))).toBe(true)
    expect(() => deleteSkill({ name: '../x', scope: 'user' })).toThrow(/name/)
    expect(() => deleteSkill({ name: 'nope', scope: 'user' })).toThrow('No skill named nope in that scope.')
    expect(() => deleteSkill({ name: 'a', scope: 'project', cwd: proj })).toThrow('Trust this folder first')

    deleteSkill({ name: 'a', scope: 'user' })
    expect(existsSync(join(home, '.localcode', 'skills', 'a'))).toBe(false)
    expect(discoverSkills(null).skills.map(s => s.name)).toEqual(['b'])
  })

  it('agents skills are not editable', () => {
    const dir = join(home, '.agents', 'skills', 'b')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: b\ndescription: B.\n---\nx\n')
    expect(isEditableSkill(discoverSkills(null).skills[0], null, false)).toBe(false)
  })
})

describe('/skills text', () => {
  it('lists name, on or off, scope and description, and toggles', () => {
    saveSkill({ name: 'a', description: 'Does a.', body: 'x', scope: 'user' })
    ConfigManager.getInstance().trustPath(proj)
    saveSkill({ name: 'review-pr', description: 'Reviews pull requests.', body: 'x', scope: 'project', cwd: proj })
    const list = () => skillsCommand('', proj).lines.join('\n')

    expect(list()).toContain('  a            on   user      Does a.')
    expect(list()).toContain('  review-pr    on   project   Reviews pull requests.')
    expect(list()).toContain('/skills on <name>   /skills off <name>   Folders: ~/.localcode/skills, .localcode/skills')

    expect(skillsCommand('off a', proj).ok).toBe(true)
    expect(ConfigManager.getInstance().isSkillEnabled('a')).toBe(false)
    expect(list()).toContain('  a            off  user      Does a.')
    skillsCommand('on a', proj)
    expect(ConfigManager.getInstance().isSkillEnabled('a')).toBe(true)

    expect(skillsCommand('off ghost', proj)).toEqual({ ok: false, lines: ['No skill named ghost. Type /skills for the list.'] })
    expect(skillsCommand('on', proj).ok).toBe(false)
    expect(skillsCommand('wat', proj).ok).toBe(false)
  })

  it('says so when an untrusted folder has its own skills', () => {
    const hint = 'This folder has its own skills. Trust it with /trust . to use them.'
    expect(skillsCommand('', proj).lines).not.toContain(`  ${hint}`)
    for (const sub of ['.localcode', '.agents']) {
      const p = mkdtempSync(join(tmpdir(), 'lc-manage-untrusted-'))
      const dir = join(p, sub, 'skills', 'foo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: Foo.\n---\nx\n')
      expect(skillsCommand('', p).lines).toContain(`  ${hint}`)
      expect(untrustedSkillHint('foo', p)).toBe(hint)
      expect(untrustedSkillHint('bar', p)).toBeNull()
      ConfigManager.getInstance().trustPath(p)
      expect(skillsCommand('', p).lines).not.toContain(`  ${hint}`)
      expect(untrustedSkillHint('foo', p)).toBeNull()
      ConfigManager.getInstance().untrustPath(p)
      rmSync(p, { recursive: true, force: true })
    }
  })

  it('the home folder is not an untrusted project', () => {
    saveSkill({ name: 'mine', description: 'M.', body: 'x', scope: 'user' })
    expect(skillsCommand('', home).lines.join('\n')).not.toContain('Trust it with')
    expect(untrustedSkillHint('mine', home)).toBeNull()
  })

  it('shows warnings and marks skills a plugin command hides', () => {
    const dir = join(home, '.localcode', 'skills', 'bar')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: Foo.\n---\nx\n')
    saveSkill({ name: 'deploy', description: 'Deploys.', body: 'x', scope: 'user' })
    globalCommandRegistry.addCommand({ cmd: '/deploy', description: 'Plugin deploy', handler: async () => ({ type: 'done', content: '' }) }, 'p')
    try {
      const lines = skillsCommand('', proj).lines
      const foo = lines.findIndex(l => l.startsWith('  foo '))
      expect(lines[foo + 1]).toMatch(/^ +name "foo" does not match the folder "bar"$/)
      expect(lines.find(l => l.startsWith('  deploy '))).toMatch(/Deploys\. \(hidden by a plugin command\)$/)
      expect(reservedCommands().has('deploy')).toBe(true)
    } finally {
      globalCommandRegistry.removePluginCommands('p')
    }
    expect(reservedCommands().has('deploy')).toBe(false)
    expect(skillsCommand('', proj).lines.join('\n')).not.toContain('hidden by a plugin command')
  })
})
