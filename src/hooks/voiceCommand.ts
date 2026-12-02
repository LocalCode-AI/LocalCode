// /voice in the terminal: dictation into the prompt. The first /voice records (SoX or ffmpeg, see
// voice/record.ts), the next one stops and sends the audio to the user's Whisper server; the text
// goes into the prompt (the 'text' event), not sent. /voice cancel drops it. A line above the prompt (VoiceLine) shows
// what it does. The audio stays in memory and goes only to the server set in /settings.

import { EventEmitter } from 'events'
import type { AppConfig } from '../shared/types'
import { ConfigManager } from '../config/ConfigManager'
import { VoiceError, transcribe, voiceOf } from '../voice/transcribe'
import { MAX_RECORDING_MS, findRecorder, recorderHint, startRecording, type Recorder, type Recording } from '../voice/record'

export interface VoiceView {
  phase: 'recording' | 'transcribing'
  /** When the recording began. */
  startedAt: number
  /** The program that records: sox or ffmpeg. */
  recorder: string
}

export type VoiceSay = (kind: 'done' | 'error', text: string) => void

export interface VoiceDeps {
  config(): AppConfig
  findRecorder(): Recorder | null
  start(rec: Recorder): Recording
  fetch?: typeof fetch
  maxMs?: number
}

export const VOICE_SETUP = 'Dictation needs your Whisper server: set "transcription server" in /settings (Integrations), for example http://127.0.0.1:8080 for whisper.cpp or speaches.'
const USAGE = 'Usage: /voice (record, then again to stop)  |  /voice cancel'

/** Shorter than this is a slip of the key, not speech. */
const MIN_MS = 300

export class TerminalVoice extends EventEmitter {
  view: VoiceView | null = null
  private rec: Recording | null = null
  private ctl: AbortController | null = null
  private limit: ReturnType<typeof setTimeout> | undefined
  /** Where the messages go: the chat that asked last. The text goes out as 'text' (the prompt takes it). */
  private say: VoiceSay = () => {}

  constructor(private readonly deps: VoiceDeps) {
    super()
  }

  private set(view: VoiceView | null): void {
    this.view = view
    this.emit('changed', view)
  }

  /** /voice with what came after it. */
  command(rest: string, say: VoiceSay): void {
    this.say = say
    const arg = rest.trim().toLowerCase()
    if (arg === 'cancel' || arg === 'stop') {
      if (!this.cancel()) say('error', 'Nothing to drop: /voice is not recording.')
      else say('done', 'Dictation dropped.')
      return
    }
    if (arg) { say('error', USAGE); return }
    if (this.view?.phase === 'recording') { void this.stop(); return }
    if (this.view?.phase === 'transcribing') { say('error', 'Still transcribing. /voice cancel stops it.'); return }
    this.begin()
  }

  private begin(): void {
    const v = voiceOf(this.deps.config())
    if (!v.address) { this.say('error', VOICE_SETUP); return }
    const recorder = this.deps.findRecorder()
    if (!recorder) { this.say('error', recorderHint()); return }
    let rec: Recording
    try { rec = this.deps.start(recorder) } catch (e) { this.say('error', `Could not start ${recorder.name}: ${(e as Error).message}`); return }
    this.rec = rec
    this.set({ phase: 'recording', startedAt: rec.startedAt, recorder: recorder.name })
    // The recorder failed by itself (no microphone, no permission): say so and let it go.
    void rec.ended.then((why) => {
      if (why && this.rec === rec) {
        this.rec = null
        clearTimeout(this.limit)
        this.set(null)
        this.say('error', `Recording stopped: ${why}`)
      }
    })
    this.limit = setTimeout(() => void this.stop(), this.deps.maxMs ?? MAX_RECORDING_MS)
  }

  /** Ends the recording and transcribes it into the prompt. */
  async stop(): Promise<void> {
    const rec = this.rec
    if (!rec || this.view?.phase !== 'recording') return
    this.rec = null
    clearTimeout(this.limit)
    if (Date.now() - rec.startedAt < MIN_MS) { rec.cancel(); this.set(null); return }
    this.set({ ...this.view, phase: 'transcribing' })
    const wav = await rec.stop()
    if (wav.byteLength <= 44) { this.set(null); this.say('error', 'Nothing was recorded. Is the microphone on?'); return }
    const v = voiceOf(this.deps.config())
    const ctl = new AbortController()
    this.ctl = ctl
    try {
      const text = await transcribe({ address: v.address ?? '', model: v.model, language: v.language, audio: wav, signal: ctl.signal, fetch: this.deps.fetch })
      if (this.ctl !== ctl) return
      if (text) this.emit('text', text)
      else this.say('done', 'Nothing was heard.')
    } catch (e) {
      if (this.ctl !== ctl || (e instanceof VoiceError && e.code === 'cancelled')) return
      this.say('error', e instanceof Error ? e.message : String(e))
    } finally {
      if (this.ctl === ctl) {
        this.ctl = null
        this.set(null)
      }
    }
  }

  /** Drops the recording or the transcription; false when there was none. */
  cancel(): boolean {
    if (!this.view) return false
    clearTimeout(this.limit)
    this.rec?.cancel()
    this.rec = null
    this.ctl?.abort()
    this.ctl = null
    this.set(null)
    return true
  }
}

let shared: TerminalVoice | null = null

/** The terminal's one dictation (one microphone). */
export function terminalVoice(): TerminalVoice {
  shared ??= new TerminalVoice({
    config: () => ConfigManager.getInstance().get(),
    findRecorder: () => findRecorder(),
    start: (rec) => startRecording(rec),
  })
  return shared
}
