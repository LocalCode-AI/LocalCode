// Your notes for every project (agent/globalMemory.ts), for the desktop app's
// Settings > Agent > Memory:
//   _localcode/memory/get                    the notes
//   _localcode/memory/add    {text}          adds one
//   _localcode/memory/remove {index, note}   removes one, only while it still reads `note`
// Each answers with the notes as they are afterwards.

import { forgetGlobal, readMemory, rememberGlobal, type MemoryView } from '../agent/globalMemory'
import { NOTE_MAX } from '../agent/remember'
import { RPC, type RpcPeer } from './rpc'

const bad = (message: string) => ({ code: RPC.INVALID_PARAMS, message })

export function registerMemory(peer: RpcPeer): void {
  peer.onRequest('_localcode/memory/get', (): MemoryView => readMemory())

  peer.onRequest('_localcode/memory/add', (p: any): MemoryView & { added: string; already: boolean } => {
    if (typeof p?.text !== 'string') throw bad('text is required')
    // A pasted page is not a note: the cut would hide what got lost.
    if (p.text.length > NOTE_MAX * 4) throw bad(`A note takes at most ${NOTE_MAX} characters.`)
    const r = rememberGlobal(p.text)
    if (!r.ok) throw bad(r.error)
    return { ...readMemory(), added: r.note, already: r.already }
  })

  peer.onRequest('_localcode/memory/remove', (p: any): MemoryView => {
    if (!Number.isInteger(p?.index) || p.index < 0) throw bad('index must be a whole number from 0')
    if (typeof p?.note !== 'string') throw bad('note is required')
    const r = forgetGlobal(p.index, p.note)
    if (!r.ok) throw { code: -32002, message: r.error }
    return r.view
  })
}
