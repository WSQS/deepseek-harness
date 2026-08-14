/**
 * Read-only observation selection and bounded batching for the system
 * supervisor. The supervisor never mutates an observed subject: this module
 * only lifts already-committed, human-understandable session activity into a
 * bounded batch for one dedicated supervisor inbox.
 *
 * @module @deepseek-ai/dsh-host-system-supervisor/observation
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageSource, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
// Empty type imports carry the merge-extensible event/source vocabulary owned by
// these packages, so the selection below narrows them type-safely at compile time.
import type {} from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-subagent'

/** Durable kinds the supervisor observes from another session. */
export type SupervisorObservedKind =
  | 'user'
  | 'assistant'
  | 'coordinator'
  | 'subagent-report'
  | 'subagent-settled'
  | 'goal'

/**
 * Source retained on one delivered observation batch. It carries no session or
 * seq identity because a batch may lift from many sessions; the per-record
 * identity lives in the message content instead. `kind` is outside the
 * selection set, so a supervisor's own output can never re-enter the relay.
 */
export interface SupervisorObservationSource {
  readonly kind: 'supervisor-observation'
  /** Material lifted out of another session's log, reduced on the way in. */
  readonly form: 'recall'
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'supervisor-observation': SupervisorObservationSource
  }
}

/** One selected, bounded observation record before it is batched. */
export interface ObservationRecord {
  /** Session whose log accepted the observed event. */
  readonly sessionId: SessionId
  /** The observed event's sequence number within that session. */
  readonly seq: number
  readonly observedKind: SupervisorObservedKind
  /** One-line route label, e.g. `[assistant <session-id> #3]`. */
  readonly label: string
  /** Truncated content excerpt. */
  readonly excerpt: string
}

/** Default per-record excerpt budget when the caller names none. */
export const DEFAULT_MAX_OBSERVATION_CHARS = 2000

/** Bound one text excerpt to a character budget with a trailing ellipsis. */
export function truncate(text: string, budget: number): string {
  if (text.length <= budget) return text
  return `${text.slice(0, Math.max(0, budget - 1))}…`
}

/** Fold model-facing content blocks into one readable text excerpt. */
export function contentText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' || block.type === 'reasoning') {
      if (block.text.trim() !== '') parts.push(block.text)
    } else if (block.type === 'tool-call') {
      parts.push(`[tool-call ${block.name}]`)
    } else if (block.type === 'image') {
      parts.push('[image]')
    }
    // `tool-result` and any unknown block carry no readable surface text here.
  }
  return parts.join('\n').trim()
}

/** User-role sources a supervisor should observe; every other kind is dropped. */
function observableUserKind(source: MessageSource): SupervisorObservedKind | undefined {
  switch (source.kind) {
    case 'user':
      return 'user'
    case 'coordinator':
      return 'coordinator'
    case 'subagent-report':
      return 'subagent-report'
    case 'subagent-settled':
      return 'subagent-settled'
    default:
      // `plugin`, `tool`, `model`, `goal`, `manager-observation`, and this
      // module's own `supervisor-observation` are synthetic, loop-prone, or
      // not human-addressed and therefore never observed. `manager-observation`
      // (a Team Manager's mirror) and the future `supervisor` command source
      // are excluded here so neither can echo into the system relay.
      return undefined
  }
}

/**
 * Select one observation from a committed session event, or decline it.
 *
 * Covers other sessions' `user/message` (human, coordinator, subagent report
 * and settlement sources), the final `assistant/message`, and `goal/change`
 * status mutations. Streaming chunks, tool events, synthetic plugin context,
 * Team Manager mirrors, and the supervisor's own session are excluded.
 *
 * @param session - the session whose log accepted `event`.
 * @param event - the committed event to inspect.
 * @param supervisorSessionId - the dedicated supervisor session to exclude.
 * @param budget - per-record excerpt character bound.
 * @returns the observation, or undefined when the event is not observable.
 */
export function observeEvent(
  session: Session,
  event: SessionEvent,
  supervisorSessionId: SessionId,
  budget: number,
): ObservationRecord | undefined {
  if (session.id === supervisorSessionId) return undefined
  const base = { sessionId: session.id, seq: event.seq }
  switch (event.type) {
    case 'user/message': {
      const observedKind = observableUserKind(event.data.source)
      if (observedKind === undefined) return undefined
      let excerpt = contentText(event.data.content)
      // A settlement account is carried on the source, not the content; fall
      // back to it so a contentless "child settled" notice is still observable.
      if (excerpt === '' && event.data.source.kind === 'subagent-settled') {
        excerpt = event.data.source.summary
      }
      excerpt = truncate(excerpt, budget)
      if (excerpt === '') return undefined
      return { ...base, observedKind, label: `[${observedKind} ${session.id} #${String(event.seq)}]`, excerpt }
    }
    case 'assistant/message': {
      const excerpt = truncate(contentText(event.data.message.content), budget)
      if (excerpt === '') return undefined
      return { ...base, observedKind: 'assistant', label: `[assistant ${session.id} #${String(event.seq)}]`, excerpt }
    }
    case 'goal/change': {
      const data = event.data
      const excerpt = data.operation === 'clear'
        ? '(goal cleared)'
        : truncate(data.goal.objective, budget)
      if (excerpt === '') return undefined
      return {
        ...base,
        observedKind: 'goal',
        label: `[goal ${session.id} #${String(event.seq)}] ${data.operation}`,
        excerpt,
      }
    }
    default:
      return undefined
  }
}

/** Assemble one delivered observation-batch message from accumulated records. */
export function buildObservationMessage(records: readonly ObservationRecord[]): UserMessage {
  const lines = [`[System supervisor observation batch: ${records.length} records]`]
  for (const record of records) {
    lines.push(`${record.label}\n${record.excerpt}`)
  }
  return createUserMessage({
    content: [{ type: 'text', text: lines.join('\n\n') }],
    source: { kind: 'supervisor-observation', form: 'recall' },
  })
}

/** Schedules a later flush and returns a canceller; injectable for tests. */
export type BatcherSchedule = (flush: () => void, afterMs: number) => () => void

/** Options for {@link ObservationBatcher}. */
export interface ObservationBatcherOptions {
  /** Flush as soon as this many records accumulate. */
  readonly maxBatchSize: number
  /** Flush no later than this many milliseconds after the first record. */
  readonly maxBatchMs: number
  /** Delivers one complete batch; called with at least one record. */
  readonly deliver: (records: readonly ObservationRecord[]) => void
  /** Timer scheduler; defaults to `setTimeout`/`clearTimeout`. */
  readonly schedule?: BatcherSchedule
}

/** Default per-batch record count when the caller names none. */
export const DEFAULT_MAX_BATCH_SIZE = 64
/** Default coalescing window in milliseconds when the caller names none. */
export const DEFAULT_MAX_BATCH_MS = 500

/**
 * Bounded, deduplicating observation accumulator. Each record is admitted at
 * most once per push (callers own the high-water mark); the accumulator
 * flushes on a size or time bound, never growing past `maxBatchSize`.
 */
export class ObservationBatcher {
  private readonly records: ObservationRecord[] = []
  private readonly schedule: BatcherSchedule
  private cancelTimer: (() => void) | undefined
  private disposed = false

  constructor(private readonly options: ObservationBatcherOptions) {
    this.schedule = options.schedule ?? ((flush, afterMs) => {
      const handle = setTimeout(flush, afterMs)
      return () => { clearTimeout(handle) }
    })
  }

  /** Admit one record, flushing immediately when the size bound is reached. */
  push(record: ObservationRecord): void {
    if (this.disposed) return
    if (this.records.length === 0) {
      this.cancelTimer = this.schedule(() => { this.flush() }, this.options.maxBatchMs)
    }
    this.records.push(record)
    if (this.records.length >= this.options.maxBatchSize) this.flush()
  }

  /** Deliver the accumulated batch now, if non-empty. */
  flush(): void {
    if (this.disposed) return
    this.cancelTimer?.()
    this.cancelTimer = undefined
    if (this.records.length === 0) return
    const batch = this.records.splice(0)
    this.options.deliver(batch)
  }

  /** Drop the pending timer and any unflushed records; no further delivery. */
  dispose(): void {
    this.disposed = true
    this.cancelTimer?.()
    this.cancelTimer = undefined
    this.records.length = 0
  }
}
