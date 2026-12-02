import { describe, it, expect, beforeEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// The theme files live in the home's .localcode/themes: a home of its own, set
// before anything from src/ loads (ConfigManager fixes its folder at import).
const HOME = mkdtempSync(join(tmpdir(), 'lc-themes-'))
process.env.LOCALCODE_HOME = HOME
const DIR = join(HOME, '.localcode', 'themes')

const {
  applyThemeSetting, BASE_COLORS, builtinPalette, BUILTIN_THEMES, cleanName, contrast, currentTheme, findTheme, normalizeHex,
  paletteFrom, parseTheme, readThemeFiles, reloadThemes, themeCommand, themeNames, THEME_FILE_MAX,
} = await import('../../src/shared/themes')
const { theme, modeColors, DARK_PALETTE } = await import('../../src/shared/theme')
const { SETTINGS } = await import('../../src/shared/settings')
const { ConfigManager } = await import('../../src/config/ConfigManager')

const write = (name: string, data: unknown) => writeFileSync(join(DIR, name), typeof data === 'string' ? data : JSON.stringify(data))

beforeEach(() => {
  rmSync(DIR, { recursive: true, force: true })
  mkdirSync(DIR, { recursive: true })
  reloadThemes()
  applyThemeSetting('dark')
})

describe('built-in themes', () => {
  it('keeps dark exactly as it always was', () => {
    expect(builtinPalette('dark')).toEqual(DARK_PALETTE)
    expect(BUILTIN_THEMES).toEqual(['dark', 'light', 'contrast'])
  })

  it.each(['light', 'contrast'] as const)('keeps text readable and accents visible on a %s terminal', (name) => {
    const p = builtinPalette(name)
    const ground = BASE_COLORS[name].bg
    for (const k of ['text', 'textBright', 'textMuted', 'textDim', 'reasoning', 'accent', 'synPunct', 'diffAddFg', 'diffDelFg'] as const) {
      expect(contrast(p[k], k.startsWith('diff') ? p[k === 'diffAddFg' ? 'diffAddBg' : 'diffDelBg'] : ground), `${name} ${k}`).toBeGreaterThanOrEqual(4.5)
    }
    for (const k of ['primary', 'success', 'error', 'warn', 'modePlan', 'modeDebug'] as const) {
      expect(contrast(p[k], ground), `${name} ${k}`).toBeGreaterThanOrEqual(3)
    }
    for (const v of Object.values(p)) expect(v).toMatch(/^#[0-9A-F]{6}$/)
  })

  it('makes high contrast brighter than dark where it matters', () => {
    const hi = builtinPalette('contrast')
    for (const k of ['text', 'textMuted', 'textDim', 'textFaint', 'border'] as const) {
      expect(contrast(hi[k], '#000000'), k).toBeGreaterThan(contrast(DARK_PALETTE[k], '#000000'))
    }
  })
})

describe('switching', () => {
  it('changes the colours every component reads, the mode colours too', () => {
    expect(applyThemeSetting('light')).toEqual({ name: 'light' })
    expect(theme.text).toBe(builtinPalette('light').text)
    expect(modeColors.build.accent).toBe(theme.primary)
    expect(modeColors.plan.accent).toBe(theme.modePlan)
    expect(currentTheme()).toBe('light')
    applyThemeSetting('dark')
    expect(theme.text).toBe(DARK_PALETTE.text)
    expect(modeColors.build.accent).toBe(DARK_PALETTE.primary)
  })

  it('falls back to dark when the theme is gone, and says so', () => {
    applyThemeSetting('light')
    const r = applyThemeSetting('harbor')
    expect(r.name).toBe('dark')
    expect(r.error).toBe('Theme "harbor" was not found, so dark is in use.')
    expect(theme.text).toBe(DARK_PALETTE.text)
  })

  it('names the broken file when that is why', () => {
    write('harbor.json', '{ nope')
    reloadThemes()
    expect(applyThemeSetting('harbor').error).toBe('Theme "harbor" could not be used: harbor.json is not valid JSON, so dark is in use.')
  })
})

describe('your theme files', () => {
  it('reads the format the desktop app exports, and uses only the colours it knows', () => {
    write('harbor.json', { name: 'Harbor', base: 'winter', snow: true, colors: { ...BASE_COLORS.winter, blue: '#55AAFF' }, shadow: '0 0 0 red' })
    reloadThemes()
    expect(themeNames()).toEqual(['dark', 'light', 'contrast', 'Harbor'])
    const t = findTheme('HARBOR')!
    expect(t.name).toBe('Harbor')
    expect(t.palette.primary).toBe('#55AAFF')
    expect(applyThemeSetting('harbor')).toEqual({ name: 'Harbor' })
    expect(theme.primary).toBe('#55AAFF')
  })

  it('fills missing colours from the base and keeps what you read readable', () => {
    write('dim.json', { name: 'Dim', base: 'dark', colors: { text: '#333333', muted: '#222222' } })
    reloadThemes()
    const p = findTheme('dim')!.palette
    expect(contrast(p.text, BASE_COLORS.dark.bg)).toBeGreaterThanOrEqual(7)
    expect(contrast(p.textDim, BASE_COLORS.dark.bg)).toBeGreaterThanOrEqual(4.5)
    expect(p.success).toBe(paletteFrom('dark', BASE_COLORS.dark).success)
  })

  it('skips what is not a theme and says why, without stopping at it', () => {
    write('a-good.json', { name: 'Good', base: 'light', colors: { blue: '#123' } })
    write('bad-colour.json', { name: 'Bad', colors: { red: 'url(javascript:alert(1))' } })
    write('bad-base.json', { name: 'Neon', base: 'neon' })
    write('broken.json', '{')
    write('builtin.json', { name: 'Light' })
    write('twice.json', { name: 'good' })
    write('big.json', ' '.repeat(THEME_FILE_MAX + 1))
    write('array.json', [1, 2])
    write('notes.txt', 'not a theme')
    mkdirSync(join(DIR, 'folder.json'))
    const { themes, problems } = readThemeFiles(DIR)
    expect(themes.map((t) => t.name)).toEqual(['Good'])
    expect(themes[0].colors.blue).toBe('#112233')
    expect(Object.fromEntries(problems.map((p) => [p.file, p.error]))).toEqual({
      'array.json': 'not a theme: it needs a name, a base and colors',
      'bad-base.json': 'base must be dark, light, winter or contrast',
      'bad-colour.json': 'colors.red is not a hex colour like #5FA8FF',
      'big.json': 'too big to be a theme',
      'broken.json': 'not valid JSON',
      'builtin.json': '"Light" is a built-in theme',
      'twice.json': 'another file is already called "good"',
    })
  })

  it('takes a name from the file when it has none, and never shows escape codes', () => {
    write('Ocean.json', { colors: {} })
    write('evil.json', { name: '\u001b]0;pwned\u0007\u001b[2JReal\nname' })
    const names = readThemeFiles(DIR).themes.map((t) => t.name)
    expect(names).toContain('Ocean')
    const evil = names.find((n) => n.includes('Real'))!
    expect(evil).not.toMatch(/[\u0000-\u001f\u007f]/)
    expect(cleanName('a\u001b[31mb')).toBe('a b')
  })

  it('ignores a prototype key in a file', () => {
    const p = parseTheme(JSON.parse('{"name":"p","colors":{"__proto__":{"bg":"#000000"}},"__proto__":{"base":"light"}}'), 'p')
    expect(p).toEqual({ ok: true, theme: { name: 'p', base: 'dark', colors: BASE_COLORS.dark } })
    expect(({} as Record<string, unknown>).bg).toBeUndefined()
  })

  it('has no themes and no complaints when the folder is not there', () => {
    rmSync(DIR, { recursive: true, force: true })
    expect(readThemeFiles(DIR)).toEqual({ themes: [], problems: [] })
  })

  it('takes hex values only', () => {
    expect(normalizeHex('#abc')).toBe('#AABBCC')
    for (const bad of ['red', '#12345', 'abcdef', '#abcdefff', 5]) expect(normalizeHex(bad)).toBeNull()
  })
})

describe('/theme', () => {
  it('lists the themes, marks the one in use and names the files it skipped', () => {
    write('harbor.json', { name: 'Harbor', base: 'dark', colors: {} })
    write('broken.json', '{')
    const r = themeCommand('', () => {})
    expect(r.kind).toBe('info')
    if (r.kind !== 'info') return
    expect(r.lines[0]).toMatch(/^● dark/)
    expect(r.lines.some((l) => /^ {2}light +dark ink for a light terminal$/.test(l))).toBe(true)
    expect(r.lines.some((l) => /^ {2}Harbor +yours, from dark \(harbor\.json\)$/.test(l))).toBe(true)
    expect(r.lines).toContain('Skipped broken.json: not valid JSON.')
    expect(r.lines.at(-1)).toBe('/theme <name> uses one.')
  })

  it('uses a theme and keeps the choice; an unknown one changes nothing', () => {
    const saved: string[] = []
    expect(themeCommand(' Contrast ', (n) => saved.push(n))).toEqual({ kind: 'done', text: 'Theme: contrast.' })
    expect(saved).toEqual(['contrast'])
    expect(theme.text).toBe(builtinPalette('contrast').text)
    expect(themeCommand('neon', (n) => saved.push(n))).toEqual({ kind: 'error', text: 'No theme called "neon". /theme lists them.' })
    expect(saved).toEqual(['contrast'])
    expect(currentTheme()).toBe('contrast')
  })

  it('finds a file added while the app runs', () => {
    write('late.json', { name: 'Late' })
    expect(themeCommand('late', () => {})).toEqual({ kind: 'done', text: 'Theme: Late.' })
  })
})

describe('the theme setting', () => {
  const def = SETTINGS.find((d) => d.id === 'theme')!

  it('is a choice of the built-in themes and yours, under Interface', () => {
    write('harbor.json', { name: 'Harbor' })
    reloadThemes()
    expect(def.group).toBe('Interface')
    expect(def.kind).toBe('choice')
    expect(def.choices).toEqual(['dark', 'light', 'contrast', 'Harbor'])
  })

  it('puts the theme in use and keeps it in the config', () => {
    const cm = ConfigManager.getInstance()
    def.set!(cm, 'light')
    expect(cm.get().theme).toBe('light')
    expect(theme.text).toBe(builtinPalette('light').text)
    expect(def.show(cm.get())).toBe('light')
    const saved = JSON.parse(readFileSync(join(HOME, '.localcode', 'config.json'), 'utf8'))
    expect(saved.theme).toBe('light')
    def.set!(cm, 'dark')
  })
})

describe('the README', () => {
  it('has an example theme that loads', () => {
    const readme = readFileSync(join(__dirname, '..', '..', 'README.md'), 'utf8')
    const json = readme.match(/<!-- theme-example -->\s*```json\r?\n([\s\S]*?)```/)?.[1]
    expect(json, 'README has an example theme').toBeTruthy()
    expect(parseTheme(JSON.parse(json!), 'x')).toMatchObject({ ok: true })
  })
})
