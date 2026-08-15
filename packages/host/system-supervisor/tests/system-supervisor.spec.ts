/** End-to-end behavior of the Host system supervisor over a real agent loop. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import FileSettingsProvider from '@deepseek-ai/dsh-settings-file'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { SUPERVISOR_SEND_MESSAGE_TOOL } from '../src/command-tool.ts'
import { SUPERVISOR_LIST_SESSIONS_TOOL } from '../src/directory-tool.ts'
import { observationContentText } from '../src/observation.ts'
import * as SystemSupervisor from '../src/index.ts'

interface Bench {
  ctx: Context
  adapter: MockAdapter
  persistenceRoot: string
  settingsPath: string
  pluginFiber: Fiber | undefined
  pluginTask: (Fiber & PromiseLike<Fiber>) | undefined
  mountedPresets: string[]
}

const benches: Bench[] = []
let dshHome: string | undefined
let originalHome: string | undefined

beforeAll(() => {
  dshHome = mkdtempSync(join(tmpdir(), 'dsh-supervisor-home-'))
  originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
})

afterEach(async () => {
  for (const bench of benches.splice(0).reverse()) {
    await bench.ctx.fiber.dispose()
    rmSync(bench.persistenceRoot, { recursive: true, force: true })
  }
})

afterAll(() => {
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
  if (dshHome !== undefined) rmSync(dshHome, { recursive: true, force: true })
})

/** Mount the host plane for a supervisor test; `enable` false mounts nothing. */
async function setup(
  enable: Partial<SystemSupervisor.Config> | false,
  reuse?: { persistenceRoot: string; settingsPath: string },
  presetMount?: () => Promise<void>,
  deferPlugin = false,
  route: 'mock' | 'provider-only' | 'none' = 'mock',
  beforePlugin?: (ctx: Context) => Promise<void> | void,
  adapterScript: ConstructorParameters<typeof MockAdapter>[0] = [
    textResponse('ack'),
    textResponse('ack'),
    textResponse('ack'),
    textResponse('ack'),
  ],
): Promise<Bench> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const persistenceRoot = reuse?.persistenceRoot ?? mkdtempSync(join(tmpdir(), 'dsh-supervisor-'))
  const settingsPath = reuse?.settingsPath ?? join(persistenceRoot, 'settings.yaml')
  await ctx.plugin(FileSettingsProvider, { path: settingsPath, watch: false })
  await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  const adapter = new MockAdapter(adapterScript)
  ctx.llm.registerAdapter(['mock'], adapter)
  // The preset roster is mocked: this package owns the runtime, while the
  // shipped preset itself is composed under the real Web roster elsewhere.
  const mountedPresets: string[] = []
  ctx.provide('agentPresets', {
    mount: async (_agentCtx: Context, id: string): Promise<void> => {
      mountedPresets.push(id)
      await presetMount?.()
    },
    composedPreset: () => SystemSupervisor.SUPERVISOR_PRESET_ID,
    composeFrom: () => SystemSupervisor.SUPERVISOR_PRESET_ID,
  })
  let pluginFiber: Fiber | undefined
  let pluginTask: (Fiber & PromiseLike<Fiber>) | undefined
  const routeConfig = route === 'mock'
    ? { provider: 'mock', model: 'mock' }
    : route === 'provider-only' ? { provider: 'mock' } : {}
  await beforePlugin?.(ctx)
  const pending = enable === false
    ? ctx.plugin(SystemSupervisor, { enabled: false })
    : ctx.plugin(SystemSupervisor, {
      enabled: true,
      maxBatchSize: 1,
      ...routeConfig,
      ...enable,
    })
  if (deferPlugin) pluginTask = pending
  else pluginFiber = await pending
  const bench: Bench = { ctx, adapter, persistenceRoot, settingsPath, pluginFiber, pluginTask, mountedPresets }
  benches.push(bench)
  return bench
}

/** Close continuation admission before mounting the Supervisor runtime. */
async function drainContinuations(ctx: Context): Promise<void> {
  const manager = (ctx.subagents as unknown as {
    continuations?: { drain(): Promise<void> }
  }).continuations
  if (manager === undefined) throw new Error('expected a bound continuation manager')
  await manager.drain()
}

/** Register a fresh-child provider for scoped descendant teardown tests. */
function registerContinuableTestProvider(ctx: Context): () => void {
  return ctx.subagents.registerProvider({
    name: 'supervisor-test',
    capabilities: { outputSchema: true, depthLimit: true, toolFilter: true, persona: true },
    inheritsParentContext: false,
    start: () => Promise.reject(new Error('Supervisor test provider is continuable-only')),
    prepareContinuable: () => Promise.resolve({}),
  })
}

/** The one live supervisor agent, or undefined. */
async function supervisor(bench: Bench) {
  return await vi.waitFor(() => {
    const [agent] = bench.ctx.agents.list()
    if (agent === undefined) throw new Error('no supervisor agent yet')
    return agent
  })
}

/** Restart over a settings id redirected to one deliberately supplied persisted header. */
async function redirectedIdentity(meta: {
  cwd?: string
  parentSession?: SessionId
  seedLength?: number
  origin?: 'subagent'
  delegationDepth?: number
  agentPreset?: string
}): Promise<Bench> {
  const first = await setup(false)
  const redirectedId = SessionId('00000000-0000-4000-8000-000000000001')
  const redirected = await first.ctx.agents.create({
    sessionId: redirectedId,
    meta,
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  redirected.agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'persist redirected identity fixture' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  await first.ctx.sessions.flush(redirected.agent.session)
  await redirected.dispose()
  const reuse = { persistenceRoot: first.persistenceRoot, settingsPath: first.settingsPath }
  await first.ctx.fiber.dispose()
  benches.splice(benches.indexOf(first), 1)
  writeFileSync(first.settingsPath, `system-supervisor:\n  sessionId: ${redirectedId}\n`)
  return setup({}, reuse, undefined, true)
}

describe('system supervisor', () => {
  it('exports a function-plugin namespace with no default export', () => {
    expect('default' in SystemSupervisor).toBe(false)
  })

  it('does nothing when disabled', async () => {
    const bench = await setup(false)
    expect(bench.ctx.agents.list()).toHaveLength(0)
    const other = bench.ctx.sessions.create(SessionId('other'))
    other.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    expect(bench.adapter.requests).toHaveLength(0)
  })

  it.each([
    ['provider-only', 'provider and model must be configured together'],
    ['none', 'no complete model route is configured'],
  ] as const)('fails enabled plugin startup for an unusable model route', async (route, message) => {
    const bench = await setup({}, undefined, undefined, true, route)
    await expect(Promise.resolve(bench.pluginTask!)).rejects.toThrow(message)
    expect(bench.mountedPresets).toEqual([])
    expect(bench.ctx.agents.list()).toHaveLength(0)
  })

  it('reports both startup and runtime rollback failures', async () => {
    const disposeSpy = vi.spyOn(SystemSupervisor.ObservationRelay.prototype, 'dispose')
      .mockImplementationOnce(() => { throw new Error('synthetic runtime rollback failure') })
    const bench = await setup({}, undefined, undefined, true, 'provider-only')
    try {
      await expect(Promise.resolve(bench.pluginTask!)).rejects
        .toThrow('system-supervisor startup failed and its rollback also failed')
    } finally {
      disposeSpy.mockRestore()
    }
  })

  it('rolls back the Supervisor handle when exact-Agent capability binding fails', async () => {
    const bench = await setup({}, undefined, undefined, true, 'mock', drainContinuations)
    await expect(Promise.resolve(bench.pluginTask!)).rejects
      .toThrow(expect.objectContaining({ code: 'DRAINING' }))
    expect(bench.ctx.agents.list()).toHaveLength(0)
  })

  it('rejects and releases a factory handle that bypasses Agent publication', async () => {
    const disposeHandle = vi.fn(async () => {})
    let restoreCreate: () => void = () => {}
    const bench = await setup({}, undefined, undefined, true, 'mock', (ctx) => {
      const spy = vi.spyOn(ctx.agents, 'create').mockResolvedValue({
        agent: { id: SessionId('unpublished-supervisor') } as never,
        dispose: disposeHandle,
      })
      restoreCreate = () => { spy.mockRestore() }
    })
    try {
      await expect(Promise.resolve(bench.pluginTask!)).rejects
        .toThrow('published Agent was not captured with its follow-up capability')
      expect(disposeHandle).toHaveBeenCalledTimes(1)
    } finally {
      restoreCreate()
    }
  })

  it('creates one dedicated idle supervisor composed from the shipped preset, without starting a turn', async () => {
    const bench = await setup({})
    const agent = await supervisor(bench)
    expect(bench.ctx.agents.list()).toHaveLength(1)
    expect(agent.status).toBe('idle')
    expect(agent.session.header.agentPreset).toBe('system-supervisor')
    expect(bench.mountedPresets).toEqual(['system-supervisor'])
    expect(agent.session.header.cwd).toBe(join(dshHome ?? '', 'workspaces', 'system-supervisor'))
    expect(agent.session.events.some(event => event.type === 'turn/start')).toBe(false)
    expect(agent.session.events.some(event => event.type === 'subagent/manager-mode' || event.type.startsWith('supervisor/'))).toBe(false)
    expect(bench.adapter.requests).toHaveLength(0)
  })

  it.each([
    ['an ordinary preset', () => ({
      cwd: join(dshHome ?? '', 'workspaces', 'system-supervisor'),
      agentPreset: 'standard',
    })],
    ['another workspace', () => ({
      cwd: join(dshHome ?? '', 'workspaces', 'ordinary'),
      agentPreset: 'system-supervisor',
    })],
    ['fork or subagent lineage', () => ({
      cwd: join(dshHome ?? '', 'workspaces', 'system-supervisor'),
      parentSession: SessionId('parent'),
      seedLength: 0,
      origin: 'subagent' as const,
      delegationDepth: 1,
      agentPreset: 'system-supervisor',
    })],
  ])('rejects a persisted settings id redirected to %s', async (_name, meta) => {
    const bench = await redirectedIdentity(meta())
    await expect(Promise.resolve(bench.pluginTask!)).rejects.toThrow('does not identify the dedicated Supervisor Session')
    expect(bench.mountedPresets).toEqual([])
    expect(bench.ctx.agents.list()).toHaveLength(0)
  })

  it('injects the Host directory and command tools into the dedicated supervisor session only', async () => {
    const bench = await setup({})
    const agent = await supervisor(bench)
    expect(bench.ctx.tools.get(SUPERVISOR_LIST_SESSIONS_TOOL, agent)).toBeDefined()
    expect(bench.ctx.tools.get(SUPERVISOR_SEND_MESSAGE_TOOL, agent)).toBeDefined()
    expect(bench.ctx.tools.get(SUPERVISOR_LIST_SESSIONS_TOOL)).toBeUndefined()
    expect(bench.ctx.tools.get(SUPERVISOR_SEND_MESSAGE_TOOL)).toBeUndefined()
    expect(bench.ctx.tools.schemas().some(schema =>
      schema.name === SUPERVISOR_LIST_SESSIONS_TOOL || schema.name === SUPERVISOR_SEND_MESSAGE_TOOL)).toBe(false)
  })

  it('captures the root and binds command authority before agent/session-start', async () => {
    let targetHandle: AgentHandle | undefined
    let startupCommand: ReturnType<Context['tools']['execute']> | undefined
    let observedAtStartup = false
    await setup({}, undefined, undefined, false, 'mock', async (ctx) => {
      targetHandle = await ctx.agents.create({
        sessionId: SessionId('startup-target'),
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      const other = ctx.sessions.create(SessionId('startup-observed'))
      ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (agent.session.header.agentPreset === SystemSupervisor.SUPERVISOR_PRESET_ID
          && message.source.kind === 'supervisor-observation') {
          observedAtStartup = true
        }
      })
      ctx.on('agent/session-start', ({ agent }) => {
        if (agent.session.header.agentPreset !== SystemSupervisor.SUPERVISOR_PRESET_ID) return
        expect(ctx.agents.get(agent.id)).toBe(agent)
        startupCommand = ctx.tools.execute({
          signal: new AbortController().signal,
          callId: CallId('startup-command'),
          name: SUPERVISOR_SEND_MESSAGE_TOOL,
          arguments: {
            target_session_id: targetHandle!.agent.id,
            message: 'command from session-start',
          },
          agent,
        })
        other.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'observed during session-start' }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      })
    })
    try {
      expect(startupCommand).toBeDefined()
      await expect(startupCommand).resolves.toMatchObject({ isError: false })
      await vi.waitFor(() => { expect(observedAtStartup).toBe(true) })
    } finally {
      await targetHandle?.dispose()
    }
  })

  it('executes the command tool through the published exact-Agent capability', async () => {
    const bench = await setup({})
    const sup = await supervisor(bench)
    const target = await bench.ctx.agents.create({
      sessionId: SessionId('ordinary-target'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    try {
      const result = await bench.ctx.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('runtime-command'),
        name: SUPERVISOR_SEND_MESSAGE_TOOL,
        arguments: {
          target_session_id: target.agent.id,
          message: 'runtime command',
        },
        agent: sup,
      })
      expect(result.isError).toBe(false)
      const pending = target.agent.inbox.nextTurn.some(message => message.source.kind === 'supervisor')
      const claimed = target.agent.session.events.some(event =>
        event.type === 'user/message' && event.data.source.kind === 'supervisor')
      expect(pending || claimed).toBe(true)
    } finally {
      await target.dispose()
    }
  })

  it('observes an unrelated root session in another workspace and wakes the supervisor', async () => {
    const bench = await setup({})
    const sup = await supervisor(bench)
    const observed: UserMessage[] = []
    bench.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === sup && message.source.kind === 'supervisor-observation') observed.push(message)
    })

    const other = bench.ctx.sessions.create(SessionId('other'), { meta: { cwd: join(bench.persistenceRoot, 'other-workspace') } })
    other.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'work please' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

    await vi.waitFor(() => { expect(observed).toHaveLength(1) })
    expect(observed[0]?.source).toEqual({ kind: 'supervisor-observation', form: 'recall' })
    expect(observationContentText(observed[0]?.content ?? [])).toContain('[user other #')
  })

  it('never writes observed reasoning into the Supervisor Session or its provider request', async () => {
    const bench = await setup({})
    const sup = await supervisor(bench)
    const secret = 'PRIVATE_CROSS_SESSION_REASONING'
    const other = bench.ctx.sessions.create(SessionId('other'))
    other.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'visible cross-session request' },
        { type: 'reasoning', text: secret },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await vi.waitFor(() => { expect(bench.adapter.requests.length).toBeGreaterThanOrEqual(1) })
    const supervisorLog = JSON.stringify(sup.session.events)
    const providerMessages = JSON.stringify(bench.adapter.requests.at(-1)?.messages)
    expect(supervisorLog).toContain('visible cross-session request')
    expect(providerMessages).toContain('visible cross-session request')
    expect(supervisorLog).not.toContain(secret)
    expect(providerMessages).not.toContain(secret)
  })

  it('filters synthetic context and Team Manager mirrors and never re-observes its own output', async () => {
    const bench = await setup({})
    const sup = await supervisor(bench)
    const observed: UserMessage[] = []
    bench.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === sup && message.source.kind === 'supervisor-observation') observed.push(message)
    })

    const other = bench.ctx.sessions.create(SessionId('other'))
    other.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'context' }], source: { kind: 'plugin', plugin: 'x' } }), { surfaceOp: 'append' })
    other.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'mirrored' }],
      source: { kind: 'manager-observation', form: 'relay', senderSessionId: SessionId('worker'), targetSessionId: SessionId('manager'), observedKind: 'user' },
    }), { surfaceOp: 'append' })
    expect(observed).toHaveLength(0)

    other.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'direct' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    await vi.waitFor(() => { expect(observed).toHaveLength(1) })
    const count = observed.length
    // The supervisor produces its own assistant message; it must not be mirrored back.
    await vi.waitFor(() => { expect(bench.adapter.requests.length).toBeGreaterThanOrEqual(1) })
    expect(observed).toHaveLength(count)
  })

  it('batches up to the size bound in one message', async () => {
    const bench = await setup({ maxBatchSize: 3 })
    const sup = await supervisor(bench)
    const batches: UserMessage[] = []
    bench.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === sup && message.source.kind === 'supervisor-observation') batches.push(message)
    })

    const other = bench.ctx.sessions.create(SessionId('other'))
    for (let index = 0; index < 3; index += 1) {
      other.append('user/message', createUserMessage({ content: [{ type: 'text', text: `m${index}` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    }
    await vi.waitFor(() => { expect(batches).toHaveLength(1) })
    const text = (batches[0]?.content[0] as { text: string }).text
    expect(text).toContain('[System supervisor observation batch: 3 records]')
    expect(text).toContain('m0')
    expect(text).toContain('m2')
  })

  it('revokes the supervisor and stops observation when the plugin unloads', async () => {
    const bench = await setup({})
    const sup = await supervisor(bench)
    const observed: UserMessage[] = []
    bench.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === sup && message.source.kind === 'supervisor-observation') observed.push(message)
    })

    await bench.pluginFiber?.dispose()
    expect(bench.ctx.agents.list()).toHaveLength(0)

    const other = bench.ctx.sessions.create(SessionId('other'))
    other.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'after revoke' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    expect(observed).toHaveLength(0)
  })

  it('cancels the Supervisor and drains its continuable descendants before unloading', async () => {
    const bench = await setup({})
    const sup = await supervisor(bench)
    const removeProvider = registerContinuableTestProvider(bench.ctx)
    const teardownOrder: string[] = []
    const originalCancel = sup.cancel.bind(sup)
    const cancelSpy = vi.spyOn(sup, 'cancel').mockImplementation((cause, options) => {
      if (cause.kind === 'disposed') teardownOrder.push('cancel-root')
      originalCancel(cause, options)
    })
    const originalDrain = bench.ctx.subagents.drainContinuableDescendants.bind(bench.ctx.subagents)
    const drainSpy = vi.spyOn(bench.ctx.subagents, 'drainContinuableDescendants').mockImplementation((parents) => {
      teardownOrder.push('drain-descendants')
      return originalDrain(parents)
    })
    try {
      const started = await bench.ctx.subagents.startContinuable({
        provider: 'supervisor-test',
        label: 'Supervisor-owned child',
        request: {
          prompt: [{ type: 'text', text: 'remain live until owner teardown' }],
          parent: sup,
        },
        signal: new AbortController().signal,
      })
      expect(bench.ctx.agents.get(started.childId)).toBeDefined()

      await bench.pluginFiber?.dispose()

      expect(teardownOrder.slice(0, 2)).toEqual(['cancel-root', 'drain-descendants'])
      expect(bench.ctx.agents.get(sup.id)).toBeUndefined()
      expect(bench.ctx.agents.get(started.childId)).toBeUndefined()
    } finally {
      drainSpy.mockRestore()
      cancelSpy.mockRestore()
      removeProvider()
    }
  })

  it('recovers descendant cancellation after reentrant Session publication', async () => {
    const bench = await setup({}, undefined, undefined, false, 'mock', undefined, ['hang'])
    const sup = await supervisor(bench)
    const removeProvider = registerContinuableTestProvider(bench.ctx)
    let removeObserver: () => void = () => {}
    try {
      const started = await bench.ctx.subagents.startContinuable({
        provider: 'supervisor-test',
        label: 'reentrant cutoff child',
        request: {
          prompt: [{ type: 'text', text: 'stay running' }],
          parent: sup,
        },
        signal: new AbortController().signal,
      })
      const child = await vi.waitFor(() => {
        const found = bench.ctx.agents.get(started.childId)
        expect(found).toBeDefined()
        expect(found!.status).toBe('running')
        return found!
      })
      child.followup(createUserMessage({
        content: [{ type: 'text', text: 'queued before owner cutoff' }],
        source: { kind: 'user' },
      }))
      expect(child.inbox.nextTurn).toHaveLength(1)

      let disposal: Promise<void> | undefined
      removeObserver = bench.ctx.on('session/event', (session, event) => {
        if (session !== child.session || event.type !== 'agent/inbox/spliced') return
        const triggersCutoff = event.data.inserted.some(message => message.content.some(block =>
          block.type === 'text' && block.text === 'trigger owner cutoff',
        ))
        if (triggersCutoff) disposal = bench.pluginFiber!.dispose()
      })
      expect(() => {
        child.followup(createUserMessage({
          content: [{ type: 'text', text: 'trigger owner cutoff' }],
          source: { kind: 'user' },
        }))
      }).not.toThrow()

      const pendingDisposal = disposal
      expect(pendingDisposal).toBeDefined()
      await pendingDisposal
      expect(bench.ctx.agents.get(started.childId) === undefined).toBe(true)
      expect(bench.ctx.agents.get(sup.id) === undefined).toBe(true)
    } finally {
      removeObserver()
      removeProvider()
    }
  })

  it('attempts every runtime teardown when descendant drain, relay, and handle release fail', async () => {
    let restoreCreate: () => void = () => {}
    const bench = await setup({}, undefined, undefined, false, 'mock', (ctx) => {
      const originalCreate = ctx.agents.create.bind(ctx.agents)
      const spy = vi.spyOn(ctx.agents, 'create').mockImplementation(async (options) => {
        const handle = await originalCreate(options)
        return {
          agent: handle.agent,
          dispose: async () => {
            await handle.dispose()
            throw new Error('synthetic handle teardown failure')
          },
        }
      })
      restoreCreate = () => { spy.mockRestore() }
    })
    restoreCreate()

    const drainSpy = vi.spyOn(bench.ctx.subagents, 'drainContinuableDescendants')
      .mockRejectedValue(new Error('synthetic descendant teardown failure'))
    const relayDisposeSpy = vi.spyOn(SystemSupervisor.ObservationRelay.prototype, 'dispose')
      .mockImplementation(() => { throw new Error('synthetic relay teardown failure') })
    try {
      await bench.pluginFiber?.dispose()
      expect(drainSpy).toHaveBeenCalledTimes(1)
      expect(relayDisposeSpy).toHaveBeenCalledTimes(1)
      expect(bench.ctx.agents.list()).toHaveLength(0)
    } finally {
      relayDisposeSpy.mockRestore()
      drainSpy.mockRestore()
    }
  })

  it('disposes a handle published by the factory after runtime admission closes', async () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const disposeHandle = vi.fn(async () => {})
    let followupBindingCalls = 0
    let restoreCreate: () => void = () => {}
    let restoreFollowup: () => void = () => {}
    const bench = await setup({}, undefined, undefined, true, 'mock', (ctx) => {
      const spy = vi.spyOn(ctx.agents, 'create').mockImplementation(async () => {
        entered.resolve(undefined)
        await release.promise
        return {
          agent: { id: SessionId('late-supervisor') } as never,
          dispose: disposeHandle,
        }
      })
      const originalFollowup = ctx.subagents.createSupervisorFollowup.bind(ctx.subagents)
      const followupSpy = vi.spyOn(ctx.subagents, 'createSupervisorFollowup').mockImplementation((agent) => {
        followupBindingCalls += 1
        return originalFollowup(agent)
      })
      restoreCreate = () => { spy.mockRestore() }
      restoreFollowup = () => { followupSpy.mockRestore() }
    })
    try {
      await entered.promise
      const pluginOutcome = Promise.resolve(bench.pluginTask!).then(() => undefined, () => undefined)
      const disposal = bench.pluginTask!.dispose()
      release.resolve(undefined)
      await Promise.all([pluginOutcome, disposal])
      expect(followupBindingCalls).toBe(0)
      expect(disposeHandle).toHaveBeenCalledTimes(1)
      expect(bench.ctx.agents.list()).toHaveLength(0)
    } finally {
      restoreFollowup()
      restoreCreate()
    }
  })

  it('cuts off and drains a root published after plugin disposal begins', async () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let startupChild: Promise<unknown> | undefined
    let removeProvider: () => void = () => {}
    let restoreDrain: () => void = () => {}
    const drainedRoots: SessionId[][] = []
    const bench = await setup({}, undefined, async () => {
      entered.resolve(undefined)
      await release.promise
    }, true, 'mock', (ctx) => {
      removeProvider = registerContinuableTestProvider(ctx)
      const originalDrain = ctx.subagents.drainContinuableDescendants.bind(ctx.subagents)
      const drainSpy = vi.spyOn(ctx.subagents, 'drainContinuableDescendants').mockImplementation((parents) => {
        drainedRoots.push(parents.map(parent => parent.id))
        return originalDrain(parents)
      })
      restoreDrain = () => { drainSpy.mockRestore() }
      ctx.on('agent/session-start', ({ agent }) => {
        if (agent.session.header.agentPreset !== SystemSupervisor.SUPERVISOR_PRESET_ID) return
        startupChild = ctx.subagents.startContinuable({
          provider: 'supervisor-test',
          label: 'post-cutoff child',
          request: {
            prompt: [{ type: 'text', text: 'must not start' }],
            parent: agent,
          },
          signal: new AbortController().signal,
        })
        void startupChild.catch(() => undefined)
      })
    })
    try {
      await entered.promise
      const pluginOutcome = Promise.resolve(bench.pluginTask!).then(() => undefined, () => undefined)
      const disposal = bench.pluginTask!.dispose()
      release.resolve(undefined)
      await Promise.all([pluginOutcome, disposal])

      expect(startupChild).toBeDefined()
      await expect(startupChild).rejects.toMatchObject({ code: 'DRAINING' })
      expect(drainedRoots).toHaveLength(1)
      expect(drainedRoots[0]).toHaveLength(1)
      expect(bench.ctx.agents.list()).toHaveLength(0)
      expect(bench.ctx.tools.get(SUPERVISOR_LIST_SESSIONS_TOOL)).toBeUndefined()
      expect(bench.ctx.tools.get(SUPERVISOR_SEND_MESSAGE_TOOL)).toBeUndefined()
    } finally {
      restoreDrain()
      removeProvider()
    }
  })

  it('restores the same supervisor session after a restart without auto-turning', async () => {
    const first = await setup({})
    const firstSupervisor = await supervisor(first)
    const supervisorId = firstSupervisor.id
    const other = first.ctx.sessions.create(SessionId('other'))
    other.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'before restart' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    await vi.waitFor(() => { expect(first.adapter.requests.length).toBeGreaterThanOrEqual(1) })

    await first.ctx.sessions.flush(firstSupervisor.session)
    await first.ctx.sessions.flush(other)
    const persistenceRoot = first.persistenceRoot
    const settingsPath = first.settingsPath

    await first.ctx.fiber.dispose()
    benches.splice(benches.indexOf(first), 1)

    const second = await setup({}, { persistenceRoot, settingsPath })
    const resumed = await supervisor(second)
    expect(resumed.id).toBe(supervisorId)
    expect(resumed.status).toBe('idle')
    expect(resumed.session.header.agentPreset).toBe('system-supervisor')
    expect(second.adapter.requests).toHaveLength(0)
  })
})
