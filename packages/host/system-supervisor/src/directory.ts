/**
 * Host-scoped, read-only session directory for the system supervisor.
 *
 * The directory folds the Host's authoritative live-preferred corpus
 * (`sessionQuery.listSessions`) with the live Agent registry and the workspace
 * archive set into one bounded, deterministically ordered page. It is strictly
 * read-only: it never resumes, wakes, writes, or reads any subject session's
 * files or log beyond the title snapshot the query service already folds.
 *
 * @module @deepseek-ai/dsh-host-system-supervisor/directory
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionRecord, SessionTitleObservationResult } from '@deepseek-ai/dsh-session-query'

/** One session row in the supervisor directory. */
export interface SupervisorDirectoryEntry {
  readonly id: SessionId
  /** Latest log-backed title, when one exists. */
  readonly title?: string
  /** Absolute working directory the session was created in, when recorded. */
  readonly cwd?: string
  /** Recorded parent: a direct subagent parent for `origin: 'subagent'`, otherwise possible fork lineage. */
  readonly parentSession?: SessionId
  /** Coarse subagent origin, when recorded. */
  readonly origin?: 'subagent'
  /** Durable preset the session's agent was composed from, when recorded. */
  readonly agentPreset?: string
  readonly createdAt: number
  readonly live: boolean
  readonly persisted: boolean
  readonly agentStatus: 'running' | 'idle' | 'absent'
  readonly archived: boolean
}

/** One bounded directory page plus its completeness facts. */
export interface SupervisorDirectoryResult {
  readonly sessions: SupervisorDirectoryEntry[]
  /** Total sessions in the corpus before the bound. */
  readonly total: number
  /** Whether the bound dropped sessions (total > sessions.length). */
  readonly truncated: boolean
}

/** Default per-call session row bound. */
export const DEFAULT_DIRECTORY_LIMIT = 200

/** Structural services the directory fold needs, supplied by the Host runtime. */
export interface DirectoryDeps {
  readonly sessionQuery: {
    listSessions(signal?: AbortSignal): Promise<SessionRecord[]>
    readTitleSnapshots(ids: readonly SessionId[], signal?: AbortSignal): Promise<SessionTitleObservationResult[]>
  }
  readonly agents: { get(id: SessionId): Agent | undefined }
  readonly archivedSessionIds: readonly SessionId[]
}

/** Resolve one live agent's status for the directory. */
function agentStatusOf(
  agents: DirectoryDeps['agents'],
  id: SessionId,
): SupervisorDirectoryEntry['agentStatus'] {
  const agent = agents.get(id)
  if (agent === undefined) return 'absent'
  return agent.status === 'running' ? 'running' : 'idle'
}

/** Deterministic newest-first ordering, matching the logical corpus. */
function compareRecords(left: SessionRecord, right: SessionRecord): number {
  return right.header.createdAt - left.header.createdAt
    || left.header.id.localeCompare(right.header.id)
}

/**
 * Fold records, live status, archive state, and titles into one bounded page.
 *
 * @param records - live-preferred corpus records (already cloned).
 * @param agents - live Agent registry for the status overlay.
 * @param archivedSessionIds - registry-global archive set.
 * @param titles - latest folded title per session id; absent ids render without a title.
 * @param limit - positive per-call row bound.
 * @returns a deterministically ordered page with its completeness facts.
 */
export function buildDirectory(
  records: readonly SessionRecord[],
  agents: DirectoryDeps['agents'],
  archivedSessionIds: readonly SessionId[],
  titles: ReadonlyMap<SessionId, string>,
  limit: number,
): SupervisorDirectoryResult {
  return buildSortedDirectory(
    [...records].sort(compareRecords),
    agents,
    archivedSessionIds,
    titles,
    limit,
  )
}

/** Fold one already sorted corpus without repeating its ordering work. */
function buildSortedDirectory(
  sorted: readonly SessionRecord[],
  agents: DirectoryDeps['agents'],
  archivedSessionIds: readonly SessionId[],
  titles: ReadonlyMap<SessionId, string>,
  limit: number,
): SupervisorDirectoryResult {
  const archived = new Set(archivedSessionIds)
  const total = sorted.length
  const sessions = sorted.slice(0, limit).map((record): SupervisorDirectoryEntry => {
    const header = record.header
    const title = titles.get(header.id)
    return {
      id: header.id,
      ...title === undefined ? {} : { title },
      ...header.cwd === undefined ? {} : { cwd: header.cwd },
      ...header.parentSession === undefined ? {} : { parentSession: header.parentSession },
      ...header.origin === undefined ? {} : { origin: header.origin },
      ...header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset },
      createdAt: header.createdAt,
      live: record.live,
      persisted: record.persisted,
      agentStatus: agentStatusOf(agents, header.id),
      archived: archived.has(header.id),
    }
  })
  return { sessions, total, truncated: total > limit }
}

/** Fold the latest titles for one bounded id page; failures leave the title absent. */
async function foldTitles(
  sessionQuery: DirectoryDeps['sessionQuery'],
  ids: readonly SessionId[],
  signal?: AbortSignal,
): Promise<Map<SessionId, string>> {
  const titles = new Map<SessionId, string>()
  if (ids.length === 0) return titles
  const results = await sessionQuery.readTitleSnapshots(ids, signal)
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value.title !== undefined) {
      titles.set(result.sessionId, result.value.title.title)
    }
  }
  return titles
}

/**
 * Read the complete live-preferred corpus and fold it into one bounded page.
 *
 * @param deps - Host services the fold needs.
 * @param limit - positive per-call row bound.
 * @param signal - optional cancellation for corpus listing and title folding.
 * @returns a deterministically ordered directory page.
 */
export async function listSupervisorDirectory(
  deps: DirectoryDeps,
  limit: number,
  signal?: AbortSignal,
): Promise<SupervisorDirectoryResult> {
  const records = await deps.sessionQuery.listSessions(signal)
  signal?.throwIfAborted()
  const sorted = [...records].sort(compareRecords)
  const ids = sorted.slice(0, limit).map(record => record.header.id)
  const titles = await foldTitles(deps.sessionQuery, ids, signal)
  signal?.throwIfAborted()
  return buildSortedDirectory(sorted, deps.agents, deps.archivedSessionIds, titles, limit)
}
