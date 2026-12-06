// Several model servers as one: the address you set plus the ones in `llm.servers`, all of the same
// kind (for example the Ollama on your desktop and the one on a Mac mini). A request goes to a server
// that has the model and has the fewest requests from LocalCode under way, so two chats or a thread
// and a subagent work side by side on two computers. A server that does not answer is left out
// until it does again, so turning one computer off needs no change of address. Hostnames such as
// mac-mini.local work like an IP address and survive the router handing out a new one.

import type { LLMConfig } from '../shared/types'

/** How long a server's model list counts before it is asked again. */
export const FRESH_MS = 60_000
/** How long one look at a server may take before it counts as away. */
export const LOOK_MS = 2_500

export type ListModels = (baseURL: string) => Promise<string[]>

interface Seen { at: number; ok: boolean; models: Set<string>; asking?: Promise<void> }

const clean = (u: string) => u.trim().replace(/\/+$/, '')

/** Every server of the config, the main address first, each once. */
export function poolServers(config: Pick<LLMConfig, 'baseURL' | 'servers'>, fallback: string): string[] {
  const out: string[] = []
  for (const u of [config.baseURL || fallback, ...(config.servers ?? [])]) {
    const c = typeof u === 'string' ? clean(u) : ''
    if (c && /^https?:\/\//i.test(c) && !out.some((x) => x.toLowerCase() === c.toLowerCase())) out.push(c)
  }
  return out
}

export class ServerPool {
  private seen = new Map<string, Seen>()
  private busy = new Map<string, number>()

  constructor(private list: ListModels, private now: () => number = Date.now) {}

  /** What the pool knows of each server, for the connection test and the model list. */
  state(url: string): { ok: boolean; models: string[] } | null {
    const s = this.seen.get(url)
    return s ? { ok: s.ok, models: [...s.models] } : null
  }

  /** Asks each server for its models unless it was asked lately; waits at most LOOK_MS. */
  async look(urls: string[], force = false): Promise<void> {
    await Promise.all(urls.map((u) => this.lookOne(u, force)))
  }

  private lookOne(url: string, force: boolean): Promise<void> {
    const s = this.seen.get(url)
    if (s?.asking) return s.asking
    if (s && !force && this.now() - s.at < FRESH_MS) return Promise.resolve()
    const asking = (async () => {
      let models: string[] | null = null
      try {
        models = await Promise.race([this.list(url), new Promise<null>((r) => setTimeout(() => r(null), LOOK_MS).unref?.())])
      } catch { models = null }
      // A server that answers with no models is up; one that throws or stays quiet is away.
      this.seen.set(url, { at: this.now(), ok: models !== null && Array.isArray(models), models: new Set(models ?? []) })
    })()
    this.seen.set(url, { ...(s ?? { at: 0, ok: true, models: new Set() }), asking })
    return asking
  }

  /** The order to try the servers in for this model: up and with the model first, the least busy first. */
  async order(urls: string[], model: string): Promise<string[]> {
    if (urls.length < 2) return urls
    await this.look(urls)
    const rank = (u: string) => {
      const s = this.seen.get(u)
      if (!s?.ok) return 2
      return s.models.has(model) ? 0 : 1
    }
    return [...urls].sort((a, b) => rank(a) - rank(b) || (this.busy.get(a) ?? 0) - (this.busy.get(b) ?? 0) || urls.indexOf(a) - urls.indexOf(b))
  }

  /** The server that has this model, from what is known now, without asking: for quick lookups. */
  guess(urls: string[], model: string): string {
    return urls.find((u) => { const s = this.seen.get(u); return s?.ok && s.models.has(model) }) ?? urls[0]
  }

  take(url: string): () => void {
    this.busy.set(url, (this.busy.get(url) ?? 0) + 1)
    let done = false
    return () => { if (!done) { done = true; this.busy.set(url, Math.max(0, (this.busy.get(url) ?? 1) - 1)) } }
  }

  /** A request found the server away: leave it out until it is looked at again. */
  away(url: string): void {
    const s = this.seen.get(url)
    this.seen.set(url, { at: this.now(), ok: false, models: s?.models ?? new Set() })
  }

  busyAt(url: string): number { return this.busy.get(url) ?? 0 }
}

/** Whether an error means the server could not be reached at all (nothing was asked of the model). */
export function unreachable(err: unknown): boolean {
  const e = err as { name?: string; message?: string; cause?: { code?: string } } | null
  const code = e?.cause?.code ?? ''
  return e?.name === 'TypeError' && /fetch failed/i.test(e.message ?? '')
    || /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ETIMEDOUT|EAI_AGAIN/.test(code)
    || /not reachable|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(e?.message ?? '')
}
