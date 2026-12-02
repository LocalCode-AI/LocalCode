// A client can go away while the agent keeps working: the desktop app's page reloads, or a window
// is reopened, and the same agent process gets a new `initialize`. Nothing that runs may be lost on
// the way. Two things make that so:
//
// - Open questions (`session/request_permission`) live here, not in the request that asked them. A
//   new client gets each one again (`resend`), and the first answer from any client settles it; a
//   later one is ignored.
// - A turn that a client did not start (it was asked by the page before the reload) has no prompt
//   for this client to wait on. `TurnWatch` says which turns those are, so their end is sent as
//   `_localcode/turn` end, the way a queued or delivered turn ends.

type Request = (params: any) => Promise<any>

interface Open {
  sessionId: string
  /** The tool call it asks about, so a replay can tell a card still waiting from one that is over. */
  toolCallId: string | undefined
  params: any
  /** How often it was asked; only the newest request may cancel it (see `send`). */
  sends: number
  settle: (answer: any) => void
  fail: (e: unknown) => void
}

export class ClientAsks {
  private open = new Set<Open>()

  constructor(private readonly request: Request) {}

  /** Asks the client; resolves with the first answer from any client asked (see `resend`). */
  ask(params: any): Promise<any> {
    return new Promise((resolve, reject) => {
      let done = false
      const entry: Open = {
        sessionId: String(params?.sessionId ?? ''),
        toolCallId: typeof params?.toolCall?.toolCallId === 'string' ? params.toolCall.toolCallId : undefined,
        params,
        sends: 0,
        settle: (answer) => { if (done) return; done = true; this.open.delete(entry); resolve(answer) },
        fail: (e) => { if (done) return; done = true; this.open.delete(entry); reject(e) },
      }
      this.open.add(entry)
      this.send(entry)
    })
  }

  /** Asks a new client again every question of `sessionId` (or of every session) still open. */
  resend(sessionId?: string): void {
    for (const e of [...this.open]) if (sessionId === undefined || e.sessionId === sessionId) this.send(e, true)
  }

  /** Whether `sessionId` waits for an answer (about `toolCallId`, when given). */
  waiting(sessionId: string, toolCallId?: string): boolean {
    for (const e of this.open) if (e.sessionId === sessionId && (toolCallId === undefined || e.toolCallId === toolCallId)) return true
    return false
  }

  /** The turn ended (or the chat went away): its questions are over, unanswered. */
  drop(sessionId: string): void {
    for (const e of [...this.open]) if (e.sessionId === sessionId) e.settle({ outcome: { outcome: 'cancelled' } })
  }

  private send(e: Open, again = false): void {
    const n = ++e.sends
    this.request(e.params).then(
      // A client that gets the same question again gives up the older request as cancelled (the
      // desktop app keeps one question per chat): that is no answer while a newer one is out.
      (r) => { if (n === e.sends || r?.outcome?.outcome !== 'cancelled') e.settle(r) },
      // A request fails only when the line itself closed (the agent is going away). One sent again
      // to a new client must not end a question the new client still answers.
      (err) => { if (!again) e.fail(err) },
    )
  }
}

/** One prompt request that runs (or waits in the queue) in a chat. */
export interface WatchedTurn { sessionId: string; epoch: number; seen: boolean }

/**
 * Which running turns a client has not seen start. `epoch` is the RPC peer's client generation; a
 * turn asked under an older one, or one whose chat a client loaded while it ran, ends with a notice.
 */
export class TurnWatch {
  private running = new Set<WatchedTurn>()

  constructor(private readonly epoch: () => number) {}

  start(sessionId: string): WatchedTurn {
    const t = { sessionId, epoch: this.epoch(), seen: false }
    this.running.add(t)
    return t
  }

  /** A client loaded the chat while its turns ran and was told they run. */
  reattached(sessionId: string): void {
    for (const t of this.running) if (t.sessionId === sessionId) t.seen = true
  }

  /** The turn ended: true when the client that is there now needs `_localcode/turn` end for it. */
  end(t: WatchedTurn): boolean {
    this.running.delete(t)
    return t.epoch !== this.epoch() || t.seen
  }
}
