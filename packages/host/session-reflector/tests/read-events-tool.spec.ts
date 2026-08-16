/** Model-facing read-events tool: authorization, self-exclusion, and fold execution. */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { REFLECTOR_READ_EVENTS_TOOL, registerReadEventsTool } from '../src/read-events-tool.ts'

const testToolSignal = new AbortController().signal
const activeReflector = (): boolean => true
const REFLECTOR_ID = SessionId('reflector')

const thresholds = { consecutiveFailureTurns: 2, repeatReminderCount: 2, repeatToolCallCount: 2 }

let ctx: Context
afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined as never
})

async function mount(): Promise<Context> {
  const context = new Context()
  await mountAgentLoopTestDependencies(context)
  ctx = context
  return context
}

/** Register one exact manually owned Agent for read-tool authorization. */
function registerReflector(context: Context): Agent {
  const agent = { id: REFLECTOR_ID, session: { id: REFLECTOR_ID } } as unknown as Agent
  context.agents.register(agent)
  return agent
}

/** Execute the read tool once with optional agent identity and arguments. */
async function execute(args: Record<string, unknown>, agent?: Agent) {
  return ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId('read-call'),
    name: REFLECTOR_READ_EVENTS_TOOL,
    arguments: args,
    ...agent === undefined ? {} : { agent },
  })
}

/** First text block of an execution result, for assertions. */
function resultText(result: Awaited<ReturnType<typeof execute>>): string {
  const block = result.content[0]
  return block?.type === 'text' ? block.text : ''
}

describe('reflector_read_events', () => {
  it('registers the Host-injected read tool schema', async () => {
    const context = await mount()
    registerReadEventsTool(context, context, REFLECTOR_ID, activeReflector, 100, thresholds)

    const schemas = context.tools.schemas().filter(schema => schema.name === REFLECTOR_READ_EVENTS_TOOL)
    expect(schemas).toHaveLength(1)
    expect(schemas[0]?.description).toContain('reasoning blocks')
    expect(context.tools.get(REFLECTOR_READ_EVENTS_TOOL)?.isConcurrencySafe?.({ session_id: 'x' })).toBe(true)
  })

  it('fails closed without the exact live reflector Agent', async () => {
    const context = await mount()
    registerReadEventsTool(context, context, REFLECTOR_ID, activeReflector, 100, thresholds)

    const missing = await execute({ session_id: 'target' })
    expect(missing.isError).toBe(true)
    expect(resultText(missing)).toContain('only available to the exact live reflector Agent')

    const different = await execute({ session_id: 'target' }, { id: SessionId('other'), session: { id: SessionId('other') } } as unknown as Agent)
    expect(different.isError).toBe(true)

    registerReflector(context)
    const impostor = { id: REFLECTOR_ID, session: { id: REFLECTOR_ID } } as unknown as Agent
    expect((await execute({ session_id: 'target' }, impostor)).isError).toBe(true)
  })

  it('fails closed after the reflector runtime closes', async () => {
    const context = await mount()
    registerReadEventsTool(context, context, REFLECTOR_ID, () => false, 100, thresholds)
    const reflector = registerReflector(context)
    expect((await execute({ session_id: 'target' }, reflector)).isError).toBe(true)
  })

  it('rejects reading the Reflector Session itself', async () => {
    const context = await mount()
    registerReadEventsTool(context, context, REFLECTOR_ID, activeReflector, 100, thresholds)
    const reflector = registerReflector(context)
    const result = await execute({ session_id: REFLECTOR_ID }, reflector)
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('cannot read the Reflector Session itself')
  })

  it('fails closed when the session-query service is not mounted', async () => {
    const context = await mount()
    registerReadEventsTool(context, context, REFLECTOR_ID, activeReflector, 100, thresholds)
    const reflector = registerReflector(context)
    const result = await execute({ session_id: 'target' }, reflector)
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('session-query service is not mounted')
  })

  it('folds the target snapshot with privacy filtering and no write-back', async () => {
    const context = await mount()
    const target = context.sessions.create(SessionId('target'))
    target.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'visible request' },
        { type: 'reasoning', text: 'private reasoning' },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const readSession = async () => ({ session: target.header, events: target.events })
    context.provide('sessionQuery', { readSession })
    registerReadEventsTool(context, context, REFLECTOR_ID, activeReflector, 100, thresholds)
    const reflector = registerReflector(context)

    const result = await execute({ session_id: 'target', range: 'full' }, reflector)

    expect(result.isError).toBe(false)
    const value = result.value as { mainSessionId: string; totalEvents: number; events: Array<{ excerpt: string; label: string }> }
    expect(value.mainSessionId).toBe('target')
    expect(value.totalEvents).toBe(1)
    const text = value.events.map(event => `${event.label}\n${event.excerpt}`).join('\n')
    expect(text).toContain('visible request')
    expect(text).not.toContain('private reasoning')
    expect(target.events).toHaveLength(1)
  })

  it('validates the range-specific arguments', async () => {
    const context = await mount()
    const target = context.sessions.create(SessionId('target'))
    target.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    context.provide('sessionQuery', { readSession: async () => ({ session: target.header, events: target.events }) })
    registerReadEventsTool(context, context, REFLECTOR_ID, activeReflector, 100, thresholds)
    const reflector = registerReflector(context)

    expect((await execute({ session_id: 'target' }, reflector)).isError).toBe(true)
    expect((await execute({ session_id: 'target', range: 'seq_range', from_seq: 5, to_seq: 2 }, reflector)).isError).toBe(true)
    expect((await execute({ session_id: 'target', range: 'full', max_chars: 500 }, reflector)).isError).toBe(true)
    expect((await execute({ session_id: 'target', range: 'full', max_chars: 0 }, reflector)).isError).toBe(true)
  })

  it('serves concurrent reads independently', async () => {
    const context = await mount()
    const target = context.sessions.create(SessionId('target'))
    target.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'concurrent' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    let reads = 0
    context.provide('sessionQuery', {
      readSession: async () => {
        reads += 1
        return { session: target.header, events: target.events }
      },
    })
    registerReadEventsTool(context, context, REFLECTOR_ID, activeReflector, 100, thresholds)
    const reflector = registerReflector(context)

    const [left, right] = await Promise.all([
      execute({ session_id: 'target', range: 'full' }, reflector),
      execute({ session_id: 'target', range: 'full' }, reflector),
    ])
    expect(left.isError).toBe(false)
    expect(right.isError).toBe(false)
    expect(reads).toBe(2)
  })

  it('completes a read that was admitted before the runtime closes', async () => {
    const context = await mount()
    const target = context.sessions.create(SessionId('target'))
    target.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'in flight' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    let active = true
    let release = (): void => {}
    const readGate = new Promise<void>((resolve) => { release = resolve })
    let markEntered = (): void => {}
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    context.provide('sessionQuery', {
      readSession: async () => {
        markEntered()
        await readGate
        return { session: target.header, events: target.events }
      },
    })
    registerReadEventsTool(context, context, REFLECTOR_ID, () => active, 100, thresholds)
    const reflector = registerReflector(context)

    const pending = execute({ session_id: 'target', range: 'full' }, reflector)
    await entered
    active = false
    release()
    const result = await pending
    expect(result.isError).toBe(false)
  })
})
