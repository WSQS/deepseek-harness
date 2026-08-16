/**
 * Model-facing, Host-injected read-only session-read tool for the dedicated
 * Session Reflector Session.
 *
 * The tool is installed only by the Host runtime into its single dedicated
 * Reflector Session — never by an agent preset — so a copied
 * `session-reflector` preset cannot grant it, and execution fails closed
 * outside that session. It reads one main session through the read-only
 * `sessionQuery.readSession` primitive and never resumes, wakes, writes, or
 * injects anything into the subject session; the fold is a pure function of
 * the committed log.
 *
 * @module @deepseek-ai/dsh-host-session-reflector/read-events-tool
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
// Empty type import carries the `agents` Context merge read by `execute`.
import type {} from '@deepseek-ai/dsh-agent'
import {
  buildReadEvents,
  REFLECTOR_EVENT_TYPES,
} from './reflect.ts'
import type {
  ReadEventsSelection,
  ReflectorEventType,
  ReflectorSignalThresholds,
} from './reflect.ts'

/** Model-facing name of the Host-injected session-read tool. */
export const REFLECTOR_READ_EVENTS_TOOL = 'reflector_read_events'

/** Render-facing structural shape of the read result (ids and enums are plain strings). */
export interface ReadEventsRenderResult {
  readonly mainSessionId: string
  readonly capturedThroughSeq: number | null
  readonly totalEvents: number
  readonly truncated: boolean
  readonly goal: {
    readonly id: string
    readonly revision: number
    readonly objective: string
    readonly phase: string
    readonly blockedReason?: { readonly code: string; readonly message: string }
    readonly maxGoalRounds: number
  } | null
  readonly signals: readonly string[]
  readonly events: readonly {
    readonly seq: number
    readonly type: string
    readonly label: string
    readonly excerpt: string
  }[]
}

/**
 * Format one read fold for the model-facing text view.
 * @param result - bounded, privacy-filtered read fold.
 * @returns one readable analysis block for the Reflector model.
 */
export function renderReadEvents(result: ReadEventsRenderResult): string {
  const head = `[Session reflector read: ${result.events.length} of ${result.totalEvents} events`
    + ` through seq ${result.capturedThroughSeq ?? 'none'}`
    + `${result.truncated ? ', truncated' : ''}]`
  const parts = [head]
  if (result.goal !== null) {
    const blocker = result.goal.phase === 'blocked' && result.goal.blockedReason !== undefined
      ? ` (${result.goal.blockedReason.code}: ${result.goal.blockedReason.message})`
      : ''
    parts.push(`goal: ${result.goal.phase} "${result.goal.objective}"${blocker}`)
  } else {
    parts.push('goal: none')
  }
  parts.push(`signals: ${result.signals.length === 0 ? 'none' : result.signals.join(', ')}`)
  for (const event of result.events) {
    parts.push(event.excerpt === '' ? event.label : `${event.label}\n${event.excerpt}`)
  }
  if (result.events.length === 0) parts.push('(no events in range)')
  return parts.join('\n\n')
}

/** Resolve and validate the read selection from typed arguments. */
function resolveSelection(
  args: ReadEventsArgs,
  maxReadChars: number,
): ReadEventsSelection {
  const range = args.range ?? 'last_n_turns'
  let n = 1
  let fromSeq = 0
  let toSeq = 0
  if (range === 'last_n_turns') {
    if (args.n === undefined || args.n < 1) {
      throw new Error('reflector_read_events: `n` must be a positive integer when range is "last_n_turns"')
    }
    n = args.n
  } else if (range === 'seq_range') {
    if (args.from_seq === undefined || args.to_seq === undefined
      || args.from_seq < 0 || args.from_seq > args.to_seq) {
      throw new Error('reflector_read_events: `from_seq` and `to_seq` must be non-negative integers with from_seq <= to_seq when range is "seq_range"')
    }
    fromSeq = args.from_seq
    toSeq = args.to_seq
  }
  let maxChars = maxReadChars
  if (args.max_chars !== undefined) {
    if (args.max_chars < 1 || args.max_chars > maxReadChars) {
      throw new Error(`reflector_read_events: \`max_chars\` must be an integer between 1 and ${maxReadChars}`)
    }
    maxChars = args.max_chars
  }
  return {
    range,
    n,
    fromSeq,
    toSeq,
    ...args.event_types === undefined ? {} : { eventTypes: args.event_types },
    maxChars,
  }
}

/** Typed argument surface for {@link REFLECTOR_READ_EVENTS_TOOL}. */
type ReadEventsArgs = {
  session_id: string
  range?: 'full' | 'last_n_turns' | 'seq_range'
  n?: number
  from_seq?: number
  to_seq?: number
  event_types?: ReflectorEventType[]
  max_chars?: number
}

/** Read-only session source the tool folds from. */
export interface ReadEventsDeps {
  readonly sessionQuery: {
    readSession(sessionId: SessionId): Promise<SessionLogSnapshot>
  }
}

/**
 * Install the read-only session-read tool into one agent-scoped context.
 *
 * @param ctx - Host context supplying the read-only session source.
 * @param agentCtx - the dedicated reflector's agent-scoped context.
 * @param reflectorSessionId - the exact reflector session id the tool is bound to.
 * @param isReflectorActive - private runtime capability that closes before teardown.
 * @param maxReadChars - validated Config ceiling on the `max_chars` argument.
 * @param thresholds - validated Config signal thresholds.
 */
export function registerReadEventsTool(
  ctx: Context,
  agentCtx: Context,
  reflectorSessionId: SessionId,
  isReflectorActive: () => boolean,
  maxReadChars: number,
  thresholds: ReflectorSignalThresholds,
): void {
  agentCtx.tools.register(defineTool({
    name: REFLECTOR_READ_EVENTS_TOOL,
    description:
      'Read one main session\'s committed events as a bounded, privacy-filtered fold plus deterministic '
      + 'loop-health signals. Use it to inspect a session\'s history, current goal, and health without '
      + 'resuming, waking, or writing the target session. Every excerpt passes a cross-session visibility '
      + 'filter: reasoning blocks, tool-result payloads, tool-call arguments, and image data never appear. '
      + '`range` selects the read window (`last_n_turns` needs `n`; `seq_range` needs `from_seq`/`to_seq`); '
      + '`event_types` restricts which event kinds are returned; `max_chars` bounds each excerpt. The result '
      + 'reports the target session id, the highest seq captured, the total event count, whether any excerpt '
      + 'was truncated, the latest goal (last-wins, null after a clear), the deterministic signals, and the '
      + 'selected events. `goal` and `signals` summarize the complete session log; `events` reflect the '
      + 'selected range. Reading the Reflector Session itself is rejected.',
    parameters: {
      session_id: {
        type: 'string',
        required: true,
        description: 'Session id of the main session whose committed log is read.',
      },
      range: {
        type: 'string',
        enum: ['full', 'last_n_turns', 'seq_range'],
        description: 'Read window; defaults to last_n_turns. last_n_turns selects the n highest turns and excludes events appended before the first turn; a session with no turns returns its complete log.',
      },
      n: {
        type: 'integer',
        description: 'Number of most recent turns to read; required when range is last_n_turns.',
      },
      from_seq: {
        type: 'integer',
        description: 'Inclusive lower seq bound; required when range is seq_range.',
      },
      to_seq: {
        type: 'integer',
        description: 'Inclusive upper seq bound; required when range is seq_range.',
      },
      event_types: {
        type: 'array',
        items: {
          type: 'string',
          enum: [...REFLECTOR_EVENT_TYPES],
        },
        description: 'Subset of event types to return; defaults to every exposed type.',
      },
      max_chars: {
        type: 'integer',
        description: 'Per-excerpt character bound; defaults to, and never exceeds, the configured maximum.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mainSessionId: { type: 'string', required: true },
          capturedThroughSeq: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
          totalEvents: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
          goal: {
            oneOf: [
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  revision: { type: 'integer', required: true },
                  objective: { type: 'string', required: true },
                  phase: { type: 'string', required: true, enum: ['active', 'paused', 'blocked', 'complete'] },
                  blockedReason: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      code: { type: 'string', required: true },
                      message: { type: 'string', required: true },
                    },
                  },
                  maxGoalRounds: { type: 'integer', required: true },
                },
              },
              { type: 'null' },
            ],
            required: true,
          },
          signals: {
            type: 'array',
            required: true,
            items: {
              type: 'string',
              enum: ['goal-blocked', 'turn-blocked', 'turn-error', 'consecutive-failure', 'subagent-unfinished', 'repeat-tool-loop', 'repeat-tool-call'],
            },
          },
          events: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                seq: { type: 'number', required: true },
                type: { type: 'string', required: true, enum: [...REFLECTOR_EVENT_TYPES] },
                label: { type: 'string', required: true },
                excerpt: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderReadEvents(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec.agent
      if (!isReflectorActive()
        || agent === undefined
        || agent.id !== reflectorSessionId
        || ctx.agents.get(reflectorSessionId) !== agent) {
        throw new Error('reflector_read_events is only available to the exact live reflector Agent')
      }
      const targetSessionId = SessionId(args.session_id)
      if (targetSessionId === reflectorSessionId) {
        throw new Error('reflector_read_events cannot read the Reflector Session itself')
      }
      const sessionQuery = ctx.get('sessionQuery') as ReadEventsDeps['sessionQuery'] | undefined
      if (sessionQuery === undefined) {
        throw new Error('reflector_read_events is unavailable: the session-query service is not mounted')
      }
      exec.signal.throwIfAborted()
      const snapshot = await sessionQuery.readSession(targetSessionId)
      const selection = resolveSelection(args, maxReadChars)
      return buildReadEvents(snapshot.session.id, snapshot.events, selection, thresholds)
    },
  }))
}
