/** Model-facing directory tool: render projection and Host-injected execution. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionRecord, SessionTitleObservationResult } from '@deepseek-ai/dsh-session-query'
import { registerDirectoryTool, renderDirectory, SUPERVISOR_LIST_SESSIONS_TOOL } from '../src/directory-tool.ts'
import type { DirectoryRenderEntry, DirectoryRenderResult } from '../src/directory-tool.ts'

const testToolSignal = new AbortController().signal
const activeSupervisor = (): boolean => true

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

/** Register one exact manually owned Agent for directory-tool authorization. */
function registerSupervisor(context: Context): Agent {
  const id = SessionId('supervisor')
  const agent = { id, session: { id } } as unknown as Agent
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

function titles(ids: readonly SessionId[]): SessionTitleObservationResult[] {
  return [...ids].map(id => ({ sessionId: id, status: 'fulfilled', value: { session: header(String(id), 1) } }))
}

/** Execute the directory tool once with an optional agent identity. */
async function execute(agent?: Agent) {
  return ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId('directory-call'),
    name: SUPERVISOR_LIST_SESSIONS_TOOL,
    arguments: {},
    ...agent === undefined ? {} : { agent },
  })
}

/** Fold the first text block of an execution result for assertion. */
function resultText(result: Awaited<ReturnType<typeof execute>>): string {
  const block = result.content[0]
  return block?.type === 'text' ? block.text : ''
}

describe('renderDirectory', () => {
  function entry(overrides: Partial<DirectoryRenderEntry> = {}): DirectoryRenderEntry {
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

  it('renders an empty page with a no-sessions marker', () => {
    const result: DirectoryRenderResult = { total: 0, truncated: false, sessions: [] }
    expect(renderDirectory(result)).toBe('[System supervisor directory: 0 of 0 sessions]\n(no sessions)')
  })

  it('marks truncation and renders complete metadata with explicit parent semantics', () => {
    const result: DirectoryRenderResult = {
      total: 5,
      truncated: true,
      sessions: [
        entry({
          id: 'a',
          parentSession: 'fork-source',
          agentPreset: 'standard',
          createdAt: 10,
          live: true,
          persisted: false,
          agentStatus: 'running',
        }),
        entry({
          id: 'b',
          title: 'Beta',
          cwd: '/w',
          parentSession: 'worker-parent',
          origin: 'subagent',
          agentPreset: 'child',
          createdAt: 20,
          live: false,
          persisted: true,
          agentStatus: 'absent',
          archived: true,
        }),
      ],
    }
    const text = renderDirectory(result)
    expect(text).toContain('[System supervisor directory: 2 of 5 sessions, truncated]')
    expect(text).toContain(
      'a agentStatus=running live=true persisted=false archived=false createdAt=10 agentPreset=standard parentSession=fork-source (possible fork lineage)',
    )
    expect(text).toContain(
      'b agentStatus=absent live=false persisted=true archived=true createdAt=20 agentPreset=child origin=subagent parentSession=worker-parent (direct subagent parent) — Beta @ /w',
    )
  })
})

describe('registerDirectoryTool', () => {
  it('registers the Host-injected directory tool schema', async () => {
    const context = await mount()
    registerDirectoryTool(context, context, SessionId('supervisor'), activeSupervisor)

    const schemas = context.tools.schemas().filter(schema => schema.name === SUPERVISOR_LIST_SESSIONS_TOOL)
    expect(schemas).toHaveLength(1)
    expect(schemas[0]?.description).toContain('strictly read-only')
    expect(schemas[0]?.parameters).toEqual({ type: 'object', properties: {} })
    expect(context.tools.get(SUPERVISOR_LIST_SESSIONS_TOOL)?.isConcurrencySafe?.({})).toBe(true)
  })

  it('fails closed without the exact live supervisor Agent', async () => {
    const context = await mount()
    registerDirectoryTool(context, context, SessionId('supervisor'), activeSupervisor)

    const missing = await execute()
    expect(missing.isError).toBe(true)
    expect(resultText(missing)).toContain('only available to the exact live supervisor Agent')

    const different = await execute({ id: SessionId('other'), session: undefined as never } as unknown as Agent)
    expect(different.isError).toBe(true)
    expect(resultText(different)).toContain('only available to the exact live supervisor Agent')

    registerSupervisor(context)
    const impostor = { id: SessionId('supervisor'), session: undefined as never } as unknown as Agent
    const sameId = await execute(impostor)
    expect(sameId.isError).toBe(true)
    expect(resultText(sameId)).toContain('only available to the exact live supervisor Agent')
  })

  it('fails closed after the supervisor runtime closes', async () => {
    const context = await mount()
    registerDirectoryTool(context, context, SessionId('supervisor'), () => false)
    const supervisor = registerSupervisor(context)

    const result = await execute(supervisor)
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('only available to the exact live supervisor Agent')
  })

  it('fails closed when the session-query service is not mounted', async () => {
    const context = await mount()
    registerDirectoryTool(context, context, SessionId('supervisor'), activeSupervisor)
    const supervisor = registerSupervisor(context)

    const result = await execute(supervisor)
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('session-query service is not mounted')
  })

  it('lists every live and persisted session across cwd values, read-only', async () => {
    const context = await mount()
    const listSessions = vi.fn(async (): Promise<SessionRecord[]> => [
      record('live-a', 3, true, true, { cwd: '/w1', agentPreset: 'system-supervisor' }),
      record('cold-b', 2, false, true, { cwd: '/w2', origin: 'subagent' }),
      record('live-c', 1, true, false),
    ])
    const readTitleSnapshots = vi.fn(async (ids: readonly SessionId[]): Promise<SessionTitleObservationResult[]> => titles(ids))
    context.provide('sessionQuery', { listSessions, readTitleSnapshots })
    context.provide('workspaceRegistry', { archivedSessionIds: [SessionId('cold-b')] })
    registerDirectoryTool(context, context, SessionId('supervisor'), activeSupervisor)
    const supervisor = registerSupervisor(context)

    const result = await execute(supervisor)

    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({
      total: 3,
      truncated: false,
    })
    interface DirectoryRow { id: string; cwd?: string; archived: boolean; agentStatus: string; origin?: string }
    const sessions = (result.value as unknown as { sessions: DirectoryRow[] }).sessions
    expect(sessions.map(entry => entry.id)).toEqual([SessionId('live-a'), SessionId('cold-b'), SessionId('live-c')])
    expect(sessions[0]).toMatchObject({ cwd: '/w1', archived: false, agentStatus: 'absent' })
    expect('origin' in (sessions[0] as object)).toBe(false)
    expect(sessions[1]).toMatchObject({ cwd: '/w2', archived: true, origin: 'subagent' })
    expect(listSessions).toHaveBeenCalledTimes(1)
    expect(readTitleSnapshots).toHaveBeenCalledTimes(1)
    expect(context.agents.list()).toEqual([supervisor])
  })

  it('treats an absent workspace registry as an empty archive set', async () => {
    const context = await mount()
    context.provide('sessionQuery', {
      listSessions: async (): Promise<SessionRecord[]> => [record('solo', 1, true, true)],
      readTitleSnapshots: async (): Promise<SessionTitleObservationResult[]> => [],
    })
    registerDirectoryTool(context, context, SessionId('supervisor'), activeSupervisor)
    const supervisor = registerSupervisor(context)

    const result = await execute(supervisor)

    expect(result.isError).toBe(false)
    const sessions = (result.value as { sessions: Array<{ id: string; archived: boolean }> }).sessions
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.archived).toBe(false)
  })
})
