// Dictation (src/voice/transcribe.ts, src/acp/voice.ts): audio goes to the user's own Whisper
// server and only there, the text comes back clean, and a page that reloads while a transcription
// runs still gets its text. A fake transcription server stands in for whisper.cpp or speaches.

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createServer, type Server } from 'http'
import { PassThrough } from 'stream'
import type { AddressInfo } from 'net'

process.env.LOCALCODE_HOME = mkdtempSync(join(tmpdir(), 'lc-voice-'))
const { transcribe, transcriptionUrl, voiceOf, voiceAddressProblem, cleanTranscript, wavFromPcm16, VoiceError, MAX_AUDIO_BYTES } = await import('../../src/voice/transcribe')
const { registerVoice, KEEP_MS } = await import('../../src/acp/voice')
const { RpcPeer } = await import('../../src/acp/rpc')
const { startAcpServer } = await import('../../src/acp/server')
const { ConfigManager } = await import('../../src/config/ConfigManager')
const { Presence } = await import('../../src/hub/presence')

interface Heard { path: string; fields: Record<string, string>; file?: { name: string; type: string; bytes: Uint8Array } }

/** A fake Whisper server. `answer` decides what it sends; every request is kept in `heard`. */
function fakeWhisper(answer: (h: Heard) => { status?: number; type?: string; body: string; delay?: number; headers?: Record<string, string> } = () => ({ body: JSON.stringify({ text: ' Hello there. ' }) })) {
  const heard: Heard[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const h: Heard = { path: req.url ?? '', fields: {} }
      try {
        const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': String(req.headers['content-type'] ?? '') } }).formData()
        for (const [k, v] of form) {
          if (typeof v === 'string') h.fields[k] = v
          else h.file = { name: v.name, type: v.type, bytes: new Uint8Array(await v.arrayBuffer()) }
        }
      } catch { /* not multipart */ }
      heard.push(h)
      const a = answer(h)
      setTimeout(() => {
        if (res.destroyed) return
        res.writeHead(a.status ?? 200, { 'content-type': a.type ?? 'application/json', ...a.headers })
        res.end(a.body)
      }, a.delay ?? 0)
    })
  })
  const ready = new Promise<string>((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)))
  return { heard, ready, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }) }
}

const closers: Array<() => Promise<void>> = []
afterEach(async () => { for (const c of closers.splice(0)) await c() })

async function whisper(answer?: Parameters<typeof fakeWhisper>[0]) {
  const w = fakeWhisper(answer)
  closers.push(w.close)
  return { ...w, url: await w.ready }
}

/** One second of a quiet 440 Hz tone, 16 kHz mono: artificial audio, no microphone. */
function tone(seconds = 1): Uint8Array {
  const rate = 16000
  const pcm = new Int16Array(rate * seconds)
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 3000)
  return wavFromPcm16(new Uint8Array(pcm.buffer), rate)
}

describe('the server address', () => {
  it('adds the OpenAI path to a bare server, to /v1, and keeps a full path', () => {
    expect(transcriptionUrl('http://127.0.0.1:8080')?.href).toBe('http://127.0.0.1:8080/v1/audio/transcriptions')
    expect(transcriptionUrl('http://127.0.0.1:8080/')?.href).toBe('http://127.0.0.1:8080/v1/audio/transcriptions')
    expect(transcriptionUrl(' http://box:8000/v1/ ')?.href).toBe('http://box:8000/v1/audio/transcriptions')
    expect(transcriptionUrl('https://box/api/v1/audio/transcriptions')?.href).toBe('https://box/api/v1/audio/transcriptions')
    expect(transcriptionUrl('http://127.0.0.1:8080/inference')?.href).toBe('http://127.0.0.1:8080/inference')
  })

  it('refuses what is not a plain http or https address', () => {
    for (const bad of ['', 'localhost:8080', 'ftp://box/v1', 'file:///etc/passwd', 'javascript:alert(1)', 'http://user:pw@box/v1', 'http://box/v1?key=1', 'not a url']) {
      expect(transcriptionUrl(bad), bad).toBeNull()
    }
    expect(voiceAddressProblem('ftp://box')).toMatch(/http:\/\//)
    expect(voiceAddressProblem('')).toBeNull()
    expect(voiceAddressProblem('http://127.0.0.1:8080')).toBeNull()
  })

  it('is off until an address is set; model and language have defaults', () => {
    expect(voiceOf({})).toEqual({ address: null, model: 'whisper-1', language: 'auto' })
    expect(voiceOf({ voice: { url: '  ', model: ' ', language: 'fr' } })).toEqual({ address: null, model: 'whisper-1', language: 'auto' })
    expect(voiceOf({ voice: { url: 'http://a:1', model: 'Systran/faster-whisper-small', language: 'de' } }))
      .toEqual({ address: 'http://a:1', model: 'Systran/faster-whisper-small', language: 'de' })
  })
})

describe('transcribe', () => {
  it('sends the WAV, the model and json to the server and returns the text, trimmed', async () => {
    const w = await whisper()
    const audio = tone()
    const text = await transcribe({ address: w.url, model: 'small', language: 'auto', audio })
    expect(text).toBe('Hello there.')
    expect(w.heard).toHaveLength(1)
    const h = w.heard[0]
    expect(h.path).toBe('/v1/audio/transcriptions')
    expect(h.fields).toEqual({ model: 'small', response_format: 'json' })
    expect(h.file?.name).toBe('speech.wav')
    expect(h.file?.type).toBe('audio/wav')
    expect(Buffer.from(h.file!.bytes).equals(Buffer.from(audio))).toBe(true)
  })

  it('names the language when it is pinned', async () => {
    const w = await whisper()
    await transcribe({ address: w.url, language: 'de', audio: tone() })
    expect(w.heard[0].fields).toEqual({ model: 'whisper-1', response_format: 'json', language: 'de' })
  })

  it('takes a plain text answer too', async () => {
    const w = await whisper(() => ({ type: 'text/plain', body: 'plain words\n' }))
    expect(await transcribe({ address: w.url, audio: tone() })).toBe('plain words')
  })

  it('takes out control characters and terminal escapes from what the server says', async () => {
    const w = await whisper(() => ({ body: JSON.stringify({ text: 'a\u001b[31mred\u0007 line\nnext‮' }) }))
    expect(await transcribe({ address: w.url, audio: tone() })).toBe('a[31mred line\nnext')
    expect(cleanTranscript('\u0000x\ty\r\n')).toBe('x\ty')
  })

  it('says what the server answered when it fails', async () => {
    const w = await whisper(() => ({ status: 400, body: JSON.stringify({ error: { message: 'Model\u001b[2J not found' } }) }))
    const e = await transcribe({ address: w.url, audio: tone() }).catch((x) => x)
    expect(e).toBeInstanceOf(VoiceError)
    expect(e.code).toBe('server')
    expect(e.message).toBe('The transcription server answered 400: Model[2J not found')
  })

  it('says so when the answer has no text', async () => {
    const w = await whisper(() => ({ body: JSON.stringify({ segments: [] }) }))
    await expect(transcribe({ address: w.url, audio: tone() })).rejects.toMatchObject({ code: 'bad_answer' })
    const w2 = await whisper(() => ({ type: 'application/json', body: '{oops' }))
    await expect(transcribe({ address: w2.url, audio: tone() })).rejects.toMatchObject({ code: 'bad_answer' })
  })

  it('says when nothing listens at the address', async () => {
    const w = await whisper()
    const url = w.url
    await w.close()
    closers.length = 0
    const e = await transcribe({ address: url, audio: tone() }).catch((x) => x)
    expect(e.code).toBe('unreachable')
    expect(e.message).toMatch(/Could not reach the transcription server at 127\.0\.0\.1:\d+\. Is it running\?/)
  })

  it('gives up after its time', async () => {
    const w = await whisper(() => ({ body: '{"text":"late"}', delay: 2000 }))
    await expect(transcribe({ address: w.url, audio: tone(), timeoutMs: 150 })).rejects.toMatchObject({ code: 'timeout' })
  })

  it('stops when asked', async () => {
    const w = await whisper(() => ({ body: '{"text":"late"}', delay: 2000 }))
    const ctl = new AbortController()
    const run = transcribe({ address: w.url, audio: tone(), signal: ctl.signal })
    setTimeout(() => ctl.abort(), 50)
    await expect(run).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('never follows a redirect: the audio goes to the address set and nowhere else', async () => {
    const elsewhere = await whisper()
    const w = await whisper(() => ({ status: 307, body: '', headers: { location: `${elsewhere.url}/v1/audio/transcriptions` } }))
    await expect(transcribe({ address: w.url, audio: tone() })).rejects.toBeInstanceOf(VoiceError)
    expect(elsewhere.heard).toHaveLength(0)
  })

  it('sends nothing for an empty, too long or badly addressed recording', async () => {
    const w = await whisper()
    await expect(transcribe({ address: w.url, audio: new Uint8Array(0) })).rejects.toMatchObject({ code: 'bad_audio' })
    await expect(transcribe({ address: w.url, audio: new Uint8Array(MAX_AUDIO_BYTES + 1) })).rejects.toMatchObject({ code: 'bad_audio' })
    await expect(transcribe({ address: 'file:///x', audio: tone() })).rejects.toMatchObject({ code: 'not_configured' })
    expect(w.heard).toHaveLength(0)
  })
})

describe('wavFromPcm16', () => {
  it('writes a 16-bit PCM WAV header', () => {
    const wav = wavFromPcm16(new Uint8Array([1, 0, 2, 0, 3]), 16000)
    const v = new DataView(wav.buffer)
    expect(Buffer.from(wav.subarray(0, 4)).toString()).toBe('RIFF')
    expect(Buffer.from(wav.subarray(8, 16)).toString()).toBe('WAVEfmt ')
    expect(v.getUint16(22, true)).toBe(1)
    expect(v.getUint32(24, true)).toBe(16000)
    expect(v.getUint32(28, true)).toBe(32000)
    expect(v.getUint32(40, true)).toBe(4)
    expect(wav.byteLength).toBe(48)
  })
})

// ── ACP ─────────────────────────────────────────────────────────────────────

const b64 = (a: Uint8Array) => Buffer.from(a).toString('base64')

/** registerVoice alone, on a pair of peers, with a config and clock the test sets. */
function voicePeer(cfg: { voice?: any }, now?: () => number) {
  const toServer = new PassThrough()
  const toClient = new PassThrough()
  const server = new RpcPeer(toServer, toClient)
  const v = registerVoice(server, { config: () => cfg as any, now })
  const client = new RpcPeer(toClient, toServer)
  closers.push(async () => v.stop())
  return { client, v }
}

describe('_localcode/voice', () => {
  it('says whether dictation is set up', async () => {
    expect(await voicePeer({}).client.request('_localcode/voice/status')).toEqual({ configured: false, model: 'whisper-1', language: 'auto' })
    expect(await voicePeer({ voice: { url: 'http://127.0.0.1:9', language: 'en' } }).client.request('_localcode/voice/status'))
      .toEqual({ configured: true, model: 'whisper-1', language: 'en' })
  })

  it('transcribes base64 audio through the server set', async () => {
    const w = await whisper()
    const { client } = voicePeer({ voice: { url: w.url, model: 'base', language: 'en' } })
    expect(await client.request('_localcode/voice/transcribe', { id: 'v1', audio: b64(tone()), mime: 'audio/wav' })).toEqual({ text: 'Hello there.' })
    expect(w.heard[0].fields).toEqual({ model: 'base', response_format: 'json', language: 'en' })
  })

  it("uses the desktop app's bundled server when none is set, and only a loopback one of its shape", async () => {
    const w = await whisper()
    const port = new URL(w.url).port
    const local = `http://127.0.0.1:${port}/inference`
    const { client } = voicePeer({})
    // The fake listens on its own path: the request reaches it either way, what counts is that it went out.
    await client.request('_localcode/voice/transcribe', { id: 'v1', audio: b64(tone()), local }).catch(() => undefined)
    expect(w.heard).toHaveLength(1)
    for (const bad of ['http://192.168.1.5:8080/inference', 'http://127.0.0.1:80/v1/audio/transcriptions', 'https://127.0.0.1:1/inference', `${local}?x=1`]) {
      await expect(client.request('_localcode/voice/transcribe', { id: `b${bad.length}`, audio: b64(tone()), local: bad }))
        .rejects.toMatchObject({ data: { code: 'not_configured' } })
    }
    // A server you set wins over the bundled one.
    const mine = await whisper()
    const set = voicePeer({ voice: { url: mine.url } })
    await set.client.request('_localcode/voice/transcribe', { id: 'v2', audio: b64(tone()), local }).catch(() => undefined)
    expect(mine.heard).toHaveLength(1)
    expect(w.heard).toHaveLength(1)
  })

  it('refuses without a server, and tells the page why', async () => {
    const { client } = voicePeer({})
    await expect(client.request('_localcode/voice/transcribe', { id: 'v1', audio: b64(tone()) }))
      .rejects.toMatchObject({ message: expect.stringMatching(/Set a transcription server/), data: { code: 'not_configured' } })
  })

  it('refuses a bad id, bad base64, an unknown type and too much audio before anything goes out', async () => {
    const w = await whisper()
    const { client } = voicePeer({ voice: { url: w.url } })
    const ask = (p: object) => client.request('_localcode/voice/transcribe', p)
    await expect(ask({ id: '../x', audio: b64(tone()) })).rejects.toMatchObject({ code: -32602 })
    await expect(ask({ id: 'v', audio: 'not base64!' })).rejects.toMatchObject({ code: -32602 })
    await expect(ask({ id: 'v', audio: '' })).rejects.toMatchObject({ code: -32602 })
    await expect(ask({ id: 'v', audio: b64(tone()), mime: 'text/html' })).rejects.toMatchObject({ code: -32602 })
    await expect(ask({ id: 'v', audio: 'A'.repeat(Math.ceil(MAX_AUDIO_BYTES / 3) * 4 + 4) })).rejects.toMatchObject({ code: -32602 })
    expect(w.heard).toHaveLength(0)
  })

  it('passes the server failure on with its code', async () => {
    const w = await whisper(() => ({ status: 500, body: 'boom' }))
    const { client } = voicePeer({ voice: { url: w.url } })
    await expect(client.request('_localcode/voice/transcribe', { id: 'v1', audio: b64(tone()) }))
      .rejects.toMatchObject({ message: 'The transcription server answered 500: boom', data: { code: 'server' } })
  })

  it('stops a transcription on cancel', async () => {
    const w = await whisper(() => ({ body: '{"text":"late"}', delay: 3000 }))
    const { client } = voicePeer({ voice: { url: w.url } })
    const run = client.request('_localcode/voice/transcribe', { id: 'v1', audio: b64(tone()) })
    await until(() => w.heard.length === 1)
    await client.request('_localcode/voice/cancel', { id: 'v1' })
    await expect(run).rejects.toMatchObject({ data: { code: 'cancelled' } })
  })

  it('keeps a finished transcription for a while, then lets it go', async () => {
    const w = await whisper()
    let t = 1000
    const { client } = voicePeer({ voice: { url: w.url } }, () => t)
    await client.request('_localcode/voice/transcribe', { id: 'v1', audio: b64(tone()) })
    expect(await client.request('_localcode/voice/result', { id: 'v1' })).toEqual({ text: 'Hello there.' })
    t += KEEP_MS + 1
    await expect(client.request('_localcode/voice/result', { id: 'v1' })).rejects.toMatchObject({ code: -32002, data: { code: 'gone' } })
    await expect(client.request('_localcode/voice/transcribe', { id: 'v1', audio: b64(tone()) })).resolves.toEqual({ text: 'Hello there.' })
  })

  it('stops what runs when the agent shuts down', async () => {
    const w = await whisper(() => ({ body: '{"text":"late"}', delay: 3000 }))
    const { client, v } = voicePeer({ voice: { url: w.url } })
    const run = client.request('_localcode/voice/transcribe', { id: 'v1', audio: b64(tone()) })
    await until(() => w.heard.length === 1)
    v.stop()
    await expect(run).rejects.toMatchObject({ data: { code: 'cancelled' } })
  })
})

async function until(pred: () => boolean, ms = 5000) {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('through the agent', () => {
  const servers: Array<{ shutdown(): void }> = []
  const presences: Array<{ close(): Promise<void> }> = []
  afterAll(async () => {
    for (const s of servers.splice(0)) s.shutdown()
    await Promise.all(presences.map((p) => p.close()))
  })
  beforeAll(() => { ConfigManager.getInstance().set({ voice: undefined }) })

  function agent() {
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    const presence = new Presence({ enabled: () => false })
    presences.push(presence)
    servers.push(startAcpServer(toServer, toClient, { presence }))
    const page = () => {
      const peer = new RpcPeer(toClient, toServer)
      return peer
    }
    return { page }
  }

  it('sets the server, model and language in settings, and refuses an address that is not http', async () => {
    const page = agent().page()
    await page.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const ids = (await page.request<any>('_localcode/settings/get')).settings.map((s: any) => s.id)
    expect(ids).toEqual(expect.arrayContaining(['voice.url', 'voice.model', 'voice.language']))
    await expect(page.request('_localcode/settings/set', { id: 'voice.url', value: 'ftp://box' })).rejects.toMatchObject({ message: expect.stringMatching(/http:\/\//) })
    const view = await page.request<any>('_localcode/settings/set', { id: 'voice.url', value: ' http://127.0.0.1:8080 ' })
    expect(view.settings.find((s: any) => s.id === 'voice.url')).toMatchObject({ value: 'http://127.0.0.1:8080', raw: 'http://127.0.0.1:8080' })
    const lang = await page.request<any>('_localcode/settings/set', { id: 'voice.language', value: 'de' })
    expect(lang.settings.find((s: any) => s.id === 'voice.language')).toMatchObject({ value: 'de', choices: ['auto', 'de', 'en'] })
    await expect(page.request('_localcode/settings/set', { id: 'voice.language', value: 'fr' })).rejects.toMatchObject({ code: -32602 })
    expect(ConfigManager.getInstance().get().voice).toEqual({ url: 'http://127.0.0.1:8080', language: 'de' })
    await page.request('_localcode/settings/set', { id: 'voice.url', value: '' })
    expect(await page.request('_localcode/voice/status')).toMatchObject({ configured: false })
  })

  it('gives a page that reloaded while it ran the text of its transcription', async () => {
    const w = await whisper(() => ({ body: JSON.stringify({ text: 'kept across the reload' }), delay: 400 }))
    ConfigManager.getInstance().set({ voice: { url: w.url } })
    const a = agent()
    const before = a.page()
    await before.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    // Its answer never reaches the page that asked (that page is gone; RpcPeer drops it, see reattach.test.ts).
    void before.request('_localcode/voice/transcribe', { id: 'dictation-1', audio: b64(tone()) }).catch(() => {})
    await until(() => w.heard.length === 1)
    // The page reloads: a new client, a new initialize, the old request's answer is not for it.
    const after = a.page()
    await after.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    expect(await after.request('_localcode/voice/result', { id: 'dictation-1' })).toEqual({ text: 'kept across the reload' })
    // Asked once: the reload sent nothing to the server again.
    expect(w.heard).toHaveLength(1)
  })
})
