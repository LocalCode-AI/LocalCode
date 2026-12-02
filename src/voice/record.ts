// Recording for /voice in the terminal: a recording program the user has (SoX, or ffmpeg on macOS
// and Linux) writes raw 16 kHz mono samples to its stdout, and they become a WAV in memory. Raw
// samples, not a file: stopping the program (which on Windows can only be killed) never leaves a
// broken file, and nothing is written to disk. Nothing is installed; without a program /voice says
// what it needs.

import { spawn, type ChildProcess } from 'child_process'
import { existsSync, statSync } from 'fs'
import { delimiter, join } from 'path'
import { WHISPER_RATE, wavFromPcm16 } from './transcribe'

export interface Recorder {
  /** What the user installed: sox or ffmpeg. */
  name: string
  program: string
  args: string[]
}

/** The program on PATH, or null; no shell is asked. */
export function onPath(name: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter((e) => e.toLowerCase() === '.exe') : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = join(dir, name + ext.toLowerCase())
      try { if (existsSync(file) && statSync(file).isFile()) return file } catch { /* not readable */ }
    }
  }
  return null
}

/** Raw signed 16-bit little-endian mono at 16 kHz on stdout: what both programs are asked for. */
const SOX_OUT = ['-r', String(WHISPER_RATE), '-c', '1', '-b', '16', '-e', 'signed-integer', '-L', '-t', 'raw', '-']

/**
 * The recorder to use: SoX first (it knows each system's default microphone), then ffmpeg on
 * macOS and Linux. ffmpeg on Windows needs a device name, so there it is SoX only.
 */
export function findRecorder(platform = process.platform, find: (name: string) => string | null = (n) => onPath(n, process.env, platform)): Recorder | null {
  const sox = find('sox')
  if (sox) {
    const input = platform === 'win32' ? ['-t', 'waveaudio', 'default'] : ['-d']
    return { name: 'sox', program: sox, args: ['-q', ...input, ...SOX_OUT] }
  }
  const ffmpeg = platform === 'win32' ? null : find('ffmpeg')
  if (ffmpeg) {
    const input = platform === 'darwin' ? ['-f', 'avfoundation', '-i', ':0'] : ['-f', 'pulse', '-i', 'default']
    return { name: 'ffmpeg', program: ffmpeg, args: ['-hide_banner', '-loglevel', 'error', '-nostdin', ...input, '-ac', '1', '-ar', String(WHISPER_RATE), '-f', 's16le', '-'] }
  }
  return null
}

/** What /voice says when no recorder is there. */
export function recorderHint(platform = process.platform): string {
  if (platform === 'win32') return '/voice records with SoX, which is not installed. Install it (for example: winget install ChrisBagwell.SoX) and make sure sox is on PATH.'
  if (platform === 'darwin') return '/voice records with SoX or ffmpeg, and neither is installed. Install one (for example: brew install sox).'
  return '/voice records with SoX or ffmpeg, and neither is installed. Install one (for example: sudo apt install sox).'
}

/** The longest recording; it ends on its own then. */
export const MAX_RECORDING_MS = 5 * 60_000
/** The most samples kept: the longest recording, with room. */
const MAX_PCM = (MAX_RECORDING_MS / 1000 + 5) * WHISPER_RATE * 2

export interface Recording {
  /** When it began. */
  startedAt: number
  /** Bytes of audio so far. */
  bytes(): number
  /** Ends it; resolves with the WAV (empty when nothing came). */
  stop(): Promise<Uint8Array>
  /** Ends it and drops what was recorded. */
  cancel(): void
  /** The program ended by itself (it failed, or the time ran out): the reason, or null once stopped by us. */
  ended: Promise<string | null>
}

const live = new Set<ChildProcess>()
let exitHook = false

/** Starts `rec`; it records until stopped or cancelled (the caller keeps to MAX_RECORDING_MS). */
export function startRecording(rec: Recorder): Recording {
  if (!exitHook) {
    exitHook = true
    // LocalCode going: no recorder stays behind holding the microphone.
    process.once('exit', () => { for (const c of live) { try { c.kill() } catch { /* gone */ } } })
  }
  const child = spawn(rec.program, rec.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  live.add(child)
  const chunks: Buffer[] = []
  let size = 0
  let err = ''
  let stopping = false
  child.stdout!.on('data', (c: Buffer) => {
    if (size >= MAX_PCM) return
    chunks.push(c)
    size += c.length
  })
  child.stderr!.on('data', (c: Buffer) => { if (err.length < 2000) err += c.toString() })
  const ended = new Promise<string | null>((resolve) => {
    const done = (why: string | null) => { live.delete(child); resolve(stopping ? null : why) }
    child.once('error', (e) => done(`Could not start ${rec.name}: ${e.message}`))
    child.once('close', (code) => done(code === 0 ? null : `${rec.name} stopped${err.trim() ? `: ${err.trim().split('\n').pop()!.slice(0, 200)}` : ` (exit ${code})`}`))
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()).once('error', () => resolve()))
  const kill = () => { stopping = true; try { child.kill() } catch { /* gone */ } }
  return {
    startedAt: Date.now(),
    bytes: () => size,
    ended,
    async stop() {
      kill()
      await closed
      const pcm = Buffer.concat(chunks)
      return pcm.length >= 2 ? wavFromPcm16(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length), WHISPER_RATE) : new Uint8Array(0)
    },
    cancel() {
      kill()
      chunks.length = 0
    },
  }
}
