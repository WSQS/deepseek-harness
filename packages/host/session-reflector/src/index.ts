/**
 * Session Reflector: a Host-owned control-plane runtime that maintains one
 * dedicated read-only analysis Session and injects two Host-only read tools
 * into it.
 *
 * The reflector identity is Host-owned and durable (a persisted session id
 * plus validated dedicated-session metadata), never asserted by a log marker
 * or a preset, so an ordinary session cannot claim it and a fork does not
 * inherit it. The feature is disabled by default, so nothing is mounted and
 * ordinary behavior remains unchanged.
 *
 * The reflector is strictly read-only toward every subject session: both tools
 * fold committed logs and directory state through the read-only session-query
 * primitive and never resume, wake, write, follow up, or inject into another
 * session. The reflector's only durable output is its own session log. The
 * dedicated session is composed from the shipped `session-reflector` agent
 * preset through the preset roster; the runtime itself injects no prompt and
 * no identity event.
 *
 * @module @deepseek-ai/dsh-host-session-reflector
 */

import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, AgentHandle, AgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
// Empty type imports carry the Context merges for the reads below.
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-presets'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { registerListSessionsTool } from './list-sessions-tool.ts'
import { registerReadEventsTool } from './read-events-tool.ts'
import type { ReflectorSignalThresholds } from './reflect.ts'

export {
  buildReadEvents,
  foldSignals,
  REFLECTOR_EVENT_TYPES,
} from './reflect.ts'
export type {
  ReadEventsResult,
  ReadEventsSelection,
  ReflectorEventEntry,
  ReflectorEventType,
  ReflectorRange,
  ReflectorSignal,
  ReflectorSignalThresholds,
} from './reflect.ts'
export {
  REFLECTOR_READ_EVENTS_TOOL,
  registerReadEventsTool,
  renderReadEvents,
} from './read-events-tool.ts'
export type { ReadEventsRenderResult } from './read-events-tool.ts'
export {
  REFLECTOR_LIST_SESSIONS_TOOL,
  registerListSessionsTool,
  renderReflectorDirectory,
} from './list-sessions-tool.ts'
export type { ReflectorDirectoryRenderResult } from './list-sessions-tool.ts'

/** Cordis plugin name. */
export const name = 'session-reflector'
/** Services the enabled runtime needs; absent, the plugin never activates. */
export const inject = ['agents', 'sessions', 'settings', 'sessionPersistence', 'agentPresets']

/** Shipped preset the dedicated Reflector Session is composed from. */
export const REFLECTOR_PRESET_ID = 'session-reflector'

/** Settings namespace carrying the Host-owned reflector session identity. */
export const REFLECTOR_SETTINGS_NAMESPACE = settingsNamespace('session-reflector')

/** Host-owned settings record: the exact reflector session id. */
export interface ReflectorSettings {
  sessionId: string
}

/** Schema of the Host-owned reflector identity section. */
export const REFLECTOR_SETTINGS_SCHEMA: z<ReflectorSettings> = z.object({
  sessionId: z.string(),
})

/** Default per-excerpt read budget when the caller names none. */
export const DEFAULT_MAX_READ_CHARS = 4000
/** Default consecutive failing-turn bound. */
export const DEFAULT_CONSECUTIVE_FAILURE_TURNS = 3
/** Default injected reminder bound. */
export const DEFAULT_REPEAT_REMINDER_COUNT = 3
/** Default consecutive identical tool-call bound. */
export const DEFAULT_REPEAT_TOOL_CALL_COUNT = 3

/** Plugin configuration. */
export interface Config {
  /** Master switch; false (the default) leaves the default mode untouched. */
  enabled?: boolean
  /** Optional provider route; pair it with {@link model}, or the deployment default is used. */
  provider?: string
  /** Optional model id; pair it with {@link provider}, or the deployment default is used. */
  model?: string
  /** Ceiling on the read tool's per-excerpt `max_chars` argument. */
  maxReadChars?: number
  /** Consecutive blocked/error/max-token turns (no human message between) that signal a failure loop. */
  consecutiveFailureTurns?: number
  /** Injected `repeat-tool-reminder` notices that signal a reminder loop. */
  repeatReminderCount?: number
  /** Consecutive identical tool calls that signal a repeat-call loop. */
  repeatToolCallCount?: number
}

/** Runtime schema for plugin configuration. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
  provider: z.string(),
  model: z.string(),
  maxReadChars: z.number().step(1).min(1).default(DEFAULT_MAX_READ_CHARS),
  consecutiveFailureTurns: z.number().step(1).min(1).default(DEFAULT_CONSECUTIVE_FAILURE_TURNS),
  repeatReminderCount: z.number().step(1).min(1).default(DEFAULT_REPEAT_REMINDER_COUNT),
  repeatToolCallCount: z.number().step(1).min(2).default(DEFAULT_REPEAT_TOOL_CALL_COUNT),
})

/**
 * Resolve the reflector's complete model route: explicit config, then the
 * deployment default. A partial override or absent route fails during startup.
 * @param ctx - Host context supplying the optional deployment default.
 * @param config - validated reflector configuration.
 * @returns the complete explicit or default Agent route.
 * @throws when only one override field is set or no complete route is available.
 */
export function resolveAgentOptions(ctx: Context, config: Config): AgentOptions {
  const hasProvider = config.provider !== undefined
  const hasModel = config.model !== undefined
  if (hasProvider !== hasModel) {
    throw new Error('session-reflector: provider and model must be configured together')
  }
  if (config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model }
  }
  const selection: ModelSelection | undefined = ctx.get('agentDefaultModel')?.currentSelection()
  if (selection === undefined) {
    throw new Error('session-reflector: no complete model route is configured')
  }
  return { provider: selection.provider, model: selection.model }
}

/** Reject a settings id redirected to a persisted session with another provenance. */
function assertReflectorHeader(header: SessionHeader, expectedCwd: string): void {
  const mismatches: string[] = []
  if (header.agentPreset !== REFLECTOR_PRESET_ID) {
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
      `session-reflector: persisted settings id "${header.id}" does not identify `
      + `the dedicated Reflector Session (${details})`,
    )
  }
}

/** One live reflector runtime: identity, the dedicated session, and its tools. */
class ReflectorRuntime {
  private agent: Agent | undefined
  private handle: AgentHandle | undefined
  private active = true
  private disposal: Promise<void> | undefined
  private startupSettled: Promise<void> = Promise.resolve()
  private readonly disposeOwnerSignal: () => void
  private readonly maxReadChars: number
  private readonly thresholds: ReflectorSignalThresholds

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    /* v8 ignore next -- schema default resolves this; the fallback is defensive */
    this.maxReadChars = config.maxReadChars ?? DEFAULT_MAX_READ_CHARS
    this.thresholds = {
      /* v8 ignore next -- schema default resolves this; the fallback is defensive */
      consecutiveFailureTurns: config.consecutiveFailureTurns ?? DEFAULT_CONSECUTIVE_FAILURE_TURNS,
      /* v8 ignore next -- schema default resolves this; the fallback is defensive */
      repeatReminderCount: config.repeatReminderCount ?? DEFAULT_REPEAT_REMINDER_COUNT,
      /* v8 ignore next -- schema default resolves this; the fallback is defensive */
      repeatToolCallCount: config.repeatToolCallCount ?? DEFAULT_REPEAT_TOOL_CALL_COUNT,
    }
    const ownerFiber = ctx.fiber
    // Cordis reports owner disposal before a still-loading plugin can unwind its
    // effects. Close root admission at that synchronous notification.
    this.disposeOwnerSignal = ctx.on('internal/plugin', (fiber) => {
      if (fiber === ownerFiber) this.closeAdmission()
    })
  }

  /** Create-or-resume the dedicated reflector session and arm its tools. */
  start(): Promise<void> {
    const operation = this.startOnce()
    this.startupSettled = operation.then(() => undefined, () => undefined)
    return operation
  }

  /** Perform the one startup transaction, retaining the handle published after setup. */
  private async startOnce(): Promise<void> {
    const sessionId = await this.loadOrCreateReflectorId()
    const handle = await this.createOrResume(sessionId)
    this.handle = handle
    if (!this.active) return
    if (this.agent !== handle.agent) {
      throw new Error('session-reflector: published Agent was not captured')
    }
  }

  /** Capture the exact published root before `agent/session-start`. */
  private publishRoot(agent: Agent): void {
    if (!this.active) {
      agent.cancel({ kind: 'disposed' })
      return
    }
    /* v8 ignore next 2 -- AgentLoop announces this setup scope's exact Agent once. */
    if (this.agent !== undefined) {
      throw new Error('session-reflector: runtime root was already published')
    }
    this.agent = agent
  }

  /** Close tool admission synchronously; repeated closure is a no-op. */
  private closeAdmission(): void {
    if (!this.active) return
    this.active = false
    this.agent = undefined
  }

  /** Close admission and dispose the live Reflector handle; callers join one transaction. */
  dispose(): Promise<void> {
    this.closeAdmission()
    return this.disposal ??= this.disposeOnce()
  }

  /** Complete the one teardown transaction while preserving independent failures. */
  private async disposeOnce(): Promise<void> {
    const errors: unknown[] = []
    try {
      this.disposeOwnerSignal()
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
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'session-reflector teardown failed')
  }

  /** Read the Host-owned identity, minting and persisting one on first use. */
  private async loadOrCreateReflectorId(): Promise<SessionId> {
    const scope = this.ctx.settings.register(REFLECTOR_SETTINGS_NAMESPACE, REFLECTOR_SETTINGS_SCHEMA, {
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
    const expectedCwd = await this.reflectorCwd()
    const existing = (await this.ctx.sessionPersistence.list()).find(header => header.id === sessionId)
    // The application root owns the handle structurally, so plugin unload cannot
    // race the handle's own release.
    const agents = this.ctx.root.agents
    if (existing !== undefined) {
      assertReflectorHeader(existing, expectedCwd)
      return agents.resume({
        resumeSessionId: sessionId,
        agentOptions,
        setup: agentCtx => this.mountPreset(agentCtx, REFLECTOR_PRESET_ID, sessionId),
      })
    }
    return agents.create({
      sessionId,
      meta: { agentPreset: REFLECTOR_PRESET_ID, cwd: expectedCwd },
      agentOptions,
      setup: agentCtx => this.mountPreset(agentCtx, REFLECTOR_PRESET_ID, sessionId),
    })
  }

  /** Compose the dedicated session, capture publication, and install its Host-only tools. */
  private async mountPreset(agentCtx: Context, presetId: string, sessionId: SessionId): Promise<void> {
    agentCtx.on('agent/created', ({ agent }) => { this.publishRoot(agent) })
    await this.ctx.agentPresets.mount(agentCtx, presetId)
    const isReflectorActive = (): boolean => this.active
    registerReadEventsTool(this.ctx, agentCtx, sessionId, isReflectorActive, this.maxReadChars, this.thresholds)
    registerListSessionsTool(this.ctx, agentCtx, sessionId, isReflectorActive)
  }

  /** A stable, GUI-visible workspace directory for the dedicated session. */
  private async reflectorCwd(): Promise<string> {
    const path = dshHomePath('workspaces', REFLECTOR_PRESET_ID)
    await mkdir(path, { recursive: true })
    return path
  }
}

/**
 * Mount the Session Reflector. Disabled by default: with `enabled` false the
 * plugin returns without injecting anything, so the default mode is unchanged.
 * @param ctx - Cordis context carrying the injected services.
 * @param config - validated {@link Config}.
 * @returns after the dedicated session is ready, or rejects after rollback.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (config.enabled !== true) return
  const runtime = new ReflectorRuntime(ctx, config)
  const startup = ctx.effect(async function* () {
    await runtime.start()
    yield () => runtime.dispose()
  }, 'sessionReflector.startup()')
  try {
    await startup
  } catch (startupError: unknown) {
    try {
      await runtime.dispose()
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [startupError, cleanupError],
        'session-reflector startup failed and its rollback also failed',
      )
    }
    throw startupError
  }
}
