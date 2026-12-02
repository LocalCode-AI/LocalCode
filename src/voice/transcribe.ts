// Dictation: speech to text through the user's own Whisper server. Any server with the OpenAI
// endpoint `/v1/audio/transcriptions` works (whisper.cpp server, LocalAI, faster-whisper-server,
// speaches). Audio goes to that one address and nowhere else (no redirects are followed), and it is
// never written to disk here. Nothing is downloaded; without an address dictation is off.

import type { AppConfig } from '../shared/types'

/** The languages a transcription can be pinned to; auto lets the server tell. */
export const VOICE_LANGUAGES = ['auto', 'de', 'en'] as const
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number]

/** The sample rate Whisper works in; recordings are made or brought down to it. */
export const WHISPER_RATE = 16_000
/** The model a server gets when none is set: the OpenAI name, which most servers map to theirs. */
export const DEFAULT_VOICE_MODEL = 'whisper-1'
/** Audio taken at most: about ten minutes of 16 kHz mono WAV, and it fits one ACP line as base64. */
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024
/** A transcription that takes longer than this is given up. */
export const TRANSCRIBE_TIMEOUT_MS = 120_000
/** The longest text taken from a server. */
const MAX_TEXT = 100_000
/** What a server's error body may add to the message. */
const MAX_ERROR_DETAIL = 200

export type VoiceErrorCode = 'not_configured' | 'bad_audio' | 'unreachable' | 'server' | 'timeout' | 'cancelled' | 'bad_answer'

export class VoiceError extends Error {
  constructor(readonly code: VoiceErrorCode, message: string) {
    super(message)
    this.name = 'VoiceError'
  }
}

export interface VoiceSettings {
  /** The server's address as set; null when dictation is off. */
  address: string | null
  model: string
  language: VoiceLanguage
}

/** Dictation as configured; a missing or empty part takes its default. */
export function voiceOf(cfg: Pick<AppConfig, 'voice'>): VoiceSettings {
  const v = cfg.voice ?? {}
  const address = typeof v.url === 'string' && v.url.trim() ? v.url.trim() : null
  const model = typeof v.model === 'string' && v.model.trim() ? v.model.trim() : DEFAULT_VOICE_MODEL
  const language = VOICE_LANGUAGES.includes(v.language as VoiceLanguage) ? (v.language as VoiceLanguage) : 'auto'
  return { address, model, language }
}

/**
 * The endpoint for an address as the user writes it: a bare server (`http://127.0.0.1:8080`) gets
 * `/v1/audio/transcriptions`, one ending in `/v1` gets `/audio/transcriptions`, and a full path
 * (`.../audio/transcriptions`, or whisper.cpp's own `/inference`) stays as it is. Null for anything
 * that is not a plain http or https address (no credentials in it, no query).
 */
export function transcriptionUrl(address: string): URL | null {
  let url: URL
  try { url = new URL(address.trim()) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password || url.search || url.hash) return null
  const path = url.pathname.replace(/\/+$/, '')
  if (/\/audio\/transcriptions$/.test(path) || /\/inference$/.test(path)) url.pathname = path
  else if (/\/v1$/.test(path)) url.pathname = `${path}/audio/transcriptions`
  else url.pathname = `${path}/v1/audio/transcriptions`
  return url
}

/** Why an address is refused, in the words the settings show; null when it is fine (or empty). */
export function voiceAddressProblem(address: string): string | null {
  if (!address.trim()) return null
  return transcriptionUrl(address) ? null : 'Use an http:// or https:// address, like http://127.0.0.1:8080'
}

/** Text as it goes into the prompt: no control characters (keeps line breaks and tabs), trimmed, capped. */
export function cleanTranscript(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, MAX_TEXT)
}

export interface TranscribeRequest {
  address: string
  model?: string
  language?: VoiceLanguage
  audio: Uint8Array
  /** audio/wav unless said otherwise. */
  mime?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** Tests pass their own. */
  fetch?: typeof fetch
}

const FILE_NAMES: Record<string, string> = { 'audio/wav': 'speech.wav', 'audio/webm': 'speech.webm', 'audio/ogg': 'speech.ogg' }

/** Sends the audio to the server and returns what it heard. Throws VoiceError. */
export async function transcribe(req: TranscribeRequest): Promise<string> {
  const url = transcriptionUrl(req.address)
  if (!url) throw new VoiceError('not_configured', 'The transcription server address is not an http:// or https:// address.')
  if (!req.audio.byteLength) throw new VoiceError('bad_audio', 'Nothing was recorded.')
  if (req.audio.byteLength > MAX_AUDIO_BYTES) throw new VoiceError('bad_audio', 'The recording is too long to transcribe.')
  const mime = req.mime ?? 'audio/wav'
  const form = new FormData()
  form.append('file', new Blob([req.audio as Uint8Array<ArrayBuffer>], { type: mime }), FILE_NAMES[mime] ?? 'speech.wav')
  form.append('model', req.model?.trim() || DEFAULT_VOICE_MODEL)
  form.append('response_format', 'json')
  if (req.language && req.language !== 'auto') form.append('language', req.language)

  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; ctl.abort() }, req.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS)
  const stop = () => ctl.abort()
  if (req.signal?.aborted) ctl.abort()
  req.signal?.addEventListener('abort', stop, { once: true })
  const why = (e: unknown): VoiceError => {
    if (e instanceof VoiceError) return e
    if (req.signal?.aborted) return new VoiceError('cancelled', 'Stopped.')
    if (timedOut) return new VoiceError('timeout', `The transcription server at ${url.host} did not answer in time.`)
    return new VoiceError('unreachable', `Could not reach the transcription server at ${url.host}. Is it running?`)
  }
  try {
    // Audio goes to this address only: a redirect elsewhere is an error, not followed.
    const res = await (req.fetch ?? fetch)(url, { method: 'POST', body: form, redirect: 'error', signal: ctl.signal })
    const body = await readCapped(res)
    if (!res.ok) {
      const detail = errorDetail(body)
      throw new VoiceError('server', `The transcription server answered ${res.status}${detail ? `: ${detail}` : ''}`)
    }
    return cleanTranscript(textOf(body, res.headers.get('content-type') ?? ''))
  } catch (e) {
    throw why(e)
  } finally {
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', stop)
  }
}

/** The body as text, cut at a size no transcript reaches. */
async function readCapped(res: Response): Promise<string> {
  const text = await res.text()
  return text.length > MAX_TEXT * 4 ? text.slice(0, MAX_TEXT * 4) : text
}

/** The text of an answer: OpenAI's `{ "text": ... }`, or plain text from a server asked for json that sent text. */
function textOf(body: string, type: string): string {
  const trimmed = body.trim()
  if (/json/i.test(type) || trimmed.startsWith('{')) {
    let parsed: unknown
    try { parsed = JSON.parse(trimmed) } catch { throw new VoiceError('bad_answer', 'The transcription server sent an answer that is not JSON.') }
    const text = (parsed as { text?: unknown } | null)?.text
    if (typeof text !== 'string') throw new VoiceError('bad_answer', 'The transcription server sent no text.')
    return text
  }
  return trimmed
}

/** A short, single-line reason from an error body (`{ "error": { "message" } }`, `{ "detail" }` or text). */
function errorDetail(body: string): string {
  let msg = body
  try {
    const j = JSON.parse(body) as any
    const m = j?.error?.message ?? j?.error ?? j?.detail ?? j?.message
    if (typeof m === 'string') msg = m
  } catch { /* plain text */ }
  return cleanTranscript(msg).replace(/\s+/g, ' ').slice(0, MAX_ERROR_DETAIL)
}

/** 16-bit PCM samples as a WAV file, the format every Whisper server takes. */
export function wavFromPcm16(pcm: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
  const data = pcm.byteLength - (pcm.byteLength % (2 * channels))
  const out = new Uint8Array(44 + data)
  const view = new DataView(out.buffer)
  const ascii = (at: number, s: string) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i) }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + data, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * 2, true)
  view.setUint16(32, channels * 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, data, true)
  out.set(pcm.subarray(0, data), 44)
  return out
}

/** Dictated `text` joined to what is typed already, with one space between unless one is there. */
export function joinText(typed: string, text: string): string {
  if (!typed) return text
  return /\s$/.test(typed) ? typed + text : `${typed} ${text}`
}
