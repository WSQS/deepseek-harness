/** Model-facing list-sessions tool: render projection and Host-injected execution. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionRecord, SessionTitleObservationResult } from '@deepseek-ai/dsh-session-query'
import { REFLECTOR_LIST_SESSIONS_TOOL, registerListSessionsTool } from '../src/list-sessions-tool.ts'
import { renderReflectorDirectory } from '../src/list-sessions-tool.ts'
import type { ReflectorDirectoryRenderResult } from '../src/list-sessions-tool.ts'

const testToolSignal = new AbortController().signal
const activeReflector = (): boolean => true
const REFLECTOR_ID = SessionId('reflector')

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

/** Register one exact manually owned Agent for list-tool authorization. */
function registerReflector(context: Context): Agent {
  const agent = { id: REFLECTOR_ID, session: { id: REFLECTOR_ID } } as unknown as Agent
  context.agents.register(agent)
  return agent
}

function header(id: string, createdAt: number, meta: { cwd?: string; origin?: 'subagent'; agentPreset?: string } = {}): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt,
    ...meta.cwd === undefined ? {} : { cwd: meta.cwd },
    ...meta.origin === undefined ? {} : { origin: meta.origin },
    ...meta.agentPreset === undefined ? {} : { agentPreset: meta.agentPreset },
  }
}

function record(id: string, createdAt: number, live: boolean, persisted: boolean, meta?: Parameters<typeof header>[2]): SessionRecord {
  return { header: header(id, createdAt, meta), live, persisted }
}

async function execute(agent?: Agent) {
  return ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId('list-call'),
    name: REFLECTOR_LIST_SESSIONS_TOOL,
    arguments: {},
    ...agent === undefined ? {} : { agent },
  })
}

/** First text block of an execution result, for assertions. */
function resultText(result: Awaited<ReturnType<typeof execute>>): string {
  const block = result.content[0]
  return block?.type === 'text' ? block.text : ''
}

describe('renderReflectorDirectory', () => {
  function entry(overrides: Partial<ReflectorDirectoryRenderResult['sessions'][number]> = {}): ReflectorDirectoryRenderResult['sessions'][number] {
    return {
      id: 's',
      createdAt: 1,
      live: false,
      persisted: false,
      agentStatus: 'absent',
      archived: false,
      ...overrides,
    }
  }

  it('renders an empty page with the reflector header', () => {
    expect(renderReflectorDirectory({ total: 0, truncated: false, sessions: [] }))
      .toBe('[Session reflector directory: 0 of 0 sessions]\n(no sessions)')
  })

  it('marks truncation and renders complete metadata with explicit parent semantics', () => {
    const text = renderReflectorDirectory({
      total: 3,
      truncated: true,
      sessions: [
        entry({ id: 'a', parentSession: 'fork-source', createdAt: 10, live: true, agentStatus: 'running' }),
        entry({ id: 'b', title: 'Beta', cwd: '/w', parentSession: 'worker-parent', origin: 'subagent', agentPreset: 'child', createdAt: 20, persisted: true, archived: true }),
      ],
    })
    expect(text).toContain('[Session reflector directory: 2 of 3 sessions, truncated]')
    expect(text).toContain('parentSession=fork-source (possible fork lineage)')
    expect(text).toContain('origin=subagent parentSession=worker-parent (direct subagent parent) — Beta @ /w')
  })
})

describe('registerListSessionsTool', () => {
  it('registers the Host-injected directory tool schema with an empty parameter object', async () => {
    const context = await mount()
    registerListSessionsTool(context, context, REFLECTOR_ID, activeReflector)
    const schemas = context.tools.schemas().filter(schema => schema.name === REFLECTOR_LIST_SESSIONS_TOOL)
    expect(schemas).toHaveLength(1)
    expect(schemas[0]?.parameters).toEqual({ type: 'object', properties: {} })
    expect(context.tools.get(REFLECTOR_LIST_SESSIONS_TOOL)?.isConcurrencySafe?.({})).toBe(true)
  })

  it('fails closed without the exact live reflector Agent', async () => {
    const context = await mount()
    registerListSessionsTool(context, context, REFLECTOR_ID, activeReflector)
    expect((await execute()).isError).toBe(true)

    registerReflector(context)
    const impostor = { id: REFLECTOR_ID, session: { id: REFLECTOR_ID } } as unknown as Agent
    expect((await execute(impostor)).isError).toBe(true)
  })

  it('fails closed when the session-query service is not mounted', async () => {
    const context = await mount()
    registerListSessionsTool(context, context, REFLECTOR_ID, activeReflector)
    const reflector = registerReflector(context)
    const result = await execute(reflector)
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('session-query service is not mounted')
  })

  it('folds the live and persisted directory read-only', async () => {
    const context = await mount()
    const listSessions = vi.fn(async (): Promise<SessionRecord[]> => [
      record('live-a', 3, true, true, { cwd: '/w1', agentPreset: 'session-reflector' }),
      record('cold-b', 2, false, true, { cwd: '/w2', origin: 'subagent' }),
      record('live-c', 1, true, false),
    ])
    context.provide('sessionQuery', {
      listSessions,
      readTitleSnapshots: async (): Promise<SessionTitleObservationResult[]> => [],
    })
    context.provide('workspaceRegistry', { archivedSessionIds: [SessionId('cold-b')] })
    registerListSessionsTool(context, context, REFLECTOR_ID, activeReflector)
    const reflector = registerReflector(context)

    const result = await execute(reflector)

    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ total: 3, truncated: false })
    const sessions = (result.value as { sessions: Array<{ id: string; cwd?: string; archived: boolean; origin?: string }> }).sessions
    expect(sessions.map(entry => entry.id)).toEqual([SessionId('live-a'), SessionId('cold-b'), SessionId('live-c')])
    expect(sessions[0]).toMatchObject({ cwd: '/w1', archived: false })
    expect('origin' in (sessions[0] as object)).toBe(false)
    expect(sessions[1]).toMatchObject({ cwd: '/w2', archived: true, origin: 'subagent' })
    expect(listSessions).toHaveBeenCalledTimes(1)
    expect(context.agents.list()).toEqual([reflector])
  })
})
