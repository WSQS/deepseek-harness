/**
 * Read-only deterministic session fold for the Session Reflector.
 *
 * The fold lifts a main session's committed raw log into one bounded,
 * privacy-filtered page plus a deterministic set of loop-health signals. It
 * never mutates the observed session: `goal`, `signals`, and `events` are all
 * pure functions of the supplied event log, so the result is reconstructable
 * from the source session alone. Reasoning blocks, tool-result payloads,
 * tool-call arguments, and image data stay in the source session.
 *
 * @module @deepseek-ai/dsh-host-session-reflector/reflect
 */

import { visibleCrossSessionText } from '@deepseek-ai/dsh-llm'
import { foldGoal } from '@deepseek-ai/dsh-goal'
import type { FoldedGoal, GoalSnapshot } from '@deepseek-ai/dsh-goal'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
// The value import also carries the `subagent-settled` message-source merge the
// user-message excerpt and the subagent-unfinished signal narrow on.
import { SUBAGENT_SETTLED_FINISHED_MARKER } from '@deepseek-ai/dsh-subagent'

/** Event types the reflector exposes to the model; every other type is private. */
export const REFLECTOR_EVENT_TYPES = [
  'user/message',
  'assistant/message',
  'tool/call',
  'goal/change',
  'turn/start',
  'turn/end',
] as const

/** One selectable event type from {@link REFLECTOR_EVENT_TYPES}. */
export type ReflectorEventType = typeof REFLECTOR_EVENT_TYPES[number]

/** Read window selectors. */
export type ReflectorRange = 'full' | 'last_n_turns' | 'seq_range'

/** Deterministic loop-health signal names, in fold order. */
export type ReflectorSignal =
  | 'goal-blocked'
  | 'turn-blocked'
  | 'turn-error'
  | 'consecutive-failure'
  | 'subagent-unfinished'
  | 'repeat-tool-loop'
  | 'repeat-tool-call'

/** Validated signal thresholds; every field is a Config field, never hardcoded. */
export interface ReflectorSignalThresholds {
  /** Consecutive blocked/error/max-token turns (no human message between) that raise a signal. */
  readonly consecutiveFailureTurns: number
  /** Injected `repeat-tool-reminder` notices that raise a signal. */
  readonly repeatReminderCount: number
  /** Consecutive identical tool calls that raise a signal. */
  readonly repeatToolCallCount: number
}

/** One exposed event row; `label` carries the route and `excerpt` the visible text. */
export interface ReflectorEventEntry {
  readonly seq: number
  readonly type: ReflectorEventType
  readonly label: string
  readonly excerpt: string
}

/** One complete read-events fold result. */
export interface ReadEventsResult {
  /** The session whose log was folded. */
  readonly mainSessionId: string
  /** Highest seq included in the selected range, or null for an empty selection. */
  readonly capturedThroughSeq: number | null
  /** Total events in the complete session log. */
  readonly totalEvents: number
  /** Whether at least one returned excerpt was shortened to the character budget. */
  readonly truncated: boolean
  /** Latest goal snapshot (last-wins; null after a clear tombstone or before a create). */
  readonly goal: GoalSnapshot | null
  /** Deterministic loop-health signals over the complete session log. */
  readonly signals: ReflectorSignal[]
  /** Selected events over the requested range, type filter, and character budget. */
  readonly events: ReflectorEventEntry[]
}

/** Character-bound one text excerpt. */
function bound(text: string, budget: number): { text: string; truncated: boolean } {
  if (text.length <= budget) return { text, truncated: false }
  return { text: `${text.slice(0, Math.max(0, budget - 1))}…`, truncated: true }
}

/** Whether one `subagent-settled` account is the completed-child wording. */
function isFinishedSettlement(summary: string): boolean {
  return summary.includes(SUBAGENT_SETTLED_FINISHED_MARKER)
}

/** Reduce one event to its visible excerpt and route label, or undefined for a private type. */
function excerptOf(
  event: SessionEvent,
  budget: number,
): { type: ReflectorEventType; label: string; excerpt: string; truncated: boolean } | undefined {
  switch (event.type) {
    case 'user/message': {
      let excerpt = visibleCrossSessionText(event.data.content)
      // A runtime-authored settlement carries its account on the source, not the content.
      if (excerpt === '' && event.data.source.kind === 'subagent-settled') {
        excerpt = event.data.source.summary
      }
      const bounded = bound(excerpt, budget)
      return {
        type: 'user/message',
        label: `[user ${event.data.source.kind} #${String(event.seq)}]`,
        excerpt: bounded.text,
        truncated: bounded.truncated,
      }
    }
    case 'assistant/message': {
      const bounded = bound(visibleCrossSessionText(event.data.message.content), budget)
      return {
        type: 'assistant/message',
        label: `[assistant #${String(event.seq)} turn ${String(event.data.turn)}]`,
        excerpt: bounded.text,
        truncated: bounded.truncated,
      }
    }
    case 'tool/call':
      return {
        type: 'tool/call',
        label: `[tool-call ${event.data.name} #${String(event.seq)}]`,
        excerpt: '',
        truncated: false,
      }
    case 'goal/change': {
      const excerpt = event.data.operation === 'clear'
        ? '(goal cleared)'
        : event.data.goal.objective
      const bounded = bound(excerpt, budget)
      return {
        type: 'goal/change',
        label: `[goal ${event.data.operation} #${String(event.seq)}]`,
        excerpt: bounded.text,
        truncated: bounded.truncated,
      }
    }
    case 'turn/start':
      return { type: 'turn/start', label: `[turn ${String(event.data.turn)} start]`, excerpt: '', truncated: false }
    case 'turn/end':
      return {
        type: 'turn/end',
        label: `[turn ${String(event.data.turn)} end ${event.data.reason.kind}]`,
        excerpt: '',
        truncated: false,
      }
    default:
      return undefined
  }
}

/** Deep key-sort of a parsed-JSON value for canonical argument comparison. */
function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValue(record[key])
    }
    return sorted
  }
  return value
}

/** Canonical string form of one tool call's raw argument JSON. */
function canonicalArguments(argumentsJson: string): string {
  let parsed: unknown = argumentsJson
  try {
    parsed = JSON.parse(argumentsJson)
  } catch {
    // Malformed argument JSON is still comparable verbatim.
  }
  return JSON.stringify(sortJsonValue(parsed))
}

/** Whether one turn ending counts as a failure for the loop-health folds. */
function isFailureEnd(event: SessionEvent<'turn/end'>): boolean {
  return event.data.reason.kind === 'blocked'
    || event.data.reason.kind === 'error'
    || event.data.reason.kind === 'max-tokens'
}

/**
 * Fold deterministic loop-health signals from the complete session log.
 * @param events - the complete raw log in sequence order.
 * @param thresholds - validated Config thresholds.
 * @param folded - the goal fold over `events`, for callers that already folded it once.
 * @returns present signals in fixed {@link ReflectorSignal} order.
 */
export function foldSignals(
  events: readonly SessionEvent[],
  thresholds: ReflectorSignalThresholds,
  folded: FoldedGoal = foldGoal(events),
): ReflectorSignal[] {
  const signals: ReflectorSignal[] = []

  const goal = folded.goal
  if (goal !== undefined && goal.phase === 'blocked') signals.push('goal-blocked')

  let turnBlocked = false
  let turnError = false
  let consecutiveFailures = 0
  let maxConsecutiveFailures = 0
  let subagentUnfinished = false
  let lastToolKey: string | undefined
  let repeatToolRun = 0
  let maxRepeatToolRun = 0
  let reminderCount = 0
  for (const event of events) {
    if (event.type === 'turn/end') {
      if (event.data.reason.kind === 'blocked') turnBlocked = true
      if (event.data.reason.kind === 'error' || event.data.reason.kind === 'max-tokens') turnError = true
      if (isFailureEnd(event)) {
        consecutiveFailures += 1
        maxConsecutiveFailures = Math.max(maxConsecutiveFailures, consecutiveFailures)
      } else {
        consecutiveFailures = 0
      }
    } else if (event.type === 'user/message') {
      const source = event.data.source
      if (source.kind === 'user') {
        consecutiveFailures = 0
        lastToolKey = undefined
        repeatToolRun = 0
      }
      if (source.kind === 'plugin' && source.plugin === 'repeat-tool-reminder') reminderCount += 1
      if (source.kind === 'subagent-settled' && !isFinishedSettlement(source.summary)) subagentUnfinished = true
    } else if (event.type === 'tool/call') {
      const key = JSON.stringify([event.data.name, canonicalArguments(event.data.arguments)])
      if (key === lastToolKey) {
        repeatToolRun += 1
      } else {
        lastToolKey = key
        repeatToolRun = 1
      }
      maxRepeatToolRun = Math.max(maxRepeatToolRun, repeatToolRun)
    }
  }

  if (turnBlocked) signals.push('turn-blocked')
  if (turnError) signals.push('turn-error')
  if (maxConsecutiveFailures >= thresholds.consecutiveFailureTurns) signals.push('consecutive-failure')
  if (subagentUnfinished) signals.push('subagent-unfinished')
  if (reminderCount >= thresholds.repeatReminderCount) signals.push('repeat-tool-loop')
  if (maxRepeatToolRun >= thresholds.repeatToolCallCount) signals.push('repeat-tool-call')

  return signals
}

/** One resolved read window over the complete raw log. */
interface RangeSelection {
  readonly events: readonly SessionEvent[]
  readonly capturedThroughSeq: number | null
}

/** The turn in effect when each event was appended; undefined before the first `turn/start`. */
function turnOfEach(events: readonly SessionEvent[]): readonly (number | undefined)[] {
  let current: number | undefined
  const turns: (number | undefined)[] = []
  for (const event of events) {
    if (event.type === 'turn/start') current = event.data.turn
    turns.push(current)
  }
  return turns
}

/**
 * Select the read window. `n`, `fromSeq`, and `toSeq` are already validated by
 * the caller. `last_n_turns` selects the events of the `n` highest turn
 * numbers, attributing each event to the turn opened by the most recent
 * preceding `turn/start`; events appended before the first `turn/start` belong
 * to no turn and are excluded. A session with no `turn/start` has no turn to
 * delimit, so `last_n_turns` returns the complete log rather than nothing.
 */
function selectRange(
  events: readonly SessionEvent[],
  range: ReflectorRange,
  n: number,
  fromSeq: number,
  toSeq: number,
): RangeSelection {
  if (range === 'full') {
    return { events, capturedThroughSeq: events.at(-1)?.seq ?? null }
  }
  if (range === 'seq_range') {
    const selected = events.filter(event => event.seq >= fromSeq && event.seq <= toSeq)
    return { events: selected, capturedThroughSeq: selected.at(-1)?.seq ?? null }
  }
  const turns = turnOfEach(events)
  const distinct = events.flatMap(event => event.type === 'turn/start' ? [event.data.turn] : [])
  if (distinct.length === 0) {
    return { events, capturedThroughSeq: events.at(-1)?.seq ?? null }
  }
  const lastN = new Set(distinct.slice(-n))
  const selected = events.filter((_event, index) => {
    const turn = turns[index]
    return turn !== undefined && lastN.has(turn)
  })
  return { events: selected, capturedThroughSeq: selected.at(-1)?.seq ?? null }
}

/** Read-events selection already resolved and validated by the caller. */
export interface ReadEventsSelection {
  readonly range: ReflectorRange
  readonly n: number
  readonly fromSeq: number
  readonly toSeq: number
  /** Subset of {@link REFLECTOR_EVENT_TYPES}; undefined selects every exposed type. */
  readonly eventTypes?: readonly ReflectorEventType[]
  /** Per-excerpt character budget, already bounded by the Config ceiling. */
  readonly maxChars: number
}

/**
 * Fold one complete session log into the read-events result.
 * @param sessionId - the folded session id.
 * @param events - the complete raw log in sequence order.
 * @param selection - resolved, validated read window and character budget.
 * @param thresholds - validated Config signal thresholds.
 * @returns the deterministic, privacy-filtered fold result.
 */
export function buildReadEvents(
  sessionId: string,
  events: readonly SessionEvent[],
  selection: ReadEventsSelection,
  thresholds: ReflectorSignalThresholds,
): ReadEventsResult {
  const ranged = selectRange(events, selection.range, selection.n, selection.fromSeq, selection.toSeq)
  const folded = foldGoal(events)
  const rows: ReflectorEventEntry[] = []
  let truncated = false
  for (const event of ranged.events) {
    const row = excerptOf(event, selection.maxChars)
    if (row === undefined) continue
    if (selection.eventTypes !== undefined && !selection.eventTypes.includes(row.type)) continue
    truncated ||= row.truncated
    rows.push({ seq: event.seq, type: row.type, label: row.label, excerpt: row.excerpt })
  }
  return {
    mainSessionId: sessionId,
    capturedThroughSeq: ranged.capturedThroughSeq,
    totalEvents: events.length,
    truncated,
    goal: folded.goal ?? null,
    signals: foldSignals(events, thresholds, folded),
    events: rows,
  }
}
