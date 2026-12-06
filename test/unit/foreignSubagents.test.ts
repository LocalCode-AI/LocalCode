import { describe, it, expect } from 'vitest'
import { markSubagents } from '../../src/acp/foreignSubagents'

describe("other agents' subagents", () => {
  it("marks Claude Code's Agent call and the steps under it as LocalCode marks its own", () => {
    const names = new Map<string, string>()
    const call = markSubagents({ sessionUpdate: 'tool_call', toolCallId: 't1', rawInput: { subagent_type: 'Explore', description: 'Find the parser' }, _meta: { claudeCode: { toolName: 'Agent' } } }, names)!
    expect((call._meta as any).localcode).toEqual({ subagent: 'Explore' })
    expect((call._meta as any).claudeCode.toolName).toBe('Agent')
    const step = markSubagents({ sessionUpdate: 'tool_call', toolCallId: 's1', _meta: { claudeCode: { toolName: 'Grep', parentToolUseId: 't1' } } }, names)!
    expect((step._meta as any).localcode).toEqual({ parent: 't1', subagent: 'Explore' })
    const done = markSubagents({ sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'completed', _meta: { claudeCode: { parentToolUseId: 't1' } } }, names)!
    expect((done._meta as any).localcode).toEqual({ parent: 't1', subagent: 'Explore' })
  })

  it("keeps a subagent's words off the main thread and leaves everything else as it is", () => {
    const names = new Map<string, string>()
    expect(markSubagents({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' }, _meta: { claudeCode: { parentToolUseId: 't1' } } }, names)).toBeNull()
    expect(markSubagents({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'x' }, _meta: { claudeCode: { parentToolUseId: 't1' } } }, names)).toBeNull()
    const plain = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }
    expect(markSubagents(plain, names)).toBe(plain)
    const tool = { sessionUpdate: 'tool_call', toolCallId: 'r', _meta: { claudeCode: { toolName: 'Read' } } }
    expect(markSubagents(tool, names)).toBe(tool)
  })

  it('names a subagent without a type plainly and cleans the name', () => {
    const names = new Map<string, string>()
    const a = markSubagents({ sessionUpdate: 'tool_call', toolCallId: 'a', rawInput: {}, _meta: { claudeCode: { toolName: 'Task' } } }, names)!
    expect((a._meta as any).localcode.subagent).toBe('subagent')
    const b = markSubagents({ sessionUpdate: 'tool_call', toolCallId: 'b', rawInput: { subagent_type: 'x\u001b[31m'.repeat(20) }, _meta: { claudeCode: { toolName: 'Agent' } } }, names)!
    expect((b._meta as any).localcode.subagent).not.toMatch(/\u001b/)
    expect((b._meta as any).localcode.subagent.length).toBeLessThanOrEqual(40)
  })
})
