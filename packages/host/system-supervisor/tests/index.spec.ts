/** Pure configuration and model-resolution behavior of the supervisor runtime. */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  Config,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_PENDING_RECORDS,
  DEFAULT_MIN_DELIVERY_INTERVAL_MS,
  inject,
  resolveAgentOptions,
  SUPERVISOR_PRESET_ID,
} from '../src/index.ts'

describe('supervisor configuration', () => {
  it('defaults enabled to false and leaves provider/model optional', () => {
    expect(Config({}).enabled).toBe(false)
    expect(Config({ enabled: true }).enabled).toBe(true)
    expect(Config({ provider: 'p', model: 'm' })).toMatchObject({ provider: 'p', model: 'm' })
  })

  it('defaults the relay backlog, delivery bound, and rate limit', () => {
    const config = Config({ enabled: true })
    expect(config.maxBatchSize).toBe(DEFAULT_MAX_BATCH_SIZE)
    expect(config.maxPendingRecords).toBe(DEFAULT_MAX_PENDING_RECORDS)
    expect(config.minDeliveryIntervalMs).toBe(DEFAULT_MIN_DELIVERY_INTERVAL_MS)
  })

  it('names the shipped preset and requires the preset roster plus subagent admission', () => {
    expect(SUPERVISOR_PRESET_ID).toBe('system-supervisor')
    expect(inject).toContain('agentPresets')
    expect(inject).toContain('subagents')
  })
})

describe('resolveAgentOptions', () => {
  it('prefers explicit config, then the default model, then an empty route', () => {
    const ctx = new Context()
    expect(resolveAgentOptions(ctx, {})).toEqual({})
    expect(resolveAgentOptions(ctx, { provider: 'explicit', model: 'explicit-m' }))
      .toEqual({ provider: 'explicit', model: 'explicit-m' })
    // A partial route (provider without model) is not a complete explicit route.
    expect(resolveAgentOptions(ctx, { provider: 'explicit' })).toEqual({})

    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'default', model: 'default-m' }),
    })
    expect(resolveAgentOptions(ctx, {})).toEqual({ provider: 'default', model: 'default-m' })
    expect(resolveAgentOptions(ctx, { provider: 'explicit' })).toEqual({ provider: 'default', model: 'default-m' })
    expect(resolveAgentOptions(ctx, { provider: 'explicit', model: 'explicit-m' }))
      .toEqual({ provider: 'explicit', model: 'explicit-m' })
  })
})
