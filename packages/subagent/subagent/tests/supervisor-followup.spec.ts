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
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import type { SupervisorFollowupCapability } from '../src/index.ts'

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
  const supervisorHandle = await ctx.agents.create({
    sessionId: SessionId('supervisor'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  return { ctx, parent, supervisor: supervisorHandle.agent, supervisorHandle }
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

function sendSupervisorFollowup(
  capability: SupervisorFollowupCapability,
  childId: SessionId,
  content: ReturnType<typeof message>,
  signal: AbortSignal = testSignal,
) {
  return capability.followup(childId, content, { signal })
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

interface TestChildLock {
  run<T>(childId: SessionId, operation: () => Promise<T>): Promise<T>
}

/** Access the package-private per-child FIFO lock for deterministic race tests. */
function childLock(ctx: Context): TestChildLock {
  return (ctx.subagents as unknown as {
    continuations: { locks: TestChildLock }
  }).continuations.locks
}

/** Hold one child's FIFO lock until the test releases its predecessor slot. */
function holdChildLock(ctx: Context, childId: SessionId) {
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const done = childLock(ctx).run(childId, async () => {
    entered.resolve(undefined)
    await release.promise
  })
  return { entered: entered.promise, release: () => { release.resolve(undefined) }, done }
}

/** Settlement notice senders the parent has received, in order. */
function settlementSenders(agent: Agent): SessionId[] {
  const logged = agent.session.events.flatMap(event => event.type === 'user/message' ? [event.data] : [])
  return [...logged, ...agent.inbox.nextStep, ...agent.inbox.nextTurn].flatMap(message =>
    message.source.kind === 'subagent-settled' ? [message.source.senderSessionId] : [])
}

describe('SubagentRuntime supervisor follow-up', () => {
  it('binds distinct capabilities only to an exact live Supervisor Agent', async () => {
    const { ctx, supervisor } = await setup([])
    const first = ctx.subagents.createSupervisorFollowup(supervisor)
    const second = ctx.subagents.createSupervisorFollowup(supervisor)
    expect(first).not.toBe(second)

    const stale = { id: supervisor.id } as Agent
    expect(() => ctx.subagents.createSupervisorFollowup(stale)).toThrow('exact live Agent')
  })

  it('rejects capability creation after manager-wide admission closes', async () => {
    const { ctx, supervisor } = await setup([])
    await drainManager(ctx)
    expect(() => ctx.subagents.createSupervisorFollowup(supervisor))
      .toThrow(expect.objectContaining({ code: 'DRAINING' }))
  })

  it('synchronously and idempotently revokes later deliveries', async () => {
    const { ctx, supervisor } = await setup([])
    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    capability.dispose()
    capability.dispose()
    await expect(sendSupervisorFollowup(capability, SessionId('missing'), message('revoked')))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('delivers with internally minted attribution and leaves settlement to the durable parent', async () => {
    const releaseFirst = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('first'), gate: releaseFirst.promise },
      { chunks: textResponse('second') },
      { chunks: textResponse('parent ack') },
    ])
    const { ctx, parent, supervisor } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const child = ctx.agents.get(started.childId)
    expect(child?.status).toBe('running')

    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    const admission = await sendSupervisorFollowup(capability, started.childId, message('supervisor command'))
    capability.dispose()
    expect(admission.commandId).toBeTypeOf('string')
    expect(admission.messageId).toBeTypeOf('string')
    expect(ctx.agents.get(started.childId)).toBe(child)

    releaseFirst.resolve(undefined)
    await waitNoActivation(ctx, started.childId)

    const loaded = await ctx.sessionPersistence.load(started.childId)
    expect(userTexts(loaded.events)).toEqual(['child task', 'supervisor command'])
    const commanded = loaded.events.flatMap(event => event.type === 'user/message'
      && event.data.source.kind === 'supervisor'
      ? [event.data]
      : [])[0]
    expect(commanded?.source).toEqual({
      kind: 'supervisor',
      form: 'relay',
      senderSessionId: supervisor.id,
      commandId: admission.commandId,
    })
    expect(commanded?.id).toBe(admission.messageId)

    await vi.waitFor(() => { expect(settlementSenders(parent)).toEqual([started.childId]) })
  })

  it('reports acceptance when capability revocation is reentrant from inbox publication', async () => {
    const releaseFirst = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('first'), gate: releaseFirst.promise },
      { chunks: textResponse('second') },
      { chunks: textResponse('parent ack') },
    ])
    const { ctx, parent, supervisor } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    ctx.on('agent/inbox/inserted', ({ agent, message: inserted }) => {
      if (agent.id === started.childId && inserted.source.kind === 'supervisor') capability.dispose()
    })

    const admission = await sendSupervisorFollowup(
      capability,
      started.childId,
      message('accepted before revocation'),
    )
    expect(admission.messageId).toBeTypeOf('string')
    releaseFirst.resolve(undefined)
    await waitNoActivation(ctx, started.childId)
    const loaded = await ctx.sessionPersistence.load(started.childId)
    expect(userTexts(loaded.events)).toContain('accepted before revocation')
  })

  it('rejects a capability after its exact Supervisor Agent is replaced under the same id', async () => {
    const releaseChild = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([{ chunks: textResponse('first'), gate: releaseChild.promise }])
    const { ctx, parent, supervisor, supervisorHandle } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const child = ctx.agents.get(started.childId)
    expect(child).toBeDefined()
    const capability = ctx.subagents.createSupervisorFollowup(supervisor)

    await supervisorHandle.dispose()
    const replacement = await ctx.agents.create({
      sessionId: supervisor.id,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await expect(sendSupervisorFollowup(capability, started.childId, message('stale command')))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(ctx.agents.get(started.childId)).toBe(child)
    releaseChild.resolve(undefined)
    await replacement.dispose()
  })

  it('rejects an absent or cold child', async () => {
    const { ctx, supervisor } = await setup([])
    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    await expect(sendSupervisorFollowup(capability, SessionId('missing'), message('nowhere')))
      .rejects.toMatchObject({ code: 'NOT_A_LIVE_CONTINUABLE' })
  })

  it('rejects a child whose Activation is closing', async () => {
    const { ctx, parent, supervisor } = await setup([textResponse('first')])
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    const child = await vi.waitFor(() => {
      const live = ctx.agents.get(started.childId)
      expect(live).toBeDefined()
      return live!
    })

    const manager = (ctx.subagents as unknown as {
      continuations: { activations: Map<SessionId, { disposal: Promise<void> | undefined }> }
    }).continuations
    manager.activations.get(started.childId)!.disposal = Promise.resolve()

    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    await expect(sendSupervisorFollowup(capability, started.childId, message('too late')))
      .rejects.toMatchObject({ code: 'ACTIVATION_CLOSING' })
    expect(ctx.agents.get(started.childId)).toBe(child)
  })

  it('rejects admission once the manager is draining', async () => {
    const { ctx, parent, supervisor } = await setup([textResponse('done')])
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    await waitNoActivation(ctx, started.childId)
    await drainManager(ctx)

    await expect(sendSupervisorFollowup(capability, started.childId, message('too late')))
      .rejects.toMatchObject({ code: 'DRAINING' })
  })

  it('settles on capability disposal while a predecessor still holds the child lock', async () => {
    const releaseFirst = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('first'), gate: releaseFirst.promise },
      { chunks: textResponse('parent ack') },
    ])
    const { ctx, parent, supervisor } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const held = holdChildLock(ctx, started.childId)
    await held.entered
    let predecessorDone = false
    void held.done.then(() => { predecessorDone = true })

    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    const pending = sendSupervisorFollowup(capability, started.childId, message('revoked command'))
    capability.dispose()
    await expect(pending).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(predecessorDone).toBe(false)

    const probe = childLock(ctx).run(started.childId, async () => 'probe completed')
    expect(userTexts(ctx.agents.get(started.childId)!.session.events)).not.toContain('revoked command')
    expect(ctx.agents.get(started.childId)!.inbox.nextTurn.some(item =>
      item.content.some(block => block.type === 'text' && block.text === 'revoked command'))).toBe(false)
    held.release()
    await expect(probe).resolves.toBe('probe completed')
    releaseFirst.resolve(undefined)
    await waitNoActivation(ctx, started.childId)
    const loaded = await ctx.sessionPersistence.load(started.childId)
    expect(userTexts(loaded.events)).not.toContain('revoked command')
  })

  it('rechecks manager draining when a queued child-lock operation reaches admission', async () => {
    const releaseFirst = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([{ chunks: textResponse('first'), gate: releaseFirst.promise }])
    const { ctx, parent, supervisor } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const held = holdChildLock(ctx, started.childId)
    await held.entered

    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    const pending = sendSupervisorFollowup(capability, started.childId, message('raced command'))
    const draining = drainManager(ctx)
    held.release()
    await expect(pending).rejects.toMatchObject({ code: 'DRAINING' })
    releaseFirst.resolve(undefined)
    await draining
  })

  it('settles on caller abort while a predecessor still holds the child lock', async () => {
    const releaseFirst = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('first'), gate: releaseFirst.promise },
      { chunks: textResponse('parent ack') },
    ])
    const { ctx, parent, supervisor } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const held = holdChildLock(ctx, started.childId)
    await held.entered
    let predecessorDone = false
    void held.done.then(() => { predecessorDone = true })

    const controller = new AbortController()
    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    const pending = sendSupervisorFollowup(
      capability,
      started.childId,
      message('caller-aborted command'),
      controller.signal,
    )
    const reason = new Error('caller stopped waiting')
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(predecessorDone).toBe(false)

    const probe = childLock(ctx).run(started.childId, async () => 'probe completed')
    held.release()
    await expect(probe).resolves.toBe('probe completed')
    releaseFirst.resolve(undefined)
    await waitNoActivation(ctx, started.childId)
    const loaded = await ctx.sessionPersistence.load(started.childId)
    expect(userTexts(loaded.events)).not.toContain('caller-aborted command')
  })

  it('leaves a pre-aborted call as a harmless FIFO slot', async () => {
    const releaseFirst = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('first'), gate: releaseFirst.promise },
      { chunks: textResponse('parent ack') },
    ])
    const { ctx, parent, supervisor } = await setupWith(adapter)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const held = holdChildLock(ctx, started.childId)
    await held.entered

    const controller = new AbortController()
    const reason = 'already aborted'
    controller.abort(reason)
    const capability = ctx.subagents.createSupervisorFollowup(supervisor)
    const pending = sendSupervisorFollowup(
      capability,
      started.childId,
      message('pre-aborted command'),
      controller.signal,
    )
    await expect(pending).rejects.toMatchObject({
      message: 'Supervisor follow-up aborted',
      cause: reason,
    })

    const probe = childLock(ctx).run(started.childId, async () => 'probe completed')
    held.release()
    await expect(probe).resolves.toBe('probe completed')
    releaseFirst.resolve(undefined)
    await waitNoActivation(ctx, started.childId)
    const loaded = await ctx.sessionPersistence.load(started.childId)
    expect(userTexts(loaded.events)).not.toContain('pre-aborted command')
  })
})
