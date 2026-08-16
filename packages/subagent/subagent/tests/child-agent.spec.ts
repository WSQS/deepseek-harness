/**
 * Resolved child `AgentOptions` and the delegation-boundary route check: a
 * child inherits the parent's effective route (logged `request/header` first,
 * then the seeded options), `maxTokens` only from the seeded options, and an
 * unserved resolved provider fails loud before a child exists.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import LlmRuntime, { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import {
  assertChildRouteServed,
  effectiveParentRoute,
  resolveChildAgentOptions,
  SubagentError,
} from '../src/index.ts'

/** Minimal served-route stub: only provider metadata is exercised. */
class StubAdapter extends LlmAdapter {
  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {}
}

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

/** Boot a context with an optional `llm` registry and a parent-shaped Agent over a real session. */
async function parentAgent(options: {
  providers?: string[]
  withLlm?: boolean
  options?: AgentOptions
  header?: { provider: string; model: string; maxTokens?: number }
}): Promise<Agent> {
  const ctx = new Context()
  contexts.push(ctx)
  if (options.withLlm !== false) {
    await ctx.plugin(LlmRuntime)
    if (options.providers !== undefined && options.providers.length > 0) {
      ctx.llm.registerAdapter(options.providers, new StubAdapter())
    }
  }
  await ctx.plugin(SessionStore)
  const session: Session = ctx.sessions.create(SessionId('parent'))
  if (options.header !== undefined) {
    session.append('request/header', {
      header: { config: options.header },
      reason: 'initial',
    })
  }
  return {
    id: SessionId('parent'),
    ctx,
    session,
    options: options.options ?? {},
  } as unknown as Agent
}

describe('effectiveParentRoute', () => {
  it('prefers the logged request header over the seeded options snapshot', async () => {
    const parent = await parentAgent({
      options: { provider: 'openai', model: 'gpt-4o' },
      header: { provider: 'deepseek-official', model: 'deepseek-chat' },
    })
    expect(effectiveParentRoute(parent)).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })
  })

  it('falls back to the seeded options when no header is logged', async () => {
    const parent = await parentAgent({ options: { provider: 'openai', model: 'gpt-4o' } })
    expect(effectiveParentRoute(parent)).toEqual({ provider: 'openai', model: 'gpt-4o' })
  })
})

describe('resolveChildAgentOptions', () => {
  it('AC-1 inherits the effective route rather than the seeded snapshot', async () => {
    const parent = await parentAgent({
      providers: ['deepseek-official'],
      options: { provider: 'openai', model: 'gpt-4o' },
      header: { provider: 'deepseek-official', model: 'deepseek-chat' },
    })
    expect(resolveChildAgentOptions(parent, undefined, 0)).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      subagentDepth: 0,
    })
  })

  it('AC-2 lets an explicit requested override win over the effective route', async () => {
    const parent = await parentAgent({
      providers: ['acme'],
      options: { provider: 'openai', model: 'gpt-4o' },
      header: { provider: 'deepseek-official', model: 'deepseek-chat' },
    })
    expect(resolveChildAgentOptions(parent, { provider: 'acme', model: 'm' }, 0)).toEqual({
      provider: 'acme',
      model: 'm',
      subagentDepth: 0,
    })
  })

  it('AC-3 falls back to the seeded options when no header is logged', async () => {
    const parent = await parentAgent({
      providers: ['openai'],
      options: { provider: 'openai', model: 'gpt-4o' },
    })
    expect(resolveChildAgentOptions(parent, undefined, 0)).toEqual({
      provider: 'openai',
      model: 'gpt-4o',
      subagentDepth: 0,
    })
  })

  it('AC-4 takes maxTokens only from the seeded options, never the logged header', async () => {
    const parent = await parentAgent({
      providers: ['deepseek-official'],
      options: { provider: 'deepseek-official', model: 'deepseek-chat', maxTokens: 4096 },
      header: { provider: 'deepseek-official', model: 'deepseek-chat', maxTokens: 128_000 },
    })
    expect(resolveChildAgentOptions(parent, undefined, 0)).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      maxTokens: 4096,
      subagentDepth: 0,
    })
  })

  it('AC-6 rejects an unserved provider with provider, model, and the registered list', async () => {
    const parent = await parentAgent({
      providers: ['mock'],
      options: { provider: 'openai', model: 'gpt-5.6-sol' },
    })
    let failure: unknown
    try {
      resolveChildAgentOptions(parent, undefined, 0)
    } catch (error: unknown) {
      failure = error
    }
    expect(failure).toBeInstanceOf(SubagentError)
    expect(failure).toMatchObject({ code: 'CHILD_ROUTE_UNSERVED' })
    expect(String(failure)).toContain('provider "openai"')
    expect(String(failure)).toContain('(model "gpt-5.6-sol")')
    expect(String(failure)).toContain('registered providers: mock')
    expect(String(failure)).toContain('register an adapter for "openai"')
  })

  it('AC-6 names (none) when no provider is registered at all', async () => {
    const parent = await parentAgent({
      options: { provider: 'openai' },
    })
    expect(() => resolveChildAgentOptions(parent, undefined, 0))
      .toThrow(/registered providers: \(none\)/)
  })

  it('AC-7 skips the route check when the llm registry is absent', async () => {
    const parent = await parentAgent({
      withLlm: false,
      options: { provider: 'openai', model: 'gpt-5.6-sol' },
    })
    expect(resolveChildAgentOptions(parent, undefined, 0)).toEqual({
      provider: 'openai',
      model: 'gpt-5.6-sol',
      subagentDepth: 0,
    })
  })

  it('AC-7 skips the route check when the resolved provider is undefined', async () => {
    const parent = await parentAgent({ withLlm: true })
    expect(resolveChildAgentOptions(parent, undefined, 0)).toEqual({ subagentDepth: 0 })
  })

  it('AC-12 resolves an already-registered provider unchanged', async () => {
    const parent = await parentAgent({
      providers: ['mock'],
      options: { provider: 'mock', model: 'mock' },
    })
    expect(resolveChildAgentOptions(parent, undefined, 0)).toEqual({
      provider: 'mock',
      model: 'mock',
      subagentDepth: 0,
    })
  })
})

describe('assertChildRouteServed', () => {
  it('throws only when an llm registry exists and lacks the provider', async () => {
    const served = await parentAgent({ providers: ['mock'], options: { provider: 'mock' } })
    expect(() => {
      assertChildRouteServed(served, { provider: 'mock', model: 'mock' })
    }).not.toThrow()

    const unserved = await parentAgent({ providers: ['mock'], options: { provider: 'other' } })
    expect(() => {
      assertChildRouteServed(unserved, { provider: 'other', model: 'm' })
    }).toThrow(/no adapter for it/)
  })
})
