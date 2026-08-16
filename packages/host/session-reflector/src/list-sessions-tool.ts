/**
 * Model-facing, Host-injected read-only directory tool for the dedicated
 * Session Reflector Session.
 *
 * The tool is installed only by the Host runtime into its single dedicated
 * Reflector Session — never by an agent preset — so a copied
 * `session-reflector` preset cannot grant it, and execution fails closed
 * outside that session. It reuses the system supervisor's bounded, newest-first
 * directory fold and never resumes, wakes, or writes any listed session.
 *
 * @module @deepseek-ai/dsh-host-session-reflector/list-sessions-tool
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session'
// Empty type import carries the `agents` Context merge read by `execute`.
import type {} from '@deepseek-ai/dsh-agent'
import {
  DEFAULT_DIRECTORY_LIMIT,
  listSupervisorDirectory,
} from '@deepseek-ai/dsh-host-system-supervisor'
import type { DirectoryDeps } from '@deepseek-ai/dsh-host-system-supervisor'

/** Model-facing name of the Host-injected directory tool. */
export const REFLECTOR_LIST_SESSIONS_TOOL = 'reflector_list_sessions'

/** Render-facing structural shape of one directory page (ids are plain strings). */
export interface ReflectorDirectoryRenderResult {
  readonly total: number
  readonly truncated: boolean
  readonly sessions: readonly {
    readonly id: string
    readonly title?: string
    readonly cwd?: string
    readonly parentSession?: string
    readonly origin?: 'subagent'
    readonly agentPreset?: string
    readonly createdAt: number
    readonly live: boolean
    readonly persisted: boolean
    readonly agentStatus: 'running' | 'idle' | 'absent'
    readonly archived: boolean
  }[]
}

/**
 * Format one directory page for the model-facing text view.
 * @param result - bounded directory page and corpus metadata.
 * @returns one readable directory block for the Reflector model.
 */
export function renderReflectorDirectory(result: ReflectorDirectoryRenderResult): string {
  const head = `[Session reflector directory: ${result.sessions.length} of ${result.total} sessions${result.truncated ? ', truncated' : ''}]`
  if (result.sessions.length === 0) return `${head}\n(no sessions)`
  const rows = result.sessions.map((entry) => {
    const parts = [
      entry.id,
      `agentStatus=${entry.agentStatus}`,
      `live=${String(entry.live)}`,
      `persisted=${String(entry.persisted)}`,
      `archived=${String(entry.archived)}`,
      `createdAt=${String(entry.createdAt)}`,
    ]
    if (entry.agentPreset !== undefined) parts.push(`agentPreset=${entry.agentPreset}`)
    if (entry.origin !== undefined) parts.push(`origin=${entry.origin}`)
    if (entry.parentSession !== undefined) {
      const relation = entry.origin === 'subagent' ? 'direct subagent parent' : 'possible fork lineage'
      parts.push(`parentSession=${entry.parentSession} (${relation})`)
    }
    if (entry.title !== undefined) parts.push(`— ${entry.title}`)
    if (entry.cwd !== undefined) parts.push(`@ ${entry.cwd}`)
    return parts.join(' ')
  })
  return [head, ...rows].join('\n')
}

/**
 * Install the read-only directory tool into one agent-scoped context.
 *
 * @param ctx - Host context supplying the read sources (session-query, the
 * live Agent registry, and the workspace archive set).
 * @param agentCtx - the dedicated reflector's agent-scoped context.
 * @param reflectorSessionId - the exact reflector session id the tool is bound to.
 * @param isReflectorActive - private runtime capability that closes before teardown.
 */
export function registerListSessionsTool(
  ctx: Context,
  agentCtx: Context,
  reflectorSessionId: SessionId,
  isReflectorActive: () => boolean,
): void {
  agentCtx.tools.register(defineTool({
    name: REFLECTOR_LIST_SESSIONS_TOOL,
    description:
      'List every session across all workspaces of this Host — live and persisted, top-level and '
      + 'subagent — as a bounded, newest-first, read-only directory. Use it to discover the sessions '
      + 'you can read with reflector_read_events. It never resumes, wakes, or writes any listed '
      + 'session, and reads no subject log beyond its title. Each row carries id, optional title, cwd, '
      + 'parentSession, origin, and agentPreset, creation time, live/persisted flags, agent status '
      + '(running, idle, or absent), and archived state. A parentSession is the direct subagent parent '
      + 'only when origin is subagent; otherwise it may denote fork lineage. The result also reports '
      + 'total and whether the bound truncated the page.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
          sessions: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string' },
                cwd: { type: 'string' },
                parentSession: { type: 'string' },
                origin: { type: 'string', enum: ['subagent'] },
                agentPreset: { type: 'string' },
                createdAt: { type: 'number', required: true },
                live: { type: 'boolean', required: true },
                persisted: { type: 'boolean', required: true },
                agentStatus: { type: 'string', enum: ['running', 'idle', 'absent'], required: true },
                archived: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderReflectorDirectory(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const agent = exec.agent
      if (!isReflectorActive()
        || agent === undefined
        || agent.id !== reflectorSessionId
        || ctx.agents.get(reflectorSessionId) !== agent) {
        throw new Error('reflector_list_sessions is only available to the exact live reflector Agent')
      }
      const sessionQuery = ctx.get('sessionQuery') as DirectoryDeps['sessionQuery'] | undefined
      if (sessionQuery === undefined) {
        throw new Error('reflector_list_sessions is unavailable: the session-query service is not mounted')
      }
      const workspaceRegistry = ctx.get('workspaceRegistry') as { archivedSessionIds: readonly SessionId[] } | undefined
      return listSupervisorDirectory({
        sessionQuery,
        agents: ctx.agents,
        archivedSessionIds: workspaceRegistry?.archivedSessionIds ?? [],
      }, DEFAULT_DIRECTORY_LIMIT, exec.signal)
    },
  }))
}
