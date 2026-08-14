/** End-to-end behavior of the Host system supervisor over a real agent loop. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import FileSettingsProvider from '@deepseek-ai/dsh-settings-file'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { SUPERVISOR_SEND_MESSAGE_TOOL } from '../src/command-tool.ts'
import { SUPERVISOR_LIST_SESSIONS_TOOL } from '../src/directory-tool.ts'
import { contentText } from '../src/observation.ts'
import * as SystemSupervisor from '../src/index.ts'

interface Bench {
  ctx: Context
  adapter: MockAdapter
  persistenceRoot: string
  settingsPath: string
  pluginFiber: Fiber | undefined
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
): Promise<Bench> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const persistenceRoot = reuse?.persistenceRoot ?? mkdtempSync(join(tmpdir(), 'dsh-supervisor-'))
  const settingsPath = reuse?.settingsPath ?? join(persistenceRoot, 'settings.yaml')
  await ctx.plugin(FileSettingsProvider, { path: settingsPath, watch: false })
  await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  const adapter = new MockAdapter([textResponse('ack'), textResponse('ack'), textResponse('ack'), textResponse('ack')])
  ctx.llm.registerAdapter(['mock'], adapter)
  // The preset roster is mocked: this package owns the runtime, while the
  // shipped preset itself is composed under the real Web roster elsewhere.
  const mountedPresets: string[] = []
  ctx.provide('agentPresets', {
    mount: async (_agentCtx: Context, id: string): Promise<void> => { mountedPresets.push(id) },
  })
  let pluginFiber: Fiber
  if (enable === false) {
    pluginFiber = await ctx.plugin(SystemSupervisor, { enabled: false })
  } else {
    pluginFiber = await ctx.plugin(SystemSupervisor, {
      enabled: true,
      provider: 'mock',
      model: 'mock',
      maxBatchSize: 1,
      ...enable,
    })
  }
  const bench: Bench = { ctx, adapter, persistenceRoot, settingsPath, pluginFiber, mountedPresets }
  benches.push(bench)
  return bench
}

/** The one live supervisor agent, or undefined. */
async function supervisor(bench: Bench) {
  return await vi.waitFor(() => {
    const [agent] = bench.ctx.agents.list()
    if (agent === undefined) throw new Error('no supervisor agent yet')
    return agent
  })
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
    expect(contentText(observed[0]?.content ?? [])).toContain('[user other #')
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
