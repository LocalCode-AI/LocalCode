// `_localcode/usage {range?, timeZone?}`: what LocalCode counted on this
// computer (core/usage.ts), for the desktop app's Usage page. Read only from
// the files LocalCode keeps; nothing is sent anywhere.

import { collectUsage, isUsageRange, localTimeZone, validTimeZone, type UsageRange } from '../core/usage'
import { RPC, type RpcPeer } from './rpc'

export function registerUsage(peer: RpcPeer, now: () => number = Date.now): void {
  peer.onRequest('_localcode/usage', (p: any) => {
    const range: UsageRange = p?.range === undefined ? '7d' : isUsageRange(p.range) ? p.range : badRange()
    const timeZone = p?.timeZone === undefined ? localTimeZone() : validTimeZone(p.timeZone) ?? badZone()
    return collectUsage(range, timeZone, now())
  })
}

function badRange(): never {
  throw { code: RPC.INVALID_PARAMS, message: 'range must be today, 7d or 30d' }
}

function badZone(): never {
  throw { code: RPC.INVALID_PARAMS, message: 'timeZone must be an IANA zone name, such as Europe/Berlin' }
}
