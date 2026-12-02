// ctrl+v / alt+v: an image on the clipboard becomes an attachment, as with
// /attach. Each system has its own way to read it; when the tool is missing
// the caller gets a reason to show instead of an error.
//
//   Windows  powershell (System.Windows.Forms), no file written
//   macOS    osascript (the clipboard as PNG)
//   Linux    wl-paste (Wayland) or xclip (X11)

import { execFile } from 'child_process'
import { readFile } from 'fs/promises'
import { extname } from 'path'
import type { Attachment } from './types'

/** Larger images are refused: a model gets them base64 in every request. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

export type ClipboardImage =
  | { ok: true; data: Buffer; mimeType: string }
  | { ok: false; reason: string }

/** Runs a program with arguments (never a shell); resolves with its stdout, or an error code. */
export type Runner = (
  cmd: string,
  args: string[],
  opts: { encoding: 'buffer' | 'utf8'; env?: NodeJS.ProcessEnv },
) => Promise<{ code: number; stdout: Buffer | string; missing?: boolean }>

const TIMEOUT_MS = 8000

const defaultRunner: Runner = (cmd, args, opts) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        encoding: opts.encoding === 'buffer' ? 'buffer' : 'utf8',
        windowsHide: true,
        timeout: TIMEOUT_MS,
        maxBuffer: MAX_IMAGE_BYTES * 3,
        env: opts.env ?? process.env,
      } as Parameters<typeof execFile>[2],
      (err: (Error & { code?: unknown }) | null, stdout: unknown) => {
        const missing = err?.code === 'ENOENT'
        const code = !err ? 0 : typeof err.code === 'number' ? err.code : 1
        resolve({ code, stdout: (stdout as Buffer | string) ?? '', missing })
      },
    )
  })

// The image as base64 PNG on stdout; exit 2 when the clipboard holds no image.
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$img = [System.Windows.Forms.Clipboard]::GetImage()',
  'if ($img -eq $null) { exit 2 }',
  '$ms = New-Object System.IO.MemoryStream',
  '$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
  '[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))',
].join('; ')

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])
const NO_IMAGE = 'There is no image on the clipboard.'

/** Read an image from the clipboard. `platform` and `run` are for tests. */
export async function readClipboardImage(
  platform: NodeJS.Platform = process.platform,
  run: Runner = defaultRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClipboardImage> {
  // Tests point this at an image file instead of the real clipboard.
  const fake = env.LOCALCODE_TEST_CLIPBOARD_IMAGE
  if (fake !== undefined) return fakeClipboard(fake)
  if (env.LOCALCODE_NO_NATIVE_CLIPBOARD) return { ok: false, reason: NO_IMAGE }

  if (platform === 'win32') {
    const encoded = Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded], { encoding: 'utf8' })
    if (r.missing) return { ok: false, reason: 'Reading images from the clipboard needs PowerShell.' }
    if (r.code !== 0) return { ok: false, reason: NO_IMAGE }
    return checked(Buffer.from(String(r.stdout).trim(), 'base64'))
  }

  if (platform === 'darwin') {
    // «data PNGf89504E47…»: the image as hex.
    const r = await run('osascript', ['-e', 'the clipboard as «class PNGf»'], { encoding: 'utf8' })
    if (r.missing) return { ok: false, reason: 'Reading images from the clipboard needs osascript.' }
    const hex = /«data PNGf([0-9A-Fa-f]+)»/.exec(String(r.stdout))?.[1]
    if (r.code !== 0 || !hex) return { ok: false, reason: NO_IMAGE }
    return checked(Buffer.from(hex, 'hex'))
  }

  // Linux and the BSDs: Wayland first, then X11.
  const tries: Array<{ list: [string, string[]]; read: (type: string) => [string, string[]] }> = []
  if (env.WAYLAND_DISPLAY) tries.push({ list: ['wl-paste', ['--list-types']], read: (t) => ['wl-paste', ['--no-newline', '--type', t]] })
  tries.push({
    list: ['xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o']],
    read: (t) => ['xclip', ['-selection', 'clipboard', '-t', t, '-o']],
  })
  let found = false
  for (const t of tries) {
    const types = await run(t.list[0], t.list[1], { encoding: 'utf8' })
    if (types.missing) continue
    found = true
    const list = String(types.stdout).split(/\s+/)
    const type = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].find((m) => list.includes(m))
    if (types.code !== 0 || !type) continue
    const [cmd, args] = t.read(type)
    const img = await run(cmd, args, { encoding: 'buffer' })
    if (img.code !== 0) continue
    const data = Buffer.isBuffer(img.stdout) ? img.stdout : Buffer.from(img.stdout)
    return checked(data, type)
  }
  if (!found) return { ok: false, reason: 'Reading images from the clipboard needs wl-clipboard (Wayland) or xclip (X11).' }
  return { ok: false, reason: NO_IMAGE }
}

async function fakeClipboard(path: string): Promise<ClipboardImage> {
  if (!path) return { ok: false, reason: NO_IMAGE }
  const data = await readFile(path).catch(() => null)
  if (!data) return { ok: false, reason: NO_IMAGE }
  const ext = extname(path).toLowerCase()
  return checked(data, ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png')
}

function checked(data: Buffer, mimeType = 'image/png'): ClipboardImage {
  if (data.length === 0) return { ok: false, reason: NO_IMAGE }
  if (data.length > MAX_IMAGE_BYTES) return { ok: false, reason: `The image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.` }
  // What came back must be an image, not text a tool printed instead.
  if (mimeType === 'image/png' && !data.subarray(0, 4).equals(PNG)) return { ok: false, reason: NO_IMAGE }
  return { ok: true, data, mimeType }
}

/** The clipboard image as an attachment named "clipboard-<n>.png". */
export function clipboardAttachment(img: { data: Buffer; mimeType: string }, n: number): Attachment {
  const ext = img.mimeType === 'image/jpeg' ? 'jpg' : img.mimeType.split('/')[1] || 'png'
  const name = `clipboard-${n}.${ext}`
  return { path: name, name, type: 'image', data: img.data.toString('base64'), mimeType: img.mimeType }
}
