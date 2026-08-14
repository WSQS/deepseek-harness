/** Pure directory folding and Host read-source behavior of the supervisor directory. */

import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionRecord, SessionTitleObservationResult } from '@deepseek-ai/dsh-session-query'
import { buildDirectory, DEFAULT_DIRECTORY_LIMIT, listSupervisorDirectory } from '../src/directory.ts'
import type { DirectoryDeps } from '../src/directory.ts'

function header(
  id: string,
  createdAt: number,
  meta: { cwd?: string; parentSession?: string; origin?: 'subagent'; agentPreset?: string } = {},
): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt,
    ...meta.cwd === undefined ? {} : { cwd: meta.cwd },
    ...meta.parentSession === undefined ? {} : { parentSession: SessionId(meta.parentSession) },
    ...meta.origin === undefined ? {} : { origin: meta.origin },
    ...meta.agentPreset === undefined ? {} : { agentPreset: meta.agentPreset },
  }
}

function record(
  id: string,
  createdAt: number,
  live: boolean,
  persisted: boolean,
  meta?: Parameters<typeof header>[2],
): SessionRecord {
  return { header: header(id, createdAt, meta), live, persisted }
}

function titleResult(id: string, title: string | undefined): SessionTitleObservationResult {
  const session = header(id, 1)
  if (title === undefined) return { sessionId: SessionId(id), status: 'fulfilled', value: { session } }
  return {
    sessionId: SessionId(id),
    status: 'fulfilled',
    value: {
      session,
      title: { title, messageSeqs: [], source: { kind: 'fallback' }, eventSeq: 1, updatedAt: 1 },
    },
  }
}

function agents(...rows: Array<[id: string, status: 'running' | 'idle']>): DirectoryDeps['agents'] {
  const byId = new Map(rows.map(([id, status]) => [SessionId(id), { id: SessionId(id), status } as Agent]))
  return { get: id => byId.get(id) }
}

describe('buildDirectory', () => {
  it('sorts newest-first then by id, honoring the bound and completeness facts', () => {
    const records = [
      record('b', 100, true, false),
      record('a', 200, false, true),
      record('c', 100, false, false),
    ]
    const result = buildDirectory(records, agents(), [], new Map(), 2)
    expect(result.total).toBe(3)
    expect(result.truncated).toBe(true)
    expect(result.sessions.map(entry => entry.id)).toEqual([SessionId('a'), SessionId('b')])
  })

  it('orders equal-createdAt sessions by id ascending', () => {
    const result = buildDirectory(
      [record('b', 1, false, false), record('a', 1, false, false)],
      agents(), [], new Map(), DEFAULT_DIRECTORY_LIMIT,
    )
    expect(result.sessions.map(entry => entry.id)).toEqual([SessionId('a'), SessionId('b')])
  })

  it('maps header metadata, live/persisted flags, archive state, and titles', () => {
    const result = buildDirectory(
      [record('a', 1, true, true, { cwd: '/w', parentSession: 'parent', origin: 'subagent', agentPreset: 'standard' })],
      agents(),
      [SessionId('a')],
      new Map([[SessionId('a'), 'Alpha']]),
      DEFAULT_DIRECTORY_LIMIT,
    )
    expect(result.sessions[0]).toEqual({
      id: SessionId('a'),
      title: 'Alpha',
      cwd: '/w',
      parentSession: SessionId('parent'),
      origin: 'subagent',
      agentPreset: 'standard',
      createdAt: 1,
      live: true,
      persisted: true,
      agentStatus: 'absent',
      archived: true,
    })
  })

  it('resolves agent status as running, idle, or absent', () => {
    const result = buildDirectory(
      [record('r', 3, true, false), record('i', 2, true, false), record('a', 1, false, false)],
      agents(['r', 'running'], ['i', 'idle']),
      [], new Map(), DEFAULT_DIRECTORY_LIMIT,
    )
    const statuses = Object.fromEntries(result.sessions.map(entry => [String(entry.id), entry.agentStatus]))
    expect(statuses).toEqual({ r: 'running', i: 'idle', a: 'absent' })
  })

  it('omits absent title, cwd, parent, origin, and preset fields', () => {
    const result = buildDirectory([record('a', 1, false, false)], agents(), [], new Map(), DEFAULT_DIRECTORY_LIMIT)
    const entry = result.sessions[0] as unknown as Record<string, unknown>
    expect('title' in entry).toBe(false)
    expect('cwd' in entry).toBe(false)
    expect('parentSession' in entry).toBe(false)
    expect('origin' in entry).toBe(false)
    expect('agentPreset' in entry).toBe(false)
  })

  it('returns an empty page for an empty corpus', () => {
    const result = buildDirectory([], agents(), [], new Map(), DEFAULT_DIRECTORY_LIMIT)
    expect(result).toEqual({ sessions: [], total: 0, truncated: false })
  })
})

describe('listSupervisorDirectory', () => {
  it('reads the corpus, folds titles for the bounded page, and passes the archive set', async () => {
    const listSessions = vi.fn(async (): Promise<SessionRecord[]> => [
      record('a', 2, true, true),
      record('b', 1, false, true),
    ])
    const readTitleSnapshots = vi.fn(async (ids: readonly SessionId[]): Promise<SessionTitleObservationResult[]> => {
      return [...ids].map(id => titleResult(String(id), String(id) === 'a' ? 'Alpha' : undefined))
    })
    const deps: DirectoryDeps = {
      sessionQuery: { listSessions, readTitleSnapshots },
      agents: agents(['a', 'idle']),
      archivedSessionIds: [SessionId('b')],
    }
    const signal = new AbortController().signal
    const result = await listSupervisorDirectory(deps, 1, signal)
    expect(result.total).toBe(2)
    expect(result.truncated).toBe(true)
    expect(result.sessions).toHaveLength(1)
    expect(result.sessions[0]).toMatchObject({ id: SessionId('a'), title: 'Alpha', agentStatus: 'idle', archived: false })
    expect(readTitleSnapshots).toHaveBeenCalledWith([SessionId('a')], signal)
  })

  it('skips the title fold when the page is empty', async () => {
    const readTitleSnapshots = vi.fn(async (): Promise<SessionTitleObservationResult[]> => [])
    const deps: DirectoryDeps = {
      sessionQuery: { listSessions: async () => [], readTitleSnapshots },
      agents: agents(),
      archivedSessionIds: [],
    }
    const result = await listSupervisorDirectory(deps, DEFAULT_DIRECTORY_LIMIT)
    expect(result).toEqual({ sessions: [], total: 0, truncated: false })
    expect(readTitleSnapshots).not.toHaveBeenCalled()
  })

  it('tolerates rejected title observations without dropping the session', async () => {
    const deps: DirectoryDeps = {
      sessionQuery: {
        listSessions: async () => [record('a', 1, false, true)],
        readTitleSnapshots: async () => [{ sessionId: SessionId('a'), status: 'rejected', reason: new Error('boom') }],
      },
      agents: agents(),
      archivedSessionIds: [],
    }
    const result = await listSupervisorDirectory(deps, DEFAULT_DIRECTORY_LIMIT)
    expect(result.sessions[0]).toMatchObject({ id: SessionId('a') })
    expect('title' in (result.sessions[0] as unknown as Record<string, unknown>)).toBe(false)
  })
})
