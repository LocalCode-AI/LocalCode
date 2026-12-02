// `_localcode/chats/search {query, limit?}`: full text search over every chat
// (core/chatSearch.ts) for the desktop app's palette and sidebar. One search
// runs per connection: a newer one stops the one before it, which then answers
// `{cancelled: true}`; `_localcode/chats/search/cancel` stops it without a new one.

import { LIMIT_MAX, QUERY_MAX, searchChats, type SearchResult } from '../core/chatSearch'
import { RPC, type RpcPeer } from './rpc'

export interface SearchHost {
  /** Live chats write what they have not saved yet, so a search finds it. */
  flush(): void
}

export type SearchAnswer = SearchResult | { query: string; cancelled: true }

export function registerSearch(peer: RpcPeer, host: SearchHost): { stop(): void } {
  let running: AbortController | null = null

  peer.onRequest('_localcode/chats/search', async (p: any): Promise<SearchAnswer> => {
    if (typeof p?.query !== 'string') throw { code: RPC.INVALID_PARAMS, message: 'query is required' }
    if (p.query.length > QUERY_MAX) throw { code: RPC.INVALID_PARAMS, message: `A search takes at most ${QUERY_MAX} characters.` }
    if (p.limit !== undefined && (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > LIMIT_MAX)) {
      throw { code: RPC.INVALID_PARAMS, message: `limit must be a whole number from 1 to ${LIMIT_MAX}` }
    }
    running?.abort()
    const mine = new AbortController()
    running = mine
    try {
      const r = await searchChats(p.query, { limit: p.limit, signal: mine.signal, flush: host.flush })
      return r ?? { query: p.query, cancelled: true }
    } finally {
      if (running === mine) running = null
    }
  })

  peer.onRequest('_localcode/chats/search/cancel', () => {
    running?.abort()
    running = null
    return {}
  })

  return { stop: () => { running?.abort(); running = null } }
}
