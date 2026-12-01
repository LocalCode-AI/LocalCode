import { describe, it, expect } from 'vitest'
import { classifyLLMError } from '../../src/agent/AgentRuntime'

describe('classifyLLMError', () => {
  it('maps errors to codes', () => {
    const stalled = new Error('stalled'); stalled.name = 'StreamStalledError'
    expect(classifyLLMError(stalled)).toBe('stream_stalled')
    expect(classifyLLMError(new TypeError('fetch failed'))).toBe('provider_unreachable')
    expect(classifyLLMError(new Error('connect ECONNREFUSED 127.0.0.1:11434'))).toBe('provider_unreachable')
    expect(classifyLLMError(new Error('model "x" not found'))).toBe('model_not_found')
    expect(classifyLLMError(new Error('HTTP 404'))).toBe('model_not_found')
  })
  it('returns undefined for anything else', () => {
    expect(classifyLLMError(new Error('boom'))).toBeUndefined()
  })
})
