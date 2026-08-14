/**
 * System supervisor: a Host-owned control-plane runtime that maintains one
 * dedicated AI Supervisor Session, relays a read-only bounded stream of other
 * sessions' committed activity, and injects controlled live-session commands.
 *
 * The supervisor identity is Host-owned and durable (a persisted session id),
 * never asserted by a log marker or a preset, so an ordinary session cannot
 * claim it and a fork does not inherit it. With the feature disabled — the
 * default — nothing is mounted and the default mode behaves exactly as before.
 *
 * The dedicated session is composed from the shipped `system-supervisor`
 * agent preset through the preset roster; the runtime itself injects no
 * prompt and no identity event.
 *
 * @module @deepseek-ai/dsh-host-system-supervisor
 */

import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, AgentHandle, AgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import { errorChain } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
// Empty type imports carry the Context merges for the reads below.
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-presets'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { SupervisorAuthority } from '@deepseek-ai/dsh-subagent'
import {
  buildObservationMessage,
  DEFAULT_MAX_BATCH_MS,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_OBSERVATION_CHARS,
  DEFAULT_MAX_PENDING_RECORDS,
  DEFAULT_MIN_DELIVERY_INTERVAL_MS,
  ObservationBatcher,
  ObservationRelay,
  observeEvent,
} from './observation.ts'
import type { ObservationDelivery } from './observation.ts'
import { registerDirectoryTool, renderDirectory, SUPERVISOR_LIST_SESSIONS_TOOL } from './directory-tool.ts'
import {
  registerSupervisorCommandTool,
  renderSupervisorCommand,
  SUPERVISOR_SEND_MESSAGE_TOOL,
} from './command-tool.ts'

export {
  buildObservationMessage,
  contentText,
  DEFAULT_MAX_BATCH_MS,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_OBSERVATION_CHARS,
  DEFAULT_MAX_PENDING_RECORDS,
  DEFAULT_MIN_DELIVERY_INTERVAL_MS,
  ObservationBatcher,
  ObservationRelay,
  observeEvent,
  truncate,
} from './observation.ts'
export type {
  ObservationBatcherOptions,
  ObservationDelivery,
  ObservationRecord,
  ObservationRelayOptions,
  SupervisorObservationSource,
  SupervisorObservedKind,
} from './observation.ts'
export {
  buildDirectory,
  DEFAULT_DIRECTORY_LIMIT,
  listSupervisorDirectory,
} from './directory.ts'
export type {
  DirectoryDeps,
  SupervisorDirectoryEntry,
  SupervisorDirectoryResult,
} from './directory.ts'
export { registerDirectoryTool, renderDirectory, SUPERVISOR_LIST_SESSIONS_TOOL }
export type { DirectoryRenderEntry, DirectoryRenderResult } from './directory-tool.ts'
export { registerSupervisorCommandTool, renderSupervisorCommand, SUPERVISOR_SEND_MESSAGE_TOOL }
export type { SupervisorCommandResult } from './command-tool.ts'

/** Cordis plugin name. */
export const name = 'system-supervisor'
/** Services the enabled runtime needs; absent, the plugin never activates. */
export const inject = ['agents', 'sessions', 'settings', 'sessionPersistence', 'agentPresets', 'subagents']

/** Shipped preset the dedicated Supervisor Session is composed from. */
export const SUPERVISOR_PRESET_ID = 'system-supervisor'

/** Settings namespace carrying the Host-owned supervisor session identity. */
export const SUPERVISOR_SETTINGS_NAMESPACE = settingsNamespace('system-supervisor')

/** Host-owned settings record: the exact supervisor session id. */
export interface SupervisorSettings {
  sessionId: string
}

/** Schema of the Host-owned supervisor identity section. */
export const SUPERVISOR_SETTINGS_SCHEMA: z<SupervisorSettings> = z.object({
  sessionId: z.string(),
})

/** Plugin configuration. */
export interface Config {
  /** Master switch; false (the default) leaves the default mode untouched. */
  enabled?: boolean
  /** Optional provider route; pair it with {@link model}, or the deployment default is used. */
  provider?: string
  /** Optional model id; pair it with {@link provider}, or the deployment default is used. */
  model?: string
  /** Flush as soon as this many observations accumulate. */
  maxBatchSize?: number
  /** Flush no later than this many milliseconds after the first observation. */
  maxBatchMs?: number
  /** Per-observation excerpt character budget. */
  maxObservationChars?: number
  /** Upper bound on queued, undelivered observation records before overflow. */
  maxPendingRecords?: number
  /** Minimum time between consecutive relay deliveries. */
  minDeliveryIntervalMs?: number
}

/** Runtime schema for plugin configuration. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
  provider: z.string(),
  model: z.string(),
  maxBatchSize: z.number().min(1).default(DEFAULT_MAX_BATCH_SIZE),
  maxBatchMs: z.number().min(1).default(DEFAULT_MAX_BATCH_MS),
  maxObservationChars: z.number().min(1).default(DEFAULT_MAX_OBSERVATION_CHARS),
  maxPendingRecords: z.number().min(1).default(DEFAULT_MAX_PENDING_RECORDS),
  minDeliveryIntervalMs: z.number().min(1).default(DEFAULT_MIN_DELIVERY_INTERVAL_MS),
})

/**
 * Resolve the supervisor's model route: explicit config, then the default model.
 * @param ctx - Host context supplying the optional deployment default.
 * @param config - validated supervisor configuration.
 * @returns the complete explicit or default Agent route, or an empty route.
 */
export function resolveAgentOptions(ctx: Context, config: Config): AgentOptions {
  if (config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model }
  }
  const selection: ModelSelection | undefined = ctx.get('agentDefaultModel')?.currentSelection()
  return selection === undefined
    ? {}
    : { provider: selection.provider, model: selection.model }
}

/** One live supervisor runtime: identity, the dedicated session, and the relay. */
class SupervisorRuntime {
  private agent: Agent | undefined
  private handle: AgentHandle | undefined
  private readonly batcher: ObservationBatcher
  private readonly relay: ObservationRelay
  private readonly disposeRelay: () => void
  private readonly supervisorAuthority: SupervisorAuthority
  private active = true

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    this.supervisorAuthority = ctx.subagents.mintSupervisorAuthority()
    this.relay = new ObservationRelay({
      /* v8 ignore next -- schema default resolves this; the fallback is defensive */
      maxPendingRecords: config.maxPendingRecords ?? DEFAULT_MAX_PENDING_RECORDS,
      /* v8 ignore next -- schema default resolves this; the fallback is defensive */
      maxDeliveryRecords: config.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE,
      /* v8 ignore next -- schema default resolves this; the fallback is defensive */
      minDeliveryIntervalMs: config.minDeliveryIntervalMs ?? DEFAULT_MIN_DELIVERY_INTERVAL_MS,
      deliver: (delivery) => { this.deliver(delivery) },
    })
    this.batcher = new ObservationBatcher({
      /* v8 ignore next -- schema default resolves this; the fallback is defensive */
      maxBatchSize: config.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE,
      /* v8 ignore next -- schema default resolves this; the fallback is defensive */
      maxBatchMs: config.maxBatchMs ?? DEFAULT_MAX_BATCH_MS,
      deliver: (records) => { for (const record of records) this.relay.push(record) },
    })
    // Root-scoped listener observes every live session's committed appends.
    this.disposeRelay = ctx.on('session/event', (session, event) => { this.observe(session, event) })
  }

  /** Create-or-resume the dedicated supervisor session and arm observation. */
  async start(): Promise<void> {
    const sessionId = await this.loadOrCreateSupervisorId()
    const handle = await this.createOrResume(sessionId)
    this.agent = handle.agent
    this.handle = handle
  }

  /** Stop observation and dispose the live supervisor handle; the session stays durable. */
  async dispose(): Promise<void> {
    if (!this.active) return
    this.active = false
    this.disposeRelay()
    this.batcher.dispose()
    this.relay.dispose()
    this.ctx.subagents.revokeSupervisorAuthority(this.supervisorAuthority)
    this.agent = undefined
    const handle = this.handle
    this.handle = undefined
    await handle?.dispose()
  }

  private observe(session: Session, event: SessionEvent): void {
    const agent = this.agent
    /* v8 ignore next -- events landing before the async start arms are dropped */
    if (agent === undefined) return
    /* v8 ignore next -- schema defaults resolve this; the fallback is defensive */
    const budget = this.config.maxObservationChars ?? DEFAULT_MAX_OBSERVATION_CHARS
    const record = observeEvent(session, event, agent.id, budget)
    if (record === undefined) return
    this.batcher.push(record)
  }

  private deliver(delivery: ObservationDelivery): void {
    const agent = this.agent
    /* v8 ignore next -- the relay only delivers once an agent is armed */
    if (agent === undefined) return
    // `followup` wakes the driver: only a real batch starts a turn, never
    // session creation or resume itself.
    agent.followup(buildObservationMessage(delivery.records, delivery.dropped))
  }

  /** Read the Host-owned identity, minting and persisting one on first use. */
  private async loadOrCreateSupervisorId(): Promise<SessionId> {
    const scope = this.ctx.settings.register(SUPERVISOR_SETTINGS_NAMESPACE, SUPERVISOR_SETTINGS_SCHEMA, {
      base: { sessionId: '' },
      applies: 'restart',
    })
    const current = scope.get().sessionId
    if (current !== '') return SessionId(current)
    const id = SessionId(randomUUID())
    await scope.update({ sessionId: id })
    return id
  }

  /** Restore the persisted session, or create it fresh under the same identity. */
  private async createOrResume(sessionId: SessionId): Promise<AgentHandle> {
    const agentOptions = resolveAgentOptions(this.ctx, this.config)
    const existing = (await this.ctx.sessionPersistence.list()).find(header => header.id === sessionId)
    if (existing !== undefined) {
      /* v8 ignore next -- creation always records the preset; the fallback serves legacy sessions */
      const presetId = existing.agentPreset ?? SUPERVISOR_PRESET_ID
      return this.ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions,
        setup: agentCtx => this.mountPreset(agentCtx, presetId, sessionId),
      })
    }
    return this.ctx.agents.create({
      sessionId,
      meta: { agentPreset: SUPERVISOR_PRESET_ID, cwd: await this.supervisorCwd() },
      agentOptions,
      setup: agentCtx => this.mountPreset(agentCtx, SUPERVISOR_PRESET_ID, sessionId),
    })
  }

  /** Compose the dedicated session from its preset and install its Host-only tools. */
  private async mountPreset(agentCtx: Context, presetId: string, sessionId: SessionId): Promise<void> {
    await this.ctx.agentPresets.mount(agentCtx, presetId)
    const isSupervisorActive = (): boolean => this.active
    registerDirectoryTool(this.ctx, agentCtx, sessionId, isSupervisorActive)
    registerSupervisorCommandTool(
      this.ctx,
      agentCtx,
      sessionId,
      this.supervisorAuthority,
      isSupervisorActive,
    )
  }

  /** A stable, GUI-visible workspace directory for the dedicated session. */
  private async supervisorCwd(): Promise<string> {
    const path = dshHomePath('workspaces', SUPERVISOR_PRESET_ID)
    await mkdir(path, { recursive: true })
    return path
  }
}

/**
 * Mount the system supervisor. Disabled by default: with `enabled` false the
 * plugin returns without injecting anything, so the default mode is unchanged.
 * @param ctx - Cordis context carrying the injected services.
 * @param config - validated {@link Config}.
 */
export function apply(ctx: Context, config: Config): void {
  if (config.enabled !== true) return
  const runtime = new SupervisorRuntime(ctx, config)
  ctx.effect(() => {
    const settled = runtime.start().then(undefined, async (error: unknown) => {
      /* v8 ignore next 6 -- startup failure and cleanup failure are defensive logging paths */
      ctx.logger.warn('system-supervisor: startup failed: %s', errorChain(error))
      try {
        await runtime.dispose()
      } catch (cleanupError: unknown) {
        ctx.logger.warn('system-supervisor: startup cleanup failed: %s', errorChain(cleanupError))
      }
    })
    return async () => {
      await settled
      await runtime.dispose()
    }
  }, 'systemSupervisor.runtime()')
}
