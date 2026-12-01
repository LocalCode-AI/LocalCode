import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync } from 'fs'
import { join, relative } from 'path'
import { tmpdir } from 'os'

// ConfigManager resolves its config path at import time, so the home must exist first.
vi.hoisted(() => {
  const fs = require('fs'), os = require('os'), path = require('path')
  process.env.LOCALCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-skills-boot-'))
})

import {
  discoverSkills, parseSkillFile, readSkill, skillCatalog, catalogBudget, skillRoots, enabledSkills, SKILL_NAME,
} from '../../src/skills/skills'
import { ConfigManager } from '../../src/config/ConfigManager'

let home: string
let proj: string

function put(root: string, folder: string, name: string | null, desc: string | null, body = 'Body') {
  const dir = join(root, folder)
  mkdirSync(dir, { recursive: true })
  const fm = [name !== null ? `name: ${name}` : '', desc !== null ? `description: ${desc}` : ''].filter(Boolean).join('\n')
  writeFileSync(join(dir, 'SKILL.md'), `---\n${fm}\n---\n${body}\n`)
  return dir
}

const uLc = () => join(home, '.localcode', 'skills')
const uAg = () => join(home, '.agents', 'skills')
const pLc = () => join(proj, '.localcode', 'skills')
const pAg = () => join(proj, '.agents', 'skills')

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lc-skills-home-'))
  proj = mkdtempSync(join(tmpdir(), 'lc-skills-proj-'))
  process.env.LOCALCODE_HOME = home
})

describe('skills discovery', () => {
  it('finds user and project skills', () => {
    put(uLc(), 'a', 'a', 'A.')
    put(uAg(), 'b', 'b', 'B.')
    put(pLc(), 'c', 'c', 'C.')
    put(pAg(), 'd', 'd', 'D.')
    const all = discoverSkills(proj, { trusted: true }).skills
    expect(all.map(s => s.name).sort()).toEqual(['a', 'b', 'c', 'd'])
    const un = discoverSkills(proj, { trusted: false }).skills
    expect(un.map(s => s.name).sort()).toEqual(['a', 'b'])
    expect(un.every(s => s.scope === 'user')).toBe(true)
    expect(discoverSkills(null).skills).toHaveLength(2)
    expect(skillRoots(proj, false).every(r => r.scope === 'user')).toBe(true)
  })

  it('precedence', () => {
    put(uAg(), 'review-pr', 'review-pr', 'User one.')
    const pdir = put(pLc(), 'review-pr', 'review-pr', 'Project one.')
    const { skills } = discoverSkills(proj, { trusted: true })
    expect(skills).toHaveLength(1)
    expect(skills[0].scope).toBe('project')
    expect(skills[0].file).toBe(join(pdir, 'SKILL.md'))
  })

  it('crlf and bom', () => {
    const r = parseSkillFile('\uFEFF---\r\nname: a\r\ndescription: Does a.\r\n---\r\nBody\r\n', 'a')
    expect(r).toMatchObject({ name: 'a', description: 'Does a.', body: 'Body' })
  })

  it('lenient parsing', () => {
    put(uLc(), 'nodesc', 'nodesc', null)
    put(uLc(), 'folder-x', 'other-name', 'Mismatch.')
    put(uLc(), 'noname', null, 'No name.')
    put(uLc(), 'colon', 'colon', '"Use when: x"')
    mkdirSync(join(uLc(), 'folded'), { recursive: true })
    writeFileSync(join(uLc(), 'folded', 'SKILL.md'), '---\nname: folded\ndescription: >\n  line one\n  line two\n---\nB\n')
    mkdirSync(join(uLc(), 'open'), { recursive: true })
    writeFileSync(join(uLc(), 'open', 'SKILL.md'), '---\nname: open\ndescription: x\nno close\n')
    const { skills, skipped } = discoverSkills(null)
    const by = Object.fromEntries(skills.map(s => [s.name, s]))
    expect(skipped.map(s => s.file).sort()).toEqual([join(uLc(), 'nodesc', 'SKILL.md'), join(uLc(), 'open', 'SKILL.md')].sort())
    expect(by['other-name'].warnings.join()).toMatch(/does not match the folder/)
    expect(by['noname'].name).toBe('noname')
    expect(by['noname'].warnings.length).toBeGreaterThan(0)
    expect(by['colon'].description).toBe('Use when: x')
    expect(by['folded'].description).toBe('line one line two')
  })

  it('folds indented continuation lines and collapses block descriptions', () => {
    const fm = (d: string) => `---\nname: a\ndescription:${d}\n---\n`
    expect(parseSkillFile(fm(' first\n  second'), 'a')).toMatchObject({ description: 'first second' })
    expect(parseSkillFile(fm('\n  on its own line'), 'a')).toMatchObject({ description: 'on its own line' })
    expect(parseSkillFile(fm(' |\n  one\n  two'), 'a')).toMatchObject({ description: 'one two' })
    expect(parseSkillFile(fm(' x\n\ty'), 'a')).toMatchObject({ description: 'x y' })
  })

  it('cuts long descriptions and rejects long names', () => {
    const long = parseSkillFile(`---\nname: a\ndescription: ${'d'.repeat(1100)}\n---\n`, 'a')
    expect('error' in long).toBe(false)
    if (!('error' in long)) {
      expect(long.description).toHaveLength(1024)
      expect(long.warnings.join()).toMatch(/1024/)
    }
    const n = 'n'.repeat(65)
    expect(parseSkillFile(`---\nname: ${n}\ndescription: x\n---\n`, n)).toHaveProperty('error')
  })

  it('keeps user scope when the project is the home dir', () => {
    put(uLc(), 'a', 'a', 'A.')
    const { skills } = discoverSkills(home, { trusted: true })
    expect(skills).toHaveLength(1)
    expect(skills[0].scope).toBe('user')
  })

  it('resolves a relative cwd', () => {
    put(pLc(), 'r', 'r', 'R.')
    const [s] = discoverSkills(relative(process.cwd(), proj), { trusted: true }).skills
    expect(s.file).toBe(join(proj, '.localcode', 'skills', 'r', 'SKILL.md'))
  })

  it('invalid name', () => {
    put(uLc(), 'bad', 'Bad_Name', 'x')
    const { skills, skipped } = discoverSkills(null)
    expect(skills).toHaveLength(0)
    expect(skipped).toHaveLength(1)
    expect(skipped[0].reason).toMatch(/name/i)
    expect(SKILL_NAME.test('ok-name1')).toBe(true)
  })

  it('symlink loop and caps', ctx => {
    mkdirSync(uLc(), { recursive: true })
    try { symlinkSync(uLc(), join(uLc(), 'loop'), 'junction') } catch (e: any) {
      if (e.code === 'EPERM') ctx.skip()
      throw e
    }
    put(uLc(), 'ok', 'ok', 'Fine.')
    const found = discoverSkills(null).skills
    expect(found).toHaveLength(1)
    // 'loop' sorts before 'ok', so without the realpath guard the file would go through it.
    expect(found[0].file).toBe(join(uLc(), 'ok', 'SKILL.md'))

    put(uLc(), 'a/b/c/d', 'deep4', 'Depth 4.')
    put(uLc(), 'e/f/g/h/i', 'deep5', 'Depth 5.')
    const names = discoverSkills(null).skills.map(s => s.name)
    expect(names).toContain('deep4')
    expect(names).not.toContain('deep5')

    for (let i = 0; i < 201; i++) put(uAg(), `s${i}`, `s${i}`, 'x')
    const capped = discoverSkills(null)
    expect(capped.skills).toHaveLength(200)
    // 203 in all (ok and deep4 too): the three over the limit are reported, not dropped in silence.
    const over = capped.skipped.filter(k => k.reason === 'More than 200 skills; this one was not loaded.')
    expect(over).toHaveLength(3)
    const listed = capped.skills.map(s => s.file)
    for (const k of over) expect(listed).not.toContain(k.file)
  })

  it('skips .git and node_modules', () => {
    put(uLc(), '.git/x', 'gitx', 'x')
    put(uLc(), 'node_modules/y', 'nmy', 'x')
    put(uLc(), 'real', 'real', 'x')
    expect(discoverSkills(null).skills.map(s => s.name)).toEqual(['real'])
  })
})

describe('skills output', () => {
  it('catalog', () => {
    const mk = (n: string, d: string) => ({ name: n, description: d, dir: `/abs/${n}`, file: `/abs/${n}/SKILL.md`, scope: 'user' as const, warnings: [] })
    expect(skillCatalog([])).toBe('')
    expect(skillCatalog([mk('a', 'Does a & b.'), mk('b', 'Does <b>.')])).toBe(
      '<available_skills>\n<skill>\n<name>a</name>\n<description>Does a &amp; b.</description>\n<location>/abs/a/SKILL.md</location>\n</skill>\n' +
      '<skill>\n<name>b</name>\n<description>Does &lt;b&gt;.</description>\n<location>/abs/b/SKILL.md</location>\n</skill>\n</available_skills>')
  })

  describe('catalog budget', () => {
    const mk = (n: string, d: string) => ({ name: n, description: d, dir: `/abs/skills/${n}`, file: `/abs/skills/${n}/SKILL.md`, scope: 'user' as const, warnings: [] })
    const many = (count: number, len: number) => Array.from({ length: count }, (_, i) => mk(`skill-${i}`, `${i} `.padEnd(len, 'x')))

    it('200 skills with 1024-char descriptions stay under 8000 chars and keep every name', () => {
      const skills = many(200, 1024)
      const c = skillCatalog(skills)
      expect(c.length).toBeLessThanOrEqual(8000)
      for (const s of skills) expect(c).toContain(s.name)
      expect(c).toMatch(/<more_skills>skill-\d+(, skill-\d+)*<\/more_skills>\nCall use_skill with a name to read a skill\./)
      expect(c.startsWith('<available_skills>')).toBe(true)
    })

    it('cuts descriptions to 200 chars first', () => {
      const skills = many(10, 1024)
      const c = skillCatalog(skills)
      expect(c).not.toContain('<more_skills>')
      expect(c.length).toBeLessThanOrEqual(8000)
      const descs = [...c.matchAll(/<description>([^<]*)<\/description>/g)].map(m => m[1])
      expect(descs).toHaveLength(10)
      expect(descs.every(d => d.length <= 200)).toBe(true)
    })

    it('a full catalog that fits is unchanged', () => {
      const skills = many(5, 300)
      expect(skillCatalog(skills)).toBe(skillCatalog(skills, 1_000_000))
      expect(skillCatalog(skills)).toContain(skills[0].description)
    })

    it('a small budget still names every skill', () => {
      const skills = many(30, 500)
      const c = skillCatalog(skills, 1000)
      for (const s of skills) expect(c).toContain(s.name)
      expect(c).toContain('<more_skills>')
    })

    it('budget follows the context window when it is known', () => {
      expect(catalogBudget(null)).toBe(8000)
      expect(catalogBudget(4096)).toBe(Math.floor(4096 * 0.1 * 4))
      expect(catalogBudget(128000)).toBe(8000)
    })
  })

  it('readSkill', () => {
    const dir = put(uLc(), 'a', 'a', 'A.', 'The body')
    mkdirSync(join(dir, 'scripts'))
    writeFileSync(join(dir, 'scripts', 'run.sh'), '#!/bin/sh')
    writeFileSync(join(dir, 'reference.md'), 'ref')
    const [s] = discoverSkills(null).skills
    const r = readSkill(s)
    expect(r.body).toBe('The body')
    expect(r.files).toEqual(['reference.md', 'scripts/run.sh'])
  })

  it('caps the body at 64 KB', () => {
    put(uLc(), 'big', 'big', 'x', 'z'.repeat(70 * 1024))
    const [s] = discoverSkills(null).skills
    expect(readSkill(s).body.endsWith('\n\n[cut off]')).toBe(true)
  })
})

describe('skills disabled', () => {
  it('disabled', () => {
    put(uLc(), 'a', 'a', 'A.')
    put(uLc(), 'b', 'b', 'B.')
    const cm = ConfigManager.getInstance()
    cm.setSkillEnabled('a', false)
    expect(cm.isSkillEnabled('a')).toBe(false)
    expect(enabledSkills(null).map(s => s.name)).toEqual(['b'])
    const cfg = JSON.parse(readFileSync(cm.getConfigPath(), 'utf-8'))
    expect(cfg.skills.disabled).toEqual(['a'])
    expect(cm.isSkillEnabled('never-mentioned')).toBe(true)
    cm.setSkillEnabled('a', true)
    expect(cm.disabledSkills()).toEqual([])
  })
})
