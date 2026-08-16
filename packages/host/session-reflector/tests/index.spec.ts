/** Pure configuration and model-resolution behavior of the reflector runtime. */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  Config,
  DEFAULT_CONSECUTIVE_FAILURE_TURNS,
  DEFAULT_MAX_READ_CHARS,
  DEFAULT_REPEAT_REMINDER_COUNT,
  DEFAULT_REPEAT_TOOL_CALL_COUNT,
  inject,
  REFLECTOR_PRESET_ID,
  REFLECTOR_SETTINGS_NAMESPACE,
  resolveAgentOptions,
} from '../src/index.ts'

describe('reflector configuration', () => {
  it('defaults enabled to false and leaves provider/model optional', () => {
    expect(Config({}).enabled).toBe(false)
    expect(Config({ enabled: true }).enabled).toBe(true)
    expect(Config({ provider: 'p', model: 'm' })).toMatchObject({ provider: 'p', model: 'm' })
  })

  it('defaults the read budget and every signal threshold', () => {
    const config = Config({ enabled: true })
    expect(config.maxReadChars).toBe(DEFAULT_MAX_READ_CHARS)
    expect(config.consecutiveFailureTurns).toBe(DEFAULT_CONSECUTIVE_FAILURE_TURNS)
    expect(config.repeatReminderCount).toBe(DEFAULT_REPEAT_REMINDER_COUNT)
    expect(config.repeatToolCallCount).toBe(DEFAULT_REPEAT_TOOL_CALL_COUNT)
  })

  it('rejects a repeat-call threshold below two', () => {
    expect(() => Config({ repeatToolCallCount: 1 })).toThrow()
  })

  it('names the shipped preset and declares the exact Host runtime service set', () => {
    expect(REFLECTOR_PRESET_ID).toBe('session-reflector')
    expect(REFLECTOR_SETTINGS_NAMESPACE).toBe('session-reflector')
    expect(inject).toEqual(['agents', 'sessions', 'settings', 'sessionPersistence', 'agentPresets'])
  })
})

describe('resolveAgentOptions', () => {
  it('prefers explicit config, then the default model, and rejects incomplete routing', () => {
    const ctx = new Context()
    expect(() => resolveAgentOptions(ctx, {})).toThrow('no complete model route')
    expect(() => resolveAgentOptions(ctx, { provider: 'explicit' })).toThrow('must be configured together')
    expect(() => resolveAgentOptions(ctx, { model: 'explicit-m' })).toThrow('must be configured together')
    expect(resolveAgentOptions(ctx, { provider: 'explicit', model: 'explicit-m' }))
      .toEqual({ provider: 'explicit', model: 'explicit-m' })

    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'default', model: 'default-m' }),
    })
    expect(resolveAgentOptions(ctx, {})).toEqual({ provider: 'default', model: 'default-m' })
    expect(() => resolveAgentOptions(ctx, { provider: 'explicit' })).toThrow('must be configured together')
    expect(resolveAgentOptions(ctx, { provider: 'explicit', model: 'explicit-m' }))
      .toEqual({ provider: 'explicit', model: 'explicit-m' })
  })
})
