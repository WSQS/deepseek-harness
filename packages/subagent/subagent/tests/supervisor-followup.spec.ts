import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import type { CallId as CallIdType, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CallId, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import type { SupervisorAuthority } from '../src/index.ts'

type Script = ConstructorParameters<typeof MockAdapter>[0]

/** One scripted response that may wait on a caller-released gate before streaming. */
interface GatedEntry {
  chunks: StreamChunk[]
  gate?: Promise<undefined>
}

/** Adapter whose entries can hold a model call open until the test releases it. */
class GatedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private script: GatedEntry[]) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (!entry) throw new Error('GatedAdapter: script exhausted')
    if (entry.gate) await entry.gate
    for (const chunk of entry.chunks) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** Boot the full continuable stack: loop, persistence, providers, and subagents. */
async function setupWith(adapter: LlmAdapter) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-supervisor-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
  return { ctx, parent }
}

async function setup(script: Script) {
  const adapter = new MockAdapter(script)
  const booted = await setupWith(adapter)
  return { ...booted, adapter }
}

const testSignal = new AbortController().signal

function startSpec(parent: Agent, signal: AbortSignal = testSignal) {
  return {
    provider: 'spawn',
    label: 'child task',
    request: { prompt: [{ type: 'text' as const, text: 'child task' }], parent },
    signal,
  }
}

function message(text: string) {
  return [{ type: 'text' as const, text }]
}

/** Caller-supplied user message texts in log order (runtime-context snapshots excluded). */
function userTexts(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => event.type === 'user/message' && event.data.source.kind !== 'plugin'
    ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
    : [])
}

function supervisorSource(senderSessionId: SessionId, commandId: CallIdType) {
  return { kind: 'supervisor' as const, form: 'relay' as const, senderSessionId, commandId }
}

function followupSupervisor(
  ctx: Context,
  authority: SupervisorAuthority,
  childId: SessionId,
  content: ReturnType<typeof message>,
  signal: AbortSignal = testSignal,
  commandId = CallId('cmd-1'),
) {
  return ctx.subagents.followupSupervisor(authority, childId, content, {
    source: supervisorSource(SessionId('supervisor'), commandId),
    signal,
  })
}

/** Wait until a child's Activation is gone, i.e. its handle finished disposal. */
async function waitNoActivation(ctx: Context, childId: SessionId): Promise<void> {
  await vi.waitFor(() => {
    expect(ctx.agents.get(childId)).toBeUndefined()
  }, { timeout: 5_000 })
}

/** Exercise manager-wide teardown through the package-private owner. */
function drainManager(ctx: Context): Promise<void> {
  const manager = (ctx.subagents as unknown as {
    continuations?: { drain(): Promise<void> }
  }).continuations
  if (manager === undefined) throw new Error('expected a bound continuation manager')
  return manager.drain()
}

/** Settlement notice senders the parent has received, in order. */
function settlementSenders(agent: Agent): SessionId[] {
  const logged = agent.session.events.flatMap(event => event.type === 'user/message' ? [event.data] : [])
  return [...logged, ...agent.inbox.nextStep, ...agent.inbox.nextTurn].flatMap(message =>
    message.source.kind === 'subagent-settled' ? [message.source.senderSessionId] : [])
}

describe('SubagentRuntime supervisor follow-up', () => {
  it('mints distinct, unforgeable authority references', async () => {
    const { ctx } = await setup([])
    const first = ctx.subagents.mintSupervisorAuthority()
    const second = ctx.subagents.mintSupervisorAuthority()
    expect(first).not.toBe(second)
    expect(first).toBeTypeOf('object')
    expect(second).toBeTypeOf('object')
  })

  it('revokes an authority reference for later deliveries', async () => {
    const { ctx } = await setup([])
    const authority = ctx.subagents.mintSupervisorAuthority()
    ctx.subagents.revokeSupervisorAuthority(authority)
    await expect(followupSupervisor(ctx, authority, SessionId('missing'), message('revoked')))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('delivers to a live child under a minted authority, leaving settlement to the durable parent', async () => {
    const releaseFirst = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('first'), gate: releaseFirst.promise },
      { chunks: textResponse('second') },
      { chunks: textResponse('parent ack') },
    ])
    const { ctx, parent } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const child = ctx.agents.get(started.childId)
    expect(child?.status).toBe('running')

    const authority = ctx.subagents.mintSupervisorAuthority()
    const messageId = await followupSupervisor(ctx, authority, started.childId, message('supervisor command'))
    expect(messageId).toBeTypeOf('string')
    // Still the same Activation: the supervisor is not a parent and owns nothing.
    expect(ctx.agents.get(started.childId)).toBe(child)

    releaseFirst.resolve(undefined)
    await waitNoActivation(ctx, started.childId)

    const loaded = await ctx.sessionPersistence.load(started.childId)
    expect(userTexts(loaded.events)).toEqual(['child task', 'supervisor command'])

    // The supervisor command carried its own audit source into the child's log.
    const commanded = loaded.events.flatMap(event => event.type === 'user/message'
      && event.data.source.kind === 'supervisor'
      ? [event.data]
      : [])[0]
    expect(commanded?.source).toEqual({
      kind: 'supervisor',
      form: 'relay',
      senderSessionId: SessionId('supervisor'),
      commandId: 'cmd-1',
    })

    // Settlement still resolves to the durable parent, not the supervisor.
    await vi.waitFor(() => { expect(settlementSenders(parent)).toEqual([started.childId]) })
  })

  it('rejects a forged or foreign authority', async () => {
    const { ctx, parent } = await setup([textResponse('first')])
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    const child = await vi.waitFor(() => {
      const live = ctx.agents.get(started.childId)
      expect(live).toBeDefined()
      return live!
    })

    // A forged object carrying no minted reference is rejected before admission.
    await expect(followupSupervisor(ctx, {} as SupervisorAuthority, started.childId, message('forged')))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // A foreign authority minted by another runtime is a different reference.
    const other = await setup([])
    const foreign = other.ctx.subagents.mintSupervisorAuthority()
    await expect(followupSupervisor(ctx, foreign, started.childId, message('foreign')))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // The rejected deliveries never reached the child.
    expect(ctx.agents.get(started.childId)).toBe(child)
  })

  it('rejects an absent or cold child', async () => {
    const { ctx } = await setup([])
    const authority = ctx.subagents.mintSupervisorAuthority()
    await expect(followupSupervisor(ctx, authority, SessionId('missing'), message('nowhere')))
      .rejects.toMatchObject({ code: 'NOT_A_LIVE_CONTINUABLE' })
  })

  it('rejects a non-supervisor command source before admission', async () => {
    const { ctx, parent } = await setup([textResponse('first')])
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeDefined() })

    const authority = ctx.subagents.mintSupervisorAuthority()
    await expect(ctx.subagents.followupSupervisor(authority, started.childId, message('wrong source'), {
      source: { kind: 'user' },
      signal: testSignal,
    })).rejects.toMatchObject({ code: 'INVALID_SOURCE' })
  })

  it('rejects a child whose Activation is closing', async () => {
    const { ctx, parent } = await setup([textResponse('first')])
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    const child = await vi.waitFor(() => {
      const live = ctx.agents.get(started.childId)
      expect(live).toBeDefined()
      return live!
    })

    // Begin disposal directly so the resident-but-closing window is observable.
    const manager = (ctx.subagents as unknown as {
      continuations: { activations: Map<SessionId, { disposal: Promise<void> | undefined }> }
    }).continuations
    manager.activations.get(started.childId)!.disposal = Promise.resolve()

    const authority = ctx.subagents.mintSupervisorAuthority()
    await expect(followupSupervisor(ctx, authority, started.childId, message('too late')))
      .rejects.toMatchObject({ code: 'ACTIVATION_CLOSING' })
    expect(ctx.agents.get(started.childId)).toBe(child)
  })

  it('rejects admission once the manager is draining', async () => {
    const { ctx, parent } = await setup([textResponse('done')])
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await waitNoActivation(ctx, started.childId)
    await drainManager(ctx)

    const authority = ctx.subagents.mintSupervisorAuthority()
    await expect(followupSupervisor(ctx, authority, started.childId, message('too late')))
      .rejects.toMatchObject({ code: 'DRAINING' })
  })

  it('rejects when draining begins after the follow-up is queued on the child lock', async () => {
    const releaseFirst = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([{ chunks: textResponse('first'), gate: releaseFirst.promise }])
    const { ctx, parent } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    const authority = ctx.subagents.mintSupervisorAuthority()
    const pending = followupSupervisor(ctx, authority, started.childId, message('raced command'))
    // `drain()` closes admission synchronously before its first await, so this
    // flips the cutoff while the follow-up's child-lock critical section is
    // still queued — the in-lock re-check must reject it rather than admit.
    const draining = drainManager(ctx)
    await expect(pending).rejects.toMatchObject({ code: 'DRAINING' })
    releaseFirst.resolve(undefined)
    await draining
  })

  it('rejects an aborted signal before admission', async () => {
    const { ctx, parent } = await setup([textResponse('first')])
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    const child = await vi.waitFor(() => {
      const live = ctx.agents.get(started.childId)
      expect(live).toBeDefined()
      return live!
    })

    const controller = new AbortController()
    controller.abort()
    const authority = ctx.subagents.mintSupervisorAuthority()
    await expect(followupSupervisor(ctx, authority, started.childId, message('aborted'), controller.signal))
      .rejects.toThrow()
    expect(ctx.agents.get(started.childId)).toBe(child)
  })
})
