/**
 * System supervisor: a Host-owned control-plane runtime that maintains one
 * dedicated AI Supervisor Session, relays a read-only bounded stream of other
 * sessions' committed activity, and injects controlled live-session commands.
 *
 * The supervisor identity is Host-owned and durable (a persisted session id
 * plus validated dedicated-session metadata), never asserted by a log marker
 * or a preset, so an ordinary session cannot claim it and a fork does not
 * inherit it. The feature is disabled by default, so nothing is mounted and
 * ordinary behavior remains unchanged.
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
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
// Empty type imports carry the Context merges for the reads below.
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-presets'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { SupervisorFollowupCapability } from '@deepseek-ai/dsh-subagent'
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
  DEFAULT_MAX_BATCH_MS,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_OBSERVATION_CHARS,
  DEFAULT_MAX_PENDING_RECORDS,
  DEFAULT_MIN_DELIVERY_INTERVAL_MS,
  ObservationBatcher,
  ObservationRelay,
  observationContentText,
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
 * Resolve the supervisor's complete model route: explicit config, then the
 * deployment default. A partial override or absent route fails during startup
 * instead of deferring the error until the first observation wakes the Agent.
 * @param ctx - Host context supplying the optional deployment default.
 * @param config - validated supervisor configuration.
 * @returns the complete explicit or default Agent route.
 * @throws when only one override field is set or no complete route is available.
 */
export function resolveAgentOptions(ctx: Context, config: Config): AgentOptions {
  const hasProvider = config.provider !== undefined
  const hasModel = config.model !== undefined
  if (hasProvider !== hasModel) {
    throw new Error('system-supervisor: provider and model must be configured together')
  }
  if (config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model }
  }
  const selection: ModelSelection | undefined = ctx.get('agentDefaultModel')?.currentSelection()
  if (selection === undefined) {
    throw new Error('system-supervisor: no complete model route is configured')
  }
  return { provider: selection.provider, model: selection.model }
}

/** Reject a settings id redirected to a persisted session with another provenance. */
function assertSupervisorHeader(header: SessionHeader, expectedCwd: string): void {
  const mismatches: string[] = []
  if (header.agentPreset !== SUPERVISOR_PRESET_ID) {
    mismatches.push(`agentPreset=${JSON.stringify(header.agentPreset)}`)
  }
  if (header.cwd !== expectedCwd) mismatches.push(`cwd=${JSON.stringify(header.cwd)}`)
  if (header.parentSession !== undefined) {
    mismatches.push(`parentSession=${JSON.stringify(header.parentSession)}`)
  }
  if (header.seedLength !== undefined) mismatches.push(`seedLength=${String(header.seedLength)}`)
  if (header.origin !== undefined) mismatches.push(`origin=${JSON.stringify(header.origin)}`)
  if (header.delegationDepth !== undefined && header.delegationDepth !== 0) {
    mismatches.push(`delegationDepth=${String(header.delegationDepth)}`)
  }
  if (mismatches.length > 0) {
    const details = mismatches.join(', ')
    throw new Error(
      `system-supervisor: persisted settings id "${header.id}" does not identify `
      + `the dedicated Supervisor Session (${details})`,
    )
  }
}

/** One live supervisor runtime: identity, the dedicated session, and the relay. */
class SupervisorRuntime {
  private agent: Agent | undefined
  private handle: AgentHandle | undefined
  private readonly batcher: ObservationBatcher
  private readonly relay: ObservationRelay
  private readonly disposeRelay: () => void
  private readonly disposeOwnerSignal: () => void
  private supervisorFollowup: SupervisorFollowupCapability | undefined
  private closingAgent: Agent | undefined
  private descendantDrain: Promise<void> | undefined
  private active = true
  private disposal: Promise<void> | undefined
  private startupSettled: Promise<void> = Promise.resolve()

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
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
    const ownerFiber = ctx.fiber
    // Cordis reports owner disposal before a still-loading plugin can unwind its
    // effects. Close root work and admission at that synchronous notification.
    this.disposeOwnerSignal = ctx.on('internal/plugin', (fiber) => {
      if (fiber === ownerFiber) this.closeAdmission()
    })
  }

  /** Create-or-resume the dedicated supervisor session and arm observation. */
  start(): Promise<void> {
    const operation = this.startOnce()
    this.startupSettled = operation.then(() => undefined, () => undefined)
    return operation
  }

  /** Perform the one startup transaction, retaining the handle published after setup. */
  private async startOnce(): Promise<void> {
    const sessionId = await this.loadOrCreateSupervisorId()
    const handle = await this.createOrResume(sessionId)
    this.handle = handle
    if (!this.active) return
    if (this.agent !== handle.agent || this.supervisorFollowup === undefined) {
      throw new Error('system-supervisor: published Agent was not captured with its follow-up capability')
    }
  }

  /** Capture the exact published root and bind authority before `agent/session-start`. */
  private publishRoot(agent: Agent): void {
    if (!this.active) {
      this.closePublishedRoot(agent)
      return
    }
    /* v8 ignore next 3 -- AgentLoop announces this setup scope's exact Agent once. */
    if (this.agent !== undefined || this.supervisorFollowup !== undefined) {
      throw new Error('system-supervisor: runtime root was already published')
    }
    const supervisorFollowup = this.ctx.subagents.createSupervisorFollowup(agent)
    this.supervisorFollowup = supervisorFollowup
    this.agent = agent
  }

  /** Stop one published root and open its descendant cutoff exactly once. */
  private closePublishedRoot(agent: Agent): void {
    /* v8 ignore next -- one dedicated runtime publishes one exact root. */
    if (this.closingAgent === agent) return
    /* v8 ignore next -- AgentLoop cannot publish a second root for this setup. */
    if (this.closingAgent !== undefined) throw new Error('system-supervisor: multiple runtime roots entered teardown')
    this.closingAgent = agent
    agent.cancel({ kind: 'disposed' })
    const descendantDrain = this.ctx.subagents.drainContinuableDescendants([agent])
    this.descendantDrain = descendantDrain
    // A root may publish after disposal has started and while startup is still
    // settling; observe an early rejection until the teardown transaction joins it.
    void descendantDrain.catch(() => undefined)
  }

  /** Close root work plus command and observation admission synchronously; repeated closure is a no-op. */
  private closeAdmission(): void {
    if (!this.active) return
    this.active = false
    const agent = this.agent
    this.agent = undefined
    this.supervisorFollowup?.dispose()
    this.supervisorFollowup = undefined
    if (agent !== undefined) this.closePublishedRoot(agent)
  }

  /** Drain continuable descendants and dispose the live Supervisor handle; callers join one transaction. */
  dispose(): Promise<void> {
    this.closeAdmission()
    return this.disposal ??= this.disposeOnce()
  }

  /** Complete the one teardown transaction while preserving independent failures. */
  private async disposeOnce(): Promise<void> {
    const errors: unknown[] = []
    const descendantDrain = this.descendantDrain
    const disposers = [
      this.disposeOwnerSignal,
      this.disposeRelay,
      () => { this.batcher.dispose() },
      () => { this.relay.dispose() },
    ]
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (error: unknown) {
        errors.push(error)
      }
    }
    try {
      await descendantDrain
    } catch (error: unknown) {
      errors.push(error)
    }
    await this.startupSettled
    const handle = this.handle
    this.handle = undefined
    try {
      await handle?.dispose()
    } catch (error: unknown) {
      errors.push(error)
    } finally {
      this.closingAgent = undefined
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'system-supervisor teardown failed')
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
    const expectedCwd = await this.supervisorCwd()
    const existing = (await this.ctx.sessionPersistence.list()).find(header => header.id === sessionId)
    // The application root owns the handle structurally. Plugin unload must run
    // this runtime's ordered descendant drain before the handle effects unwind.
    const agents = this.ctx.root.agents
    if (existing !== undefined) {
      assertSupervisorHeader(existing, expectedCwd)
      return agents.resume({
        resumeSessionId: sessionId,
        agentOptions,
        setup: agentCtx => this.mountPreset(agentCtx, SUPERVISOR_PRESET_ID, sessionId),
      })
    }
    return agents.create({
      sessionId,
      meta: { agentPreset: SUPERVISOR_PRESET_ID, cwd: expectedCwd },
      agentOptions,
      setup: agentCtx => this.mountPreset(agentCtx, SUPERVISOR_PRESET_ID, sessionId),
    })
  }

  /** Compose the dedicated session, capture publication, and install its Host-only tools. */
  private async mountPreset(agentCtx: Context, presetId: string, sessionId: SessionId): Promise<void> {
    agentCtx.on('agent/created', ({ agent }) => { this.publishRoot(agent) })
    await this.ctx.agentPresets.mount(agentCtx, presetId)
    const isSupervisorActive = (): boolean => this.active
    registerDirectoryTool(this.ctx, agentCtx, sessionId, isSupervisorActive)
    registerSupervisorCommandTool(
      this.ctx,
      agentCtx,
      sessionId,
      () => this.supervisorFollowup,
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
 * @returns after the dedicated session is ready, or rejects after rollback.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (config.enabled !== true) return
  const runtime = new SupervisorRuntime(ctx, config)
  const startup = ctx.effect(async function* () {
    await runtime.start()
    yield () => runtime.dispose()
  }, 'systemSupervisor.startup()')
  try {
    await startup
  } catch (startupError: unknown) {
    try {
      await runtime.dispose()
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [startupError, cleanupError],
        'system-supervisor startup failed and its rollback also failed',
      )
    }
    throw startupError
  }
}
