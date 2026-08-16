/** End-to-end behavior of the Host Session Reflector over a real agent loop. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import FileSettingsProvider from '@deepseek-ai/dsh-settings-file'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { REFLECTOR_LIST_SESSIONS_TOOL } from '../src/list-sessions-tool.ts'
import { REFLECTOR_READ_EVENTS_TOOL } from '../src/read-events-tool.ts'
import * as SessionReflector from '../src/index.ts'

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
  dshHome = mkdtempSync(join(tmpdir(), 'dsh-reflector-home-'))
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

/** Mount the host plane for a reflector test; `enable` false mounts nothing. */
async function setup(
  enable: Partial<SessionReflector.Config> | false,
  reuse?: { persistenceRoot: string; settingsPath: string },
  presetMount?: () => Promise<void>,
  deferPlugin = false,
  route: 'mock' | 'provider-only' | 'none' = 'mock',
): Promise<Bench> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const persistenceRoot = reuse?.persistenceRoot ?? mkdtempSync(join(tmpdir(), 'dsh-reflector-'))
  const settingsPath = reuse?.settingsPath ?? join(persistenceRoot, 'settings.yaml')
  await ctx.plugin(FileSettingsProvider, { path: settingsPath, watch: false })
  await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot })
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([
    textResponse('ack'),
    textResponse('ack'),
    textResponse('ack'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  // The preset roster is mocked: this package owns the runtime, while the
  // shipped preset itself is composed under the real Web roster elsewhere.
  const mountedPresets: string[] = []
  ctx.provide('agentPresets', {
    mount: async (_agentCtx: Context, id: string): Promise<void> => {
      mountedPresets.push(id)
      await presetMount?.()
    },
    composedPreset: () => SessionReflector.REFLECTOR_PRESET_ID,
    composeFrom: () => SessionReflector.REFLECTOR_PRESET_ID,
  })
  let pluginFiber: Fiber | undefined
  let pluginTask: (Fiber & PromiseLike<Fiber>) | undefined
  const routeConfig = route === 'mock'
    ? { provider: 'mock', model: 'mock' }
    : route === 'provider-only' ? { provider: 'mock' } : {}
  const pending = enable === false
    ? ctx.plugin(SessionReflector, { enabled: false })
    : ctx.plugin(SessionReflector, {
      enabled: true,
      ...routeConfig,
      ...enable,
    })
  if (deferPlugin) pluginTask = pending
  else pluginFiber = await pending
  const bench: Bench = { ctx, adapter, persistenceRoot, settingsPath, pluginFiber, pluginTask, mountedPresets }
  benches.push(bench)
  return bench
}

/** The one live reflector agent, or undefined. */
async function reflector(bench: Bench) {
  return await vi.waitFor(() => {
    const [agent] = bench.ctx.agents.list()
    if (agent === undefined) throw new Error('no reflector agent yet')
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
  const handle = await first.ctx.agents.create({
    sessionId: redirectedId,
    meta,
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  handle.agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'persist redirected identity fixture' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  await first.ctx.sessions.flush(handle.agent.session)
  await handle.dispose()
  const reuse = { persistenceRoot: first.persistenceRoot, settingsPath: first.settingsPath }
  await first.ctx.fiber.dispose()
  benches.splice(benches.indexOf(first), 1)
  writeFileSync(first.settingsPath, `session-reflector:\n  sessionId: ${redirectedId}\n`)
  return setup({}, reuse, undefined, true)
}

describe('session reflector', () => {
  it('exports a function-plugin namespace with no default export', () => {
    expect('default' in SessionReflector).toBe(false)
  })

  it('does nothing when disabled', async () => {
    const bench = await setup(false)
    expect(bench.ctx.agents.list()).toHaveLength(0)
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

  it('creates one dedicated idle reflector composed from the shipped preset, without starting a turn', async () => {
    const bench = await setup({})
    const agent = await reflector(bench)
    expect(bench.ctx.agents.list()).toHaveLength(1)
    expect(agent.status).toBe('idle')
    expect(agent.session.header.agentPreset).toBe('session-reflector')
    expect(bench.mountedPresets).toEqual(['session-reflector'])
    expect(agent.session.header.cwd).toBe(join(dshHome ?? '', 'workspaces', 'session-reflector'))
    expect(agent.session.header.parentSession).toBeUndefined()
    expect(agent.session.events.some(event => event.type === 'turn/start')).toBe(false)
    expect(bench.adapter.requests).toHaveLength(0)
  })

  it.each([
    ['an ordinary preset', () => ({
      cwd: join(dshHome ?? '', 'workspaces', 'session-reflector'),
      agentPreset: 'standard',
    })],
    ['another workspace', () => ({
      cwd: join(dshHome ?? '', 'workspaces', 'ordinary'),
      agentPreset: 'session-reflector',
    })],
    ['fork or subagent lineage', () => ({
      cwd: join(dshHome ?? '', 'workspaces', 'session-reflector'),
      parentSession: SessionId('parent'),
      seedLength: 0,
      origin: 'subagent' as const,
      delegationDepth: 1,
      agentPreset: 'session-reflector',
    })],
  ])('rejects a persisted settings id redirected to %s', async (_name, meta) => {
    const bench = await redirectedIdentity(meta())
    await expect(Promise.resolve(bench.pluginTask!)).rejects.toThrow('does not identify the dedicated Reflector Session')
    expect(bench.mountedPresets).toEqual([])
    expect(bench.ctx.agents.list()).toHaveLength(0)
  })

  it('injects the Host read and directory tools into the dedicated reflector session only', async () => {
    const bench = await setup({})
    const agent = await reflector(bench)
    expect(bench.ctx.tools.get(REFLECTOR_READ_EVENTS_TOOL, agent)).toBeDefined()
    expect(bench.ctx.tools.get(REFLECTOR_LIST_SESSIONS_TOOL, agent)).toBeDefined()
    expect(bench.ctx.tools.get(REFLECTOR_READ_EVENTS_TOOL)).toBeUndefined()
    expect(bench.ctx.tools.get(REFLECTOR_LIST_SESSIONS_TOOL)).toBeUndefined()
    expect(bench.ctx.tools.schemas().some(schema =>
      schema.name === REFLECTOR_READ_EVENTS_TOOL || schema.name === REFLECTOR_LIST_SESSIONS_TOOL)).toBe(false)
  })

  it('persists the Host-owned identity and restores the same session without auto-turning', async () => {
    const first = await setup({})
    const firstReflector = await reflector(first)
    const reflectorId = firstReflector.id

    await first.ctx.sessions.flush(firstReflector.session)
    const persistenceRoot = first.persistenceRoot
    const settingsPath = first.settingsPath
    await first.ctx.fiber.dispose()
    benches.splice(benches.indexOf(first), 1)

    const second = await setup({}, { persistenceRoot, settingsPath })
    const resumed = await reflector(second)
    expect(resumed.id).toBe(reflectorId)
    expect(resumed.status).toBe('idle')
    expect(resumed.session.header.agentPreset).toBe('session-reflector')
    expect(second.adapter.requests).toHaveLength(0)
  })

  it('revokes the reflector and removes its tool registrations when the plugin unloads', async () => {
    const bench = await setup({})
    const agent = await reflector(bench)
    expect(bench.ctx.tools.get(REFLECTOR_READ_EVENTS_TOOL, agent)).toBeDefined()

    await bench.pluginFiber?.dispose()
    expect(bench.ctx.agents.list()).toHaveLength(0)
    expect(bench.ctx.tools.get(REFLECTOR_READ_EVENTS_TOOL, agent)).toBeUndefined()
    expect(bench.ctx.tools.get(REFLECTOR_LIST_SESSIONS_TOOL, agent)).toBeUndefined()
  })
})
