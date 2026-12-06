// Dictation for the desktop app (src/voice/transcribe.ts): the page records, the agent sends the
// audio to the user's Whisper server and answers with the text. The agent does it, not the page,
// because a server on localhost rarely allows a page's cross-origin request.
//
// `_localcode/voice/transcribe` { id, audio (base64), mime } -> { text }
// `_localcode/voice/result` { id } -> { text }: the same transcription again, for a page that
//   reloaded while it ran (its id lives in the page's sessionStorage). Kept for a while after.
// `_localcode/voice/cancel` { id } -> {}
// `_localcode/voice/status` -> { configured, model, language }

import type { AppConfig } from '../shared/types'
import { MAX_AUDIO_BYTES, VoiceError, transcribe, transcriptionUrl, voiceOf } from '../voice/transcribe'
import { RPC, type RpcPeer } from './rpc'

/** A client's id for one transcription. */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
/** Audio types the page may send; it sends WAV. */
const MIMES = new Set(['audio/wav', 'audio/webm', 'audio/ogg'])
/** How long a finished transcription can still be fetched, and how many are kept. */
export const KEEP_MS = 10 * 60_000
const KEEP_MAX = 16
/** Error codes in `data.code`, so the page can word them. */
const NOT_FOUND = -32002

const refused = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

interface Job {
  ctl: AbortController
  done: Promise<string>
  /** When it finished; undefined while it runs. */
  ended?: number
}

export interface VoiceHost {
  config(): AppConfig
  /** Tests pass a fake server's fetch. */
  fetch?: typeof fetch
  now?: () => number
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

/** The audio a request carries, checked: base64, not empty, not too long. */
function audioOf(p: any): Uint8Array {
  const b64 = p?.audio
  if (typeof b64 !== 'string' || !b64) throw refused('audio is required (base64)')
  if (b64.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4) throw refused('The recording is too long to transcribe.')
  if (b64.length % 4 !== 0 || !BASE64_RE.test(b64)) throw refused('audio must be base64')
  return new Uint8Array(Buffer.from(b64, 'base64'))
}

const errorOf = (e: unknown) => {
  const v = e instanceof VoiceError ? e : new VoiceError('unreachable', e instanceof Error ? e.message : String(e))
  return { code: RPC.INTERNAL, message: v.message, data: { code: v.code } }
}

/** The desktop app's bundled whisper-server: loopback, a port, its /inference endpoint. */
export const LOCAL_WHISPER = /^http:\/\/127\.0\.0\.1:\d{2,5}\/inference$/

export function registerVoice(peer: RpcPeer, host: VoiceHost): { stop(): void } {
  const jobs = new Map<string, Job>()
  const now = host.now ?? Date.now

  /** Finished ones past their time go, and the oldest beyond the cap. */
  const prune = () => {
    const t = now()
    for (const [id, j] of jobs) if (j.ended !== undefined && t - j.ended > KEEP_MS) jobs.delete(id)
    const over = jobs.size - KEEP_MAX
    if (over > 0) {
      const finished = [...jobs].filter(([, j]) => j.ended !== undefined).sort((a, b) => a[1].ended! - b[1].ended!)
      for (const [id] of finished.slice(0, over)) jobs.delete(id)
    }
  }

  const idOf = (p: any): string => {
    if (typeof p?.id !== 'string' || !ID_RE.test(p.id)) throw refused('id is required (letters, digits, - and _)')
    return p.id
  }

  peer.onRequest('_localcode/voice/status', () => {
    const v = voiceOf(host.config())
    return { configured: !!(v.address && transcriptionUrl(v.address)), model: v.model, language: v.language }
  })

  peer.onRequest('_localcode/voice/transcribe', async (p: any) => {
    const id = idOf(p)
    if (jobs.has(id)) throw refused(`A transcription with id ${id} exists already`)
    const mime = typeof p?.mime === 'string' ? p.mime.split(';')[0].trim().toLowerCase() : 'audio/wav'
    if (!MIMES.has(mime)) throw refused(`mime must be one of: ${[...MIMES].join(', ')}`)
    const audio = audioOf(p)
    const v = voiceOf(host.config())
    // The desktop app's own speech server (whisper.cpp, bundled), on this computer only. A server
    // set in Settings wins; this one is only ever a loopback address of the shape the app starts.
    const local = typeof p?.local === 'string' && LOCAL_WHISPER.test(p.local) ? p.local : null
    if (!v.address && local) v.address = local
    if (!v.address) {
      throw { code: RPC.INVALID_PARAMS, message: 'Set a transcription server in Settings first (Integrations, Voice).', data: { code: 'not_configured' } }
    }
    prune()
    const ctl = new AbortController()
    const job: Job = {
      ctl,
      done: transcribe({ address: v.address, model: v.model, language: v.language, audio, mime, signal: ctl.signal, fetch: host.fetch }),
    }
    jobs.set(id, job)
    // Kept either way, so a page that reloaded meanwhile still gets the text (or the reason).
    job.done.then(() => { job.ended = now() }, () => { job.ended = now() })
    try {
      return { text: await job.done }
    } catch (e) {
      throw errorOf(e)
    }
  })

  peer.onRequest('_localcode/voice/result', async (p: any) => {
    const id = idOf(p)
    prune()
    const job = jobs.get(id)
    if (!job) throw { code: NOT_FOUND, message: 'That transcription is gone.', data: { code: 'gone' } }
    try {
      return { text: await job.done }
    } catch (e) {
      throw errorOf(e)
    }
  })

  peer.onRequest('_localcode/voice/cancel', (p: any) => {
    const job = jobs.get(idOf(p))
    if (job && job.ended === undefined) job.ctl.abort()
    return {}
  })

  return {
    stop() {
      for (const j of jobs.values()) j.ctl.abort()
      jobs.clear()
    },
  }
}
