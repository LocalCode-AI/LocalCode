import { EventEmitter } from 'events'
import type { Attachment, Message } from '../../src/shared/types'
import type { ChatMode } from '../../src/core/events'
import type { RuntimeLike } from '../../src/core/ChatSession'
import type { RunOptions } from '../../src/agent/AgentRuntime'

/**
 * One scripted step: an AgentRuntime event with its payload, or a pause.
 * - 'wait' is a permission prompt: confirm() or abort() continues it. Like the
 *   real runtime, a confirm() that arrives before the run reaches the wait is
 *   lost. A denied confirm or an abort ends the run with an aborted `done`.
 * - 'hang' is a long tool: it ignores abort() and only release() continues it.
 * - 'deliver' is the start of the next step: steer messages injected so far
 *   reach the model ('injection' each), as at the top of the real loop.
 */
export type Step = [event: string, payload?: unknown, ...extra: unknown[]] | ['wait'] | ['hang'] | ['deliver']

export interface FakeScript {
  steps: Step[]
  /** The final `done` payload; default: the joined token payloads, not aborted. */
  done?: Record<string, unknown>
}

export interface RunCall { instruction: string; cwd: string; attachments: Attachment[]; mode: ChatMode; history: Message[]; owner?: string; delivered: boolean; thinking?: RunOptions['thinking'] }

export class FakeRuntime extends EventEmitter implements RuntimeLike {
  readonly runs: RunCall[] = []
  /** [approved, trustFolder], and `true` third when the card's rule was chosen. */
  readonly confirms: Array<[boolean, boolean | undefined] | [boolean, boolean | undefined, true]> = []
  /** Each confirm's rejected hunks (undefined: none), in order. */
  readonly rejects: Array<number[] | undefined> = []
  readonly injected: string[] = []
  /** Injected and not delivered yet. */
  private pendingInjections: string[] = []
  aborts = 0
  private aborted = false
  private denied = false
  private waiting: { kind: 'wait' | 'hang'; resolve: () => void } | null = null
  // A release() that came before the run reached its pause (tests only).
  private early = 0

  constructor(private readonly script: FakeScript) {
    super()
  }

  async run(instruction: string, cwd: string, attachments: Attachment[], mode: ChatMode, history: Message[], owner?: string, opts: RunOptions = {}): Promise<void> {
    // Copy the history: the session keeps appending to its own array.
    this.runs.push({ instruction, cwd, attachments, mode, history: [...history], owner, delivered: opts.delivered === true, ...(opts.thinking ? { thinking: opts.thinking } : {}) })
    let text = ''
    for (const step of this.script.steps) {
      if (step[0] === 'wait' || step[0] === 'hang') {
        const kind = step[0]
        if (this.early > 0) this.early--
        else if (!(kind === 'wait' && this.aborted)) {
          await new Promise<void>((resolve) => { this.waiting = { kind, resolve } })
        }
        if (kind === 'wait' && (this.aborted || this.denied)) {
          this.emit('done', { response: '', aborted: true })
          return
        }
        continue
      }
      if (step[0] === 'deliver') {
        for (const message of this.pendingInjections.splice(0)) this.emit('injection', { message })
        continue
      }
      const [event, payload, ...extra] = step
      if (event === 'token') text += String(payload)
      this.emit(event, payload, ...extra)
    }
    this.emit('done', this.script.done ?? { response: text, aborted: false })
  }

  /** Let a pause continue (for tests that hold a turn open). */
  release(): void {
    if (this.waiting) this.continue()
    else this.early++
  }

  abort(): void {
    this.aborts++
    this.aborted = true
    if (this.waiting?.kind === 'wait') this.continue()
  }

  confirm(approved: boolean, trustFolder?: boolean, addRule?: boolean, rejectHunks?: number[]): void {
    this.confirms.push(addRule ? [approved, trustFolder, true] : [approved, trustFolder])
    this.rejects.push(rejectHunks)
    if (this.waiting?.kind !== 'wait') return
    if (!approved) this.denied = true
    this.continue()
  }

  inject(message: string): void {
    this.injected.push(message)
    this.pendingInjections.push(message)
  }

  undelivered(): string[] {
    return this.pendingInjections.splice(0)
  }

  private continue(): void {
    const w = this.waiting
    this.waiting = null
    w?.resolve()
  }
}

/** A createRuntime that hands out one FakeRuntime per run, in script order. */
export function fakeRuntimes(...scripts: FakeScript[]) {
  const made: FakeRuntime[] = []
  const create = (): FakeRuntime => {
    const script = scripts[made.length]
    if (!script) throw new Error(`No script for run ${made.length + 1}`)
    const rt = new FakeRuntime(script)
    made.push(rt)
    return rt
  }
  return { create, made }
}
