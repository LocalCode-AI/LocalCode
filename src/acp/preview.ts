// Project files in the desktop app's preview: an HTML page, an SVG or an
// image a chat's step wrote opens beside the chat, with its relative links
// (styles, scripts, pictures) working as they would on a web server.
//
//   _localcode/preview/serve { sessionId, path }
//     -> { kind: 'page', url, name }        an address on this computer to show
//     -> { kind: 'markdown', text, name }   Markdown, which the app draws itself
//
// The files come from a small web server of the agent's own, started on
// first use: 127.0.0.1 only, on a free port, each chat folder under a random
// secret in the path. It answers GET and HEAD for files inside that folder and
// nothing else: no folder listings, no dot files or dot folders (.env, .git),
// no way out of the folder (.., links that point outside), only file types a
// page is made of. Every answer carries a content policy that lets a page load
// only from that same folder, so a page cannot send what it reads anywhere.
// The server ends with the agent.

import { randomBytes } from 'crypto'
import { createReadStream, promises as fsp } from 'fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'path'
import { RPC, type RpcPeer } from './rpc'

/** Largest file the server hands out. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024
/** Largest Markdown file the app is given to draw. */
export const MAX_MARKDOWN_BYTES = 1024 * 1024

/** What the server answers with, by file extension; anything else is not served. */
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.wasm': 'application/wasm',
}

/** The files "Open in preview" offers: what a person looks at, not what a page is built from. */
export const PREVIEW_PAGES = new Set(['.html', '.htm', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico'])
export const PREVIEW_MARKDOWN = new Set(['.md', '.markdown'])

/**
 * The page may load from its own folder (and data: and blob: addresses) and from nowhere else:
 * no requests, pictures, fonts or forms to other places. Scripts run, as they do in the project.
 */
export const PAGE_POLICY = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "connect-src 'self'",
  "form-action 'none'",
  "base-uri 'self'",
].join('; ')

const HEADERS = {
  'Content-Security-Policy': PAGE_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
}

/**
 * The path below a folder's secret as a list of names, or null when it may not be served: an
 * empty, `.` or `..` part, a name that starts with a dot, a backslash, a colon (a Windows drive or
 * stream) or a control character, anywhere in it.
 */
export function safeParts(path: string): string[] | null {
  const raw = path.split('/')
  const parts: string[] = []
  for (const r of raw) {
    let p: string
    try { p = decodeURIComponent(r) } catch { return null }
    // eslint-disable-next-line no-control-regex
    if (!p || p.startsWith('.') || /[\\:\u0000-\u001f\u007f]/.test(p) || p.includes('/')) return null
    parts.push(p)
  }
  return parts.length ? parts : null
}

/** Whether `child` is `root` or lies inside it (both already resolved). */
export function inside(root: string, child: string): boolean {
  const rel = relative(root, child)
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel))
}

/** The real path of `path` when it is a file inside the real folder `root`; null otherwise. */
async function realFileIn(root: string, path: string): Promise<{ path: string; size: number } | null> {
  let real: string
  try { real = await fsp.realpath(path) } catch { return null }
  // A link inside the folder that points out of it is outside.
  if (!inside(root, real) || real === root) return null
  // Through a dot folder by way of a link (docs -> .git) counts as a dot folder.
  if (relative(root, real).split(sep).some((p) => p.startsWith('.'))) return null
  try {
    const st = await fsp.stat(real)
    return st.isFile() ? { path: real, size: st.size } : null
  } catch { return null }
}

/** The agent's file server for previews. Starts on first use and keeps the same secret per folder. */
export class PreviewFiles {
  private server: Server | null = null
  private starting: Promise<number> | null = null
  private port = 0
  /** Secret -> real folder, and back. */
  private roots = new Map<string, string>()
  private secrets = new Map<string, string>()

  /** The address that shows `file` (inside `root`), starting the server if it does not run yet. */
  async urlFor(root: string, file: string): Promise<string> {
    const port = await this.start()
    let secret = this.secrets.get(root)
    if (!secret) {
      secret = randomBytes(16).toString('hex')
      this.secrets.set(root, secret)
      this.roots.set(secret, root)
    }
    const path = relative(root, file).split(sep).map(encodeURIComponent).join('/')
    return `http://127.0.0.1:${port}/${secret}/${path}`
  }

  /** Whether the server runs (for tests). */
  get running(): boolean { return this.server !== null && this.port > 0 }

  private start(): Promise<number> {
    if (this.port) return Promise.resolve(this.port)
    if (this.starting) return this.starting
    this.starting = new Promise<number>((done, fail) => {
      const server = createServer((req, res) => { void this.answer(req, res) })
      server.once('error', (e) => { this.starting = null; fail(e) })
      // Only this computer, on a port the system picks.
      server.listen(0, '127.0.0.1', () => {
        this.server = server
        this.port = (server.address() as AddressInfo).port
        this.starting = null
        done(this.port)
      })
      // It never keeps the agent alive on its own.
      server.unref()
    })
    return this.starting
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const no = (code: number, text: string) => {
      res.writeHead(code, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(req.method === 'HEAD' ? undefined : text)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return no(405, 'Only GET and HEAD.')
    // A page elsewhere that points its own name at this computer (DNS rebinding) is not let in.
    const host = String(req.headers.host ?? '')
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return no(403, 'Not this host.')
    const url = String(req.url ?? '/').split(/[?#]/)[0]
    const slash = url.indexOf('/', 1)
    const secret = slash > 0 ? url.slice(1, slash) : url.slice(1)
    const root = this.roots.get(secret)
    if (!root) return no(404, 'Not found.')
    const parts = safeParts(url.slice(slash + 1))
    if (!parts) return no(404, 'Not found.')
    const type = TYPES[extname(parts[parts.length - 1]).toLowerCase()]
    if (!type) return no(404, 'Not served.')
    const file = await realFileIn(root, resolve(root, ...parts))
    if (!file) return no(404, 'Not found.')
    if (file.size > MAX_FILE_BYTES) return no(413, 'Too large to show.')
    res.writeHead(200, { ...HEADERS, 'Content-Type': type, 'Content-Length': String(file.size) })
    if (req.method === 'HEAD') { res.end(); return }
    const stream = createReadStream(file.path)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  }

  /** Stops the server; the next preview starts a new one, with new secrets. */
  stop(): void {
    this.server?.close()
    this.server?.closeAllConnections?.()
    this.server = null
    this.starting = null
    this.port = 0
    this.roots.clear()
    this.secrets.clear()
  }
}

export interface PreviewHost {
  /** The folder of chat `sessionId` (its branch's folder when it has one); null for none or a chat without a folder. */
  root(sessionId: string): string | null
}

const NOT_FOUND = -32002
const badParams = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

/** Registers the method; returns what stops the server (at shutdown). */
export function registerPreview(peer: RpcPeer, host: PreviewHost, files = new PreviewFiles()): { stop(): void; files: PreviewFiles } {
  peer.onRequest('_localcode/preview/serve', async (p: any) => {
    if (typeof p?.sessionId !== 'string' || !p.sessionId) throw badParams('sessionId is required')
    if (typeof p?.path !== 'string' || !p.path.trim()) throw badParams('path is required')
    const folder = host.root(p.sessionId)
    if (!folder) throw { code: NOT_FOUND, message: 'This chat has no folder to show files from.' }
    let root: string
    try { root = await fsp.realpath(folder) } catch { throw { code: NOT_FOUND, message: 'The chat\'s folder is gone.' } }
    const wanted = resolve(root, p.path.trim())
    const ext = extname(wanted).toLowerCase()
    if (!PREVIEW_PAGES.has(ext) && !PREVIEW_MARKDOWN.has(ext)) throw badParams('Only HTML, Markdown, SVG and pictures open in the preview.')
    const file = await realFileIn(root, wanted)
    if (!file) throw { code: NOT_FOUND, message: `${basename(wanted)} is not a file in this chat's folder.` }
    const name = basename(file.path)
    if (PREVIEW_MARKDOWN.has(ext)) {
      if (file.size > MAX_MARKDOWN_BYTES) throw badParams(`${name} is over 1 MB, too long to show.`)
      return { kind: 'markdown', name, text: await fsp.readFile(file.path, 'utf8') }
    }
    if (file.size > MAX_FILE_BYTES) throw badParams(`${name} is over 50 MB, too large to show.`)
    return { kind: 'page', name, url: await files.urlFor(root, file.path) }
  })
  return { stop: () => files.stop(), files }
}
