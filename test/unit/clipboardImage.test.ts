import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readClipboardImage, clipboardAttachment, Runner, MAX_IMAGE_BYTES } from '../../src/shared/clipboardImage'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const env = {} as NodeJS.ProcessEnv

/** A fake system: answers by program name, records what was run. */
function fake(answers: Record<string, (args: string[]) => { code: number; stdout: Buffer | string } | 'missing'>) {
  const calls: Array<[string, string[]]> = []
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, args])
    const a = answers[cmd]?.(args) ?? 'missing'
    if (a === 'missing') return { code: 1, stdout: '', missing: true }
    return a
  }
  return { run, calls }
}

describe('readClipboardImage', () => {
  it('Windows: PowerShell prints the image as base64, the script goes encoded', async () => {
    const f = fake({ 'powershell.exe': () => ({ code: 0, stdout: PNG.toString('base64') + '\r\n' }) })
    const r = await readClipboardImage('win32', f.run, env)
    expect(r).toEqual({ ok: true, data: PNG, mimeType: 'image/png' })
    expect(f.calls[0][1]).toContain('-EncodedCommand')
    expect(f.calls[0][1]).toContain('-NoProfile')
  })

  it('Windows: no image on the clipboard', async () => {
    const f = fake({ 'powershell.exe': () => ({ code: 2, stdout: '' }) })
    expect(await readClipboardImage('win32', f.run, env)).toEqual({ ok: false, reason: 'There is no image on the clipboard.' })
  })

  it('macOS: osascript hands back the PNG as hex', async () => {
    const f = fake({ osascript: () => ({ code: 0, stdout: `«data PNGf${PNG.toString('hex').toUpperCase()}»\n` }) })
    expect(await readClipboardImage('darwin', f.run, env)).toEqual({ ok: true, data: PNG, mimeType: 'image/png' })
    const none = fake({ osascript: () => ({ code: 1, stdout: '' }) })
    expect((await readClipboardImage('darwin', none.run, env)).ok).toBe(false)
  })

  it('Linux: wl-paste on Wayland, with the image type it offers', async () => {
    const f = fake({
      'wl-paste': (args) => (args[0] === '--list-types' ? { code: 0, stdout: 'text/plain\nimage/png\n' } : { code: 0, stdout: PNG }),
    })
    expect(await readClipboardImage('linux', f.run, { WAYLAND_DISPLAY: 'wayland-0' })).toEqual({ ok: true, data: PNG, mimeType: 'image/png' })
    expect(f.calls[1]).toEqual(['wl-paste', ['--no-newline', '--type', 'image/png']])
  })

  it('Linux: xclip on X11', async () => {
    const f = fake({
      xclip: (args) => (args.includes('TARGETS') ? { code: 0, stdout: 'TARGETS\nimage/png\n' } : { code: 0, stdout: PNG }),
    })
    expect((await readClipboardImage('linux', f.run, env)).ok).toBe(true)
  })

  it('Linux: says what to install when neither tool is there', async () => {
    const f = fake({})
    const r = await readClipboardImage('linux', f.run, { WAYLAND_DISPLAY: 'w' })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/wl-clipboard.*xclip/)
  })

  it('Linux: text only on the clipboard is no image', async () => {
    const f = fake({ xclip: () => ({ code: 0, stdout: 'TARGETS\nUTF8_STRING\n' }) })
    expect(await readClipboardImage('linux', f.run, env)).toEqual({ ok: false, reason: 'There is no image on the clipboard.' })
  })

  it('refuses what is not a PNG and what is too large', async () => {
    const text = fake({ 'powershell.exe': () => ({ code: 0, stdout: Buffer.from('hello').toString('base64') }) })
    expect((await readClipboardImage('win32', text.run, env)).ok).toBe(false)
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)])
    const huge = fake({ 'powershell.exe': () => ({ code: 0, stdout: big.toString('base64') }) })
    const r = await readClipboardImage('win32', huge.run, env)
    expect(!r.ok && r.reason).toMatch(/larger than 20 MB/)
  })

  it('never runs anything when native clipboard access is off (tests)', async () => {
    const f = fake({})
    expect((await readClipboardImage('win32', f.run, { LOCALCODE_NO_NATIVE_CLIPBOARD: '1' })).ok).toBe(false)
    expect(f.calls).toHaveLength(0)
  })

  it('the test clipboard reads an image file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'localcode-clip-'))
    writeFileSync(join(dir, 'a.png'), PNG)
    const f = fake({})
    expect(await readClipboardImage('win32', f.run, { LOCALCODE_TEST_CLIPBOARD_IMAGE: join(dir, 'a.png') })).toEqual({ ok: true, data: PNG, mimeType: 'image/png' })
    expect((await readClipboardImage('win32', f.run, { LOCALCODE_TEST_CLIPBOARD_IMAGE: join(dir, 'none.png') })).ok).toBe(false)
    expect(f.calls).toHaveLength(0)
  })
})

describe('clipboardAttachment', () => {
  it('is an image attachment like /attach makes', () => {
    const a = clipboardAttachment({ data: PNG, mimeType: 'image/png' }, 2)
    expect(a).toEqual({ path: 'clipboard-2.png', name: 'clipboard-2.png', type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' })
    expect(clipboardAttachment({ data: PNG, mimeType: 'image/jpeg' }, 1).name).toBe('clipboard-1.jpg')
  })
})
