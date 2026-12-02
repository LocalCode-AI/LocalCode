// Themes in the terminal, end to end: /theme lists the built-in ones and your
// files (and skips broken ones), /theme <name> recolours the screen at once and
// keeps the choice, and a start with a theme that is gone falls back to dark.
// Runs the built app (`npm run build` first) in a home of its own.

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { Session, KEY, ROOT, makeHome } from './harness'

const sessions: Session[] = []
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.quit()))
})

function homeWith(theme?: string): string {
  const home = makeHome()
  const file = join(home, '.localcode', 'config.json')
  if (theme) writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), theme }))
  const dir = join(home, '.localcode', 'themes')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'harbor.json'), JSON.stringify({
    name: 'Harbor', base: 'dark', snow: true,
    colors: { bg: '#0F141A', panel: '#1B232C', text: '#D5DCE3', muted: '#9EAAB6', border: '#27313B', blue: '#FF00AA', green: '#7FD3A6', red: '#F07F86', brass: '#E6BE6A' },
  }))
  writeFileSync(join(dir, 'broken.json'), '{ not json')
  return home
}

const start = async (home: string) => {
  const s = new Session({ home, cols: 110, rows: 30 })
  sessions.push(s)
  await s.until((t) => /Ask anything/.test(t))
  await s.wait(300)
  return s
}

/** The foreground colour of the first cell of `text` on screen ("sk anything": the A is under the cursor), as #RRGGBB (null: the terminal's default). */
async function colorOf(s: Session, text: string): Promise<string | null> {
  const at = await s.find(text)
  if (!at) throw new Error(`${text} is not on screen`)
  const buf = s.term.buffer.active
  const cell = buf.getLine(buf.baseY + at.y)!.getCell(at.x)!
  if (!cell.isFgRGB()) return null
  return `#${cell.getFgColor().toString(16).padStart(6, '0').toUpperCase()}`
}

const run = async (s: Session, command: string) => {
  await s.type(command)
  s.key(KEY.enter)
}

describe.skipIf(!existsSync(join(ROOT, 'dist', 'localcode.js')))('themes', () => {
  it('/theme lists them, switches at once and keeps the choice', async () => {
    const home = homeWith()
    const s = await start(home)
    const dark = await colorOf(s, 'sk anything')

    await run(s, '/theme')
    const list = await s.until((t) => /Harbor/.test(t) && /Skipped broken\.json/.test(t))
    expect(list).toMatch(/● dark/)
    expect(list).toMatch(/light\s+dark ink for a light terminal/)
    expect(list).toMatch(/contrast\s+brighter text/)
    expect(list).toMatch(/Harbor\s+yours, from dark \(harbor\.json\)/)
    expect(list).toMatch(/Skipped broken\.json: not valid JSON\./)
    s.key(KEY.esc)
    await s.until((t) => !/Skipped broken/.test(t))

    await run(s, '/theme light')
    await s.until((t) => /Theme: light\./.test(t))
    await s.wait(400)
    const light = await colorOf(s, 'sk anything')
    expect(light).not.toBe(dark)
    const saved = JSON.parse(readFileSync(join(home, '.localcode', 'config.json'), 'utf8'))
    expect(saved.theme).toBe('light')

    // Your own theme: its blue marks the mode (build) on the prompt's frame.
    await run(s, '/theme harbor')
    await s.until((t) => /Theme: Harbor\./.test(t))
    await s.wait(600)
    expect(await colorOf(s, 'build')).toBe('#FF00AA')

    await run(s, '/theme neon')
    await s.until((t) => /No theme called "neon"\. \/theme lists them\./.test(t))
  }, 60000)

  it('starts in the saved theme, and in dark when that theme is gone', async () => {
    const plain = await start(homeWith())
    const dark = await colorOf(plain, 'sk anything')
    await plain.quit()

    const light = await start(homeWith('light'))
    const lightColor = await colorOf(light, 'sk anything')
    expect(lightColor).not.toBe(dark)
    await light.quit()

    const gone = await start(homeWith('deleted-theme'))
    expect(await colorOf(gone, 'sk anything')).toBe(dark)
    await gone.type('/theme')
    gone.key(KEY.enter)
    await gone.until((t) => /● dark/.test(t))
  }, 60000)
})
