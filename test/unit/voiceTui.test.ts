// /voice in the terminal (src/hooks/voiceCommand.ts, src/voice/record.ts): it records with SoX or
// ffmpeg (a fake recorder here: a script that writes a tone, no microphone), sends the audio to the
// user's Whisper server (a fake one here) and the text joins the prompt, never sent. Without a
// server or a recorder it says what it needs.

import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createServer, type Server } from 'http'
import { EventEmitter } from 'events'
import type { AddressInfo } from 'net'
import React from 'react'
import { render } from 'ink'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-voice-tui-'))
const { findRecorder, onPath, recorderHint, startRecording } = await import('../../src/voice/record')
const { TerminalVoice, VOICE_SETUP } = await import('../../src/hooks/voiceCommand')
const { VoiceLine, voiceRows } = await import('../../src/components/VoiceLine')
const { joinText } = await import('../../src/voice/transcribe')

const FAKE = join(__dirname, '..', 'fixtures', 'fake-recorder.mjs')
const fakeRecorder = (...extra: string[]) => ({ name: 'sox', program: process.execPath, args: [FAKE, ...extra] })

const servers: Server[] = []
const voices: InstanceType<typeof TerminalVoice>[] = []
afterEach(() => {
  for (const v of voices.splice(0)) v.cancel()
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close() }
})

/** A fake Whisper server: answers `reply`, keeps the size of each upload. */
async function whisper(reply: (n: number) => { status?: number; body: string; delay?: number } = () => ({ body: '{"text":" run the tests "}' })) {
  const uploads: number[] = []
  const server = createServer((req, res) => {
    let size = 0
    req.on('data', (c) => { size += c.length })
    req.on('end', () => {
      uploads.push(size)
      const r = reply(uploads.length)
      setTimeout(() => {
        if (res.destroyed) return
        res.writeHead(r.status ?? 200, { 'content-type': 'application/json' })
        res.end(r.body)
      }, r.delay ?? 0)
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { uploads, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

function voiceWith(opts: { url?: string; recorder?: ReturnType<typeof fakeRecorder> | null; maxMs?: number }) {
  let last: ReturnType<typeof startRecording> | null = null
  const v = new TerminalVoice({
    config: () => ({ voice: opts.url ? { url: opts.url } : undefined }) as any,
    findRecorder: () => (opts.recorder === undefined ? fakeRecorder() : opts.recorder),
    start: (rec) => (last = startRecording(rec)),
    maxMs: opts.maxMs,
  })
  voices.push(v)
  const said: Array<[string, string]> = []
  const texts: string[] = []
  v.on('text', (t: string) => texts.push(t))
  const cmd = (rest = '') => v.command(rest, (kind, text) => said.push([kind, text]))
  /** Waits until the recorder sent some audio (it starts slower on a busy machine). */
  const heard = async () => { await until(() => (last?.bytes() ?? 0) >= 6400); await sleep(320) }
  return { v, said, texts, cmd, heard }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (pred: () => boolean, ms = 8000) => {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await sleep(20)
  }
}

describe('finding a recorder', () => {
  it('takes SoX first, with the default microphone of each system', () => {
    const has = (names: string[]) => (n: string) => (names.includes(n) ? `/bin/${n}` : null)
    expect(findRecorder('win32', has(['sox', 'ffmpeg']))).toMatchObject({ name: 'sox', args: expect.arrayContaining(['waveaudio', 'default', '-t', 'raw', '-']) })
    expect(findRecorder('linux', has(['sox']))!.args.slice(0, 2)).toEqual(['-q', '-d'])
    expect(findRecorder('linux', has(['ffmpeg']))).toMatchObject({ name: 'ffmpeg', args: expect.arrayContaining(['pulse', 's16le']) })
    expect(findRecorder('darwin', has(['ffmpeg']))).toMatchObject({ name: 'ffmpeg', args: expect.arrayContaining(['avfoundation', ':0']) })
  })

  it('has none on Windows with ffmpeg only (it needs a device name there), and says what to install', () => {
    expect(findRecorder('win32', (n) => (n === 'ffmpeg' ? 'C:/ffmpeg.exe' : null))).toBeNull()
    expect(findRecorder('linux', () => null)).toBeNull()
    expect(recorderHint('win32')).toMatch(/SoX.*winget install/)
    expect(recorderHint('darwin')).toMatch(/brew install sox/)
    expect(recorderHint('linux')).toMatch(/apt install sox/)
  })

  it('looks on PATH itself, without a shell, and on Windows only for .exe programs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-path-'))
    writeFileSync(join(dir, 'sox'), '')
    writeFileSync(join(dir, 'ffmpeg.cmd'), '')
    mkdirSync(join(dir, 'lame'))
    expect(onPath('sox', { PATH: dir }, 'linux')).toBe(join(dir, 'sox'))
    expect(onPath('lame', { PATH: dir }, 'linux')).toBeNull()
    expect(onPath('ffmpeg', { PATH: dir, PATHEXT: '.EXE;.CMD' }, 'win32')).toBeNull()
    writeFileSync(join(dir, 'ffmpeg.exe'), '')
    expect(onPath('ffmpeg', { PATH: dir, PATHEXT: '.EXE;.CMD' }, 'win32')).toBe(join(dir, 'ffmpeg.exe'))
  })
})

describe('recording', () => {
  it('turns the recorder output into a WAV and stops the program', async () => {
    const rec = startRecording(fakeRecorder())
    await until(() => rec.bytes() >= 6400)
    const wav = await rec.stop()
    expect(Buffer.from(wav.subarray(0, 4)).toString()).toBe('RIFF')
    expect(new DataView(wav.buffer, wav.byteOffset).getUint32(24, true)).toBe(16000)
    expect(wav.byteLength).toBeGreaterThan(44 + 3200)
    expect(await rec.ended).toBeNull()
  })

  it('says why when the recorder fails by itself', async () => {
    const rec = startRecording(fakeRecorder('fail'))
    expect(await rec.ended).toMatch(/sox stopped: no default audio device/)
  })

  it('says why when the program is not there', async () => {
    const rec = startRecording({ name: 'sox', program: join(tmpdir(), 'no-such-sox-here'), args: [] })
    expect(await rec.ended).toMatch(/Could not start sox/)
  })
})

describe('/voice', () => {
  it('records, then the second /voice transcribes into the prompt, not sent', async () => {
    const w = await whisper()
    const { v, said, texts, cmd, heard } = voiceWith({ url: w.url })
    cmd()
    expect(v.view).toMatchObject({ phase: 'recording', recorder: 'sox' })
    await heard()
    cmd()
    expect(v.view?.phase).toBe('transcribing')
    await until(() => v.view === null)
    expect(texts).toEqual(['run the tests'])
    expect(said).toEqual([])
    expect(w.uploads).toHaveLength(1)
    expect(w.uploads[0]).toBeGreaterThan(3200)
  })

  it('says how to set it up when no server is set, and records nothing', () => {
    const { v, said, cmd } = voiceWith({})
    cmd()
    expect(v.view).toBeNull()
    expect(said).toEqual([['error', VOICE_SETUP]])
  })

  it('says what to install when there is no recorder', () => {
    const { v, said, cmd } = voiceWith({ url: 'http://127.0.0.1:9', recorder: null })
    cmd()
    expect(v.view).toBeNull()
    expect(said).toEqual([['error', recorderHint()]])
  })

  it('/voice cancel drops the recording: the recorder stops, nothing goes to the server', async () => {
    const w = await whisper()
    const { v, said, texts, cmd } = voiceWith({ url: w.url })
    cmd()
    await sleep(300)
    cmd('cancel')
    expect(v.view).toBeNull()
    expect(said).toEqual([['done', 'Dictation dropped.']])
    await sleep(200)
    expect(w.uploads).toHaveLength(0)
    expect(texts).toEqual([])
    cmd('cancel')
    expect(said[1]).toEqual(['error', 'Nothing to drop: /voice is not recording.'])
  })

  it('/voice cancel while it transcribes lets the answer go', async () => {
    const w = await whisper(() => ({ body: '{"text":"late"}', delay: 1500 }))
    const { v, texts, cmd, heard } = voiceWith({ url: w.url })
    cmd()
    await heard()
    cmd()
    await until(() => w.uploads.length === 1)
    cmd('cancel')
    expect(v.view).toBeNull()
    await sleep(1700)
    expect(texts).toEqual([])
  })

  it('tells the server failure and the recorder failure', async () => {
    const w = await whisper(() => ({ status: 503, body: '{"detail":"model is loading"}' }))
    const a = voiceWith({ url: w.url })
    a.cmd()
    await a.heard()
    a.cmd()
    await until(() => a.v.view === null)
    expect(a.said).toEqual([['error', 'The transcription server answered 503: model is loading']])

    const b = voiceWith({ url: w.url, recorder: fakeRecorder('fail') })
    b.cmd()
    await until(() => b.v.view === null)
    expect(b.said[0][1]).toMatch(/^Recording stopped: sox stopped: no default audio device/)
  })

  it('stops by itself at the longest recording and transcribes', async () => {
    const w = await whisper()
    const { v, texts, cmd } = voiceWith({ url: w.url, maxMs: 2500 })
    cmd()
    await until(() => v.view === null)
    expect(texts).toEqual(['run the tests'])
  })

  it('answers usage for anything else', () => {
    const { said, cmd } = voiceWith({ url: 'http://127.0.0.1:9' })
    cmd('loud')
    expect(said[0]).toEqual(['error', expect.stringMatching(/^Usage: \/voice/)])
  })

  it('joins the text to what is typed', () => {
    expect(joinText('', 'run it')).toBe('run it')
    expect(joinText('please', 'run it')).toBe('please run it')
    expect(joinText('please ', 'run it')).toBe('please run it')
  })
})

describe('the line above the prompt', () => {
  /** Ink's frame, from a stand-in terminal. */
  function frame(el: React.ReactElement): string {
    const frames: string[] = []
    const out = Object.assign(new EventEmitter(), { columns: 100, rows: 10, isTTY: false, write(s: string) { frames.push(s); return true } })
    const app = render(el, { stdout: out as any, debug: true, patchConsole: false, exitOnCtrlC: false })
    app.unmount()
    // eslint-disable-next-line no-control-regex
    return frames.join('').replace(/\u001b\[[0-9;]*m/g, '')
  }

  it('shows the recording with its time, and how to stop it', () => {
    const text = frame(React.createElement(VoiceLine, { view: { phase: 'recording', startedAt: Date.now() - 7000, recorder: 'sox' }, width: 90 }))
    expect(text).toMatch(/◆ voice\s+recording 0:07 with sox\s+\/voice stops · \/voice cancel drops/)
  })

  it('shows the transcription, and takes no row when idle', () => {
    expect(frame(React.createElement(VoiceLine, { view: { phase: 'transcribing', startedAt: 0, recorder: 'sox' }, width: 90 }))).toMatch(/transcribing…\s+\/voice cancel stops/)
    expect(voiceRows(null)).toBe(0)
    expect(voiceRows({ phase: 'recording', startedAt: 0, recorder: 'sox' })).toBe(1)
  })
})
