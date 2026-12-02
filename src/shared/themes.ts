// The terminal's themes: the original dark one, light (for a light
// terminal), high contrast, and your own from ~/.localcode/themes/*.json.
//
// A theme file has the same format the desktop app exports (README, "Themes"):
//
//   { "name": "Harbor", "base": "dark", "colors": { "bg": "#0F141A", "text": "#D5DCE3", ... } }
//
// base is dark, light, winter or contrast; colors are hex values for bg,
// panel, text, muted, border, blue, green, red and brass (missing ones come
// from the base). Everything else in a file is ignored, a colour that is not
// a hex value refuses the file, and nothing in it is ever run. The terminal
// keeps its own background: bg only tells which tones read on it.

import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { localcodeHome } from './home'
import { DARK_PALETTE, applyPalette, type Palette } from './theme'

export type ThemeBase = 'dark' | 'light' | 'winter' | 'contrast'
export const THEME_BASES: ThemeBase[] = ['dark', 'light', 'winter', 'contrast']
/** The built-in themes, in the order /theme and /settings show them. */
export const BUILTIN_THEMES = ['dark', 'light', 'contrast'] as const
export const BUILTIN_HINT: Record<(typeof BUILTIN_THEMES)[number], string> = {
  dark: 'the original, for a dark terminal',
  light: 'dark ink for a light terminal',
  contrast: 'brighter text and accents on a dark terminal',
}

export const COLOR_KEYS = ['bg', 'panel', 'text', 'muted', 'border', 'blue', 'green', 'red', 'brass'] as const
export type ColorKey = (typeof COLOR_KEYS)[number]
export type ThemeColors = Record<ColorKey, string>

/** A theme file is a few hundred bytes; anything far bigger is not one and is not read. */
export const THEME_FILE_MAX = 64 * 1024
/** At most this many files are looked at. */
const FILES_MAX = 100
const NAME_MAX = 40

/** The nine colours of each base (the desktop app's tokens, contrast the terminal's own). */
export const BASE_COLORS: Record<ThemeBase, ThemeColors> = {
  dark: { bg: '#0D1015', panel: '#1C1E24', text: '#D3D5DA', muted: '#A2A7B0', border: '#2A2E36', blue: '#5FA8FF', green: '#8CD39B', red: '#EE7D7D', brass: '#E0B868' },
  light: { bg: '#FBFAF8', panel: '#EFEEEA', text: '#2A2D33', muted: '#50555E', border: '#E3E1DB', blue: '#1B64C6', green: '#22753B', red: '#C13A3A', brass: '#8E600F' },
  winter: { bg: '#0A111E', panel: '#18233A', text: '#D7E0EE', muted: '#A7B4C8', border: '#233049', blue: '#7CC4FF', green: '#7FD3A0', red: '#F2737C', brass: '#F3C66C' },
  contrast: { bg: '#000000', panel: '#16181C', text: '#F4F5F7', muted: '#D0D4DA', border: '#5A606A', blue: '#7DBBFF', green: '#8CE9A2', red: '#FF8F8F', brass: '#FFD27A' },
}
/** The colours a file does not set: code, debug mode and plan mode. */
const BASE_EXTRA: Record<ThemeBase, { code: string; rose: string; sea: string }> = {
  dark: { code: '#C9B6E8', rose: '#EE98AE', sea: '#6FCDBE' },
  light: { code: '#6A47B3', rose: '#AC3A5D', sea: '#1F7A70' },
  winter: { code: '#CDB8F0', rose: '#F29BB5', sea: '#6FD3C6' },
  contrast: { code: '#DCC8FF', rose: '#FFA8C0', sea: '#7FE6D6' },
}

// ── Colour arithmetic ──────────────────────────────────────────────────────

/** `#abc` or `#AABBCC` (any case) as `#AABBCC`; anything else is null. */
export function normalizeHex(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s)
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toUpperCase()
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toUpperCase() : null
}

const rgbOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
const hexOf = (rgb: number[]) => `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`.toUpperCase()

/** `a` moved `t` (0 to 1) of the way to `b`. */
export function mix(a: string, b: string, t: number): string {
  const x = rgbOf(a), y = rgbOf(b)
  return hexOf(x.map((v, i) => v + (y[i] - v) * t))
}

export function luminance(hex: string): number {
  const [r, g, b] = rgbOf(hex).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrast(a: string, b: string): number {
  const x = luminance(a), y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

const isLight = (bg: string) => luminance(bg) > 0.4

/** `fg`, or the nearest colour toward white (dark ground) or black (light ground) that reads at `target`. */
function readable(fg: string, bg: string, target = 4.5): string {
  if (contrast(fg, bg) >= target) return fg
  const end = isLight(bg) ? '#000000' : '#FFFFFF'
  for (let t = 0.02; t <= 1.0001; t += 0.02) {
    const c = mix(fg, end, t)
    if (contrast(c, bg) >= target) return c
  }
  return end
}

// ── From nine colours to the whole palette ─────────────────────────────────

/**
 * The terminal palette for a base and its nine colours. Text and accents are
 * kept readable on the ground: AA for what you read, a little less for what
 * only marks (the faint text, the thread).
 */
export function paletteFrom(base: ThemeBase, c: ThemeColors): Palette {
  const bg = c.bg
  const light = isLight(bg)
  const textBright = mix(c.text, light ? '#000000' : '#FFFFFF', 0.5)
  const muted = readable(c.muted, bg)
  const extra = BASE_EXTRA[base]
  const code = readable(extra.code, bg)
  const rose = readable(extra.rose, bg)
  const blue = readable(c.blue, bg, 3)
  const green = readable(c.green, bg, 3)
  const red = readable(c.red, bg, 3)
  const brass = readable(c.brass, bg, 3)
  const border = mix(c.border, c.text, 0.1)
  const high = base === 'contrast'
  const p: Palette = {
    ground: bg,
    primary: blue,
    primaryBright: mix(blue, textBright, 0.4),
    primaryLight: mix(blue, textBright, 0.4),
    primaryPale: mix(blue, textBright, 0.75),
    primaryDeep: mix(blue, bg, 0.55),
    primaryDim: mix(blue, bg, 0.75),
    accent: code,
    textBright,
    text: readable(c.text, bg, 7),
    textMuted: muted,
    textDim: high ? muted : readable(mix(muted, bg, 0.3), bg),
    textFaint: readable(mix(muted, bg, high ? 0.2 : 0.45), bg, high ? 4.5 : 2.2),
    textGhost: readable(mix(muted, bg, high ? 0.4 : 0.62), bg, high ? 3 : 1.6),
    textShadow: readable(mix(muted, bg, high ? 0.2 : 0.45), bg, high ? 4.5 : 2.2),
    success: green,
    successBright: mix(green, textBright, 0.35),
    successDim: mix(green, bg, 0.4),
    successBorder: mix(green, bg, 0.7),
    successBadgeBg: mix(green, bg, 0.65),
    warn: brass,
    warnBadgeBg: mix(brass, bg, 0.7),
    warnBadgeFg: mix(brass, textBright, 0.6),
    error: red,
    errorBright: mix(red, textBright, 0.35),
    errorBadgeBg: mix(red, bg, 0.7),
    reasoning: readable(mix(muted, bg, 0.15), bg),
    reasoningBright: mix(muted, c.text, 0.4),
    reasoningDim: mix(muted, bg, 0.7),
    violet: rose,
    violetDeep: mix(rose, bg, 0.6),
    violetBorder: mix(rose, bg, 0.75),
    violetPale: mix(rose, textBright, 0.7),
    modePlan: readable(extra.sea, bg, 3),
    modeDebug: rose,
    panel: c.panel,
    sidebarTitle: textBright,
    border: high ? mix(muted, bg, 0.35) : border,
    borderSubtle: high ? mix(muted, bg, 0.2) : mix(c.border, c.text, 0.2),
    diffAddBg: mix(green, bg, 0.8),
    diffAddFg: mix(green, textBright, 0.45),
    diffDelBg: mix(red, bg, 0.8),
    diffDelFg: mix(red, textBright, 0.45),
    synKeyword: mix(blue, textBright, 0.15),
    synString: mix(green, textBright, 0.1),
    synNumber: brass,
    synType: readable(extra.sea, bg),
    synFunc: code,
    synComment: readable(mix(muted, bg, 0.35), bg, high ? 4.5 : 3),
    synPunct: readable(mix(muted, bg, 0.15), bg),
    synPlain: c.text,
    gutter: c.text,
    thread: high ? mix(muted, bg, 0.35) : border,
    logo: c.text,
  }
  return p
}

/** The built-in palettes: dark exactly as it always was, the others worked out from their colours. */
export function builtinPalette(name: (typeof BUILTIN_THEMES)[number]): Palette {
  return name === 'dark' ? { ...DARK_PALETTE } : paletteFrom(name, BASE_COLORS[name])
}

// ── Your theme files ───────────────────────────────────────────────────────

export interface ThemeFile {
  name: string
  base: ThemeBase
  colors: ThemeColors
  /** The file it came from (its name only). */
  file: string
}
export interface ThemeProblem { file: string; error: string }

export const themesDir = () => join(localcodeHome(), 'themes')

/** A name as it may be shown in a terminal: one line, no escape or control characters. */
export function cleanName(v: unknown): string {
  if (typeof v !== 'string') return ''
  return v
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX)
    .trim()
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const own = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k)

/** A theme from parsed JSON, or why it is not one. `fallbackName`: the file's name without .json. */
export function parseTheme(data: unknown, fallbackName: string): { ok: true; theme: Omit<ThemeFile, 'file'> } | { ok: false; error: string } {
  if (!isRecord(data)) return { ok: false, error: 'not a theme: it needs a name, a base and colors' }
  const base = own(data, 'base') ? data.base : 'dark'
  if (typeof base !== 'string' || !(THEME_BASES as string[]).includes(base)) return { ok: false, error: 'base must be dark, light, winter or contrast' }
  const colors: ThemeColors = { ...BASE_COLORS[base as ThemeBase] }
  if (own(data, 'colors')) {
    if (!isRecord(data.colors)) return { ok: false, error: 'colors must be a list of hex colours' }
    for (const key of COLOR_KEYS) {
      if (!own(data.colors, key)) continue
      const hex = normalizeHex(data.colors[key])
      if (!hex) return { ok: false, error: `colors.${key} is not a hex colour like #5FA8FF` }
      colors[key] = hex
    }
  }
  const name = cleanName(data.name) || cleanName(fallbackName)
  if (!name) return { ok: false, error: 'it has no name' }
  return { ok: true, theme: { name, base: base as ThemeBase, colors } }
}

/** The theme files in `dir`: the ones that check out, and what is wrong with the others. */
export function readThemeFiles(dir = themesDir()): { themes: ThemeFile[]; problems: ThemeProblem[] } {
  const themes: ThemeFile[] = []
  const problems: ThemeProblem[] = []
  let names: string[]
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.json$/i.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, FILES_MAX)
  } catch {
    return { themes, problems }
  }
  const taken = new Set<string>(BUILTIN_THEMES)
  for (const file of names) {
    const shown = cleanName(file)
    const path = join(dir, file)
    try {
      if (statSync(path).size > THEME_FILE_MAX) { problems.push({ file: shown, error: 'too big to be a theme' }); continue }
      let data: unknown
      try { data = JSON.parse(readFileSync(path, 'utf8')) } catch { problems.push({ file: shown, error: 'not valid JSON' }); continue }
      const parsed = parseTheme(data, file.replace(/\.json$/i, ''))
      if (!parsed.ok) { problems.push({ file: shown, error: parsed.error }); continue }
      const key = parsed.theme.name.toLowerCase()
      if (taken.has(key)) {
        problems.push({ file: shown, error: (BUILTIN_THEMES as readonly string[]).includes(key) ? `"${parsed.theme.name}" is a built-in theme` : `another file is already called "${parsed.theme.name}"` })
        continue
      }
      taken.add(key)
      themes.push({ ...parsed.theme, file: shown })
    } catch {
      problems.push({ file: shown, error: 'could not be read' })
    }
  }
  return { themes, problems }
}

let found: { themes: ThemeFile[]; problems: ThemeProblem[] } | null = null

/** Your theme files, read once; reloadThemes() looks again (/theme does). */
export function themeFiles() {
  found ??= readThemeFiles()
  return found
}
export function reloadThemes() {
  found = readThemeFiles()
  return found
}

/** Every theme by name: the built-in ones, then yours. */
export function themeNames(): string[] {
  return [...BUILTIN_THEMES, ...themeFiles().themes.map((t) => t.name)]
}

/** The theme a name stands for (any case), or null. */
export function findTheme(name: string): { name: string; palette: Palette } | null {
  const key = name.trim().toLowerCase()
  const builtin = BUILTIN_THEMES.find((b) => b === key)
  if (builtin) return { name: builtin, palette: builtinPalette(builtin) }
  const mine = themeFiles().themes.find((t) => t.name.toLowerCase() === key)
  return mine ? { name: mine.name, palette: paletteFrom(mine.base, mine.colors) } : null
}

/** The theme in use. */
let current = 'dark'
export const currentTheme = () => current

/**
 * Puts the theme of the setting `theme` in use. One that is not there (a
 * deleted or broken file) falls back to dark and says why.
 */
export function applyThemeSetting(name: string | undefined): { name: string; error?: string } {
  const wanted = (name ?? 'dark').trim() || 'dark'
  const t = findTheme(wanted)
  if (!t) {
    applyPalette(builtinPalette('dark'))
    current = 'dark'
    const problem = themeFiles().problems.find((p) => p.file.replace(/\.json$/i, '').toLowerCase() === wanted.toLowerCase())
    return { name: 'dark', error: `Theme "${cleanName(wanted)}" ${problem ? `could not be used: ${problem.file} is ${problem.error}` : 'was not found'}, so dark is in use.` }
  }
  applyPalette(t.palette)
  current = t.name
  return { name: t.name }
}

export type ThemeReply = { kind: 'info'; title: string; lines: string[] } | { kind: 'done' | 'error'; text: string }

/**
 * /theme: the list (with what is wrong with any file), or `/theme <name>` to
 * use one. `save` keeps the choice in the config.
 */
export function themeCommand(args: string, save: (name: string) => void): ThemeReply {
  const { themes, problems } = reloadThemes()
  const wanted = args.trim()
  if (!wanted) {
    const mark = (n: string) => (n.toLowerCase() === current.toLowerCase() ? '● ' : '  ')
    const lines = [
      ...BUILTIN_THEMES.map((b) => `${mark(b)}${b.padEnd(14)} ${BUILTIN_HINT[b]}`),
      ...themes.map((t) => `${mark(t.name)}${t.name.padEnd(14)} yours, from ${t.base} (${t.file})`),
      '',
      themes.length ? 'Your themes are read from ~/.localcode/themes.' : 'Your own: a JSON file in ~/.localcode/themes, or one exported from the desktop app.',
      ...problems.map((p) => `Skipped ${p.file}: ${p.error}.`),
      '',
      '/theme <name> uses one.',
    ]
    return { kind: 'info', title: 'themes', lines }
  }
  const t = findTheme(wanted)
  if (!t) return { kind: 'error', text: `No theme called "${cleanName(wanted)}". /theme lists them.` }
  applyPalette(t.palette)
  current = t.name
  save(t.name)
  return { kind: 'done', text: `Theme: ${t.name}.` }
}
