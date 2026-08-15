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

/**
 * Bound one text excerpt to a character budget with a trailing ellipsis.
 * @param text - complete source text.
 * @param budget - maximum returned character count.
 * @returns the original text or its bounded form.
 */
export function truncate(text: string, budget: number): string {
  if (text.length <= budget) return text
  return `${text.slice(0, Math.max(0, budget - 1))}…`
}

/**
 * Reduce cross-session content to its user-visible observation excerpt.
 * Reasoning and tool results never cross into the Supervisor Session; coarse
 * tool names and image presence remain visible without their hidden payloads.
 * @param blocks - committed content to reduce for cross-session observation.
 * @returns visible text with permitted non-text blocks represented by markers.
 */
export function observationContentText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.trim() !== '') parts.push(block.text)
    } else if (block.type === 'tool-call') {
      parts.push(`[tool-call ${block.name}]`)
    } else if (block.type === 'image') {
      parts.push('[image]')
    }
    // Reasoning, tool results, and unknown blocks carry no observable text.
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
      // (a Team Manager's mirror) and the `supervisor` command source are
      // excluded here so neither can echo into the system relay.
      return undefined
  }
}

/**
 * Select one observation from a committed session event, or decline it.
 *
 * Covers other sessions' `user/message` (human, coordinator, subagent report
 * and settlement sources), terminal text assistant output selected when its
 * `turn/end` commits, and `goal/change` status mutations. Every reasoning block,
 * intermediate assistant tool-call step, streaming chunk, tool event, synthetic
 * plugin context, Team Manager mirror, and the supervisor's own session is excluded.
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
      let excerpt = observationContentText(event.data.content)
      // A settlement account is carried on the source, not the content; fall
      // back to it so a contentless "child settled" notice is still observable.
      if (excerpt === '' && event.data.source.kind === 'subagent-settled') {
        excerpt = event.data.source.summary
      }
      excerpt = truncate(excerpt, budget)
      if (excerpt === '') return undefined
      return { ...base, observedKind, label: `[${observedKind} ${session.id} #${String(event.seq)}]`, excerpt }
    }
    case 'turn/end': {
      if (event.data.reason.kind !== 'completed' && event.data.reason.kind !== 'max-tokens') return undefined
      const final = session.events.findLast((candidate): candidate is SessionEvent<'assistant/message'> =>
        candidate.type === 'assistant/message' && candidate.data.turn === event.data.turn)
      if (final === undefined || final.data.message.content.some(block => block.type === 'tool-call')) return undefined
      const excerpt = truncate(final.data.message.content
        .flatMap(block => block.type === 'text' && block.text.trim() !== '' ? [block.text] : [])
        .join('\n').trim(), budget)
      if (excerpt === '') return undefined
      return {
        ...base,
        observedKind: 'assistant',
        label: `[assistant-final ${session.id} turn ${String(event.data.turn)} #${String(event.seq)} ${event.data.reason.kind}]`,
        excerpt,
      }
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

/**
 * Assemble one delivered observation-batch message from accumulated records.
 * @param records - the accumulated records in order.
 * @param dropped - records dropped since the previous delivery (relay overflow);
 *   non-zero folds a synthetic notice into the batch header so the supervisor
 *   can tell that older observations were lost.
 * @returns one identified Supervisor observation message.
 */
export function buildObservationMessage(records: readonly ObservationRecord[], dropped = 0): UserMessage {
  const lines = [`[System supervisor observation batch: ${records.length} records${dropped > 0 ? `, ${dropped} dropped` : ''}]`]
  if (dropped > 0) {
    lines.push(`[observation overflow: ${dropped} older records dropped since the previous batch]`)
  }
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
 * Bounded size/time observation accumulator. Each push appends exactly one
 * record; the accumulator flushes on a size or time bound, never growing past
 * `maxBatchSize`. Deduplication is not the batcher's job — callers that need
 * per-session sequence de-duplication and backpressure own that above this
 * accumulator (see {@link ObservationRelay}).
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

  /**
   * Admit one record, flushing immediately when the size bound is reached.
   * @param record - selected observation to accumulate.
   */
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

/** Default upper bound on queued, undelivered observation records. */
export const DEFAULT_MAX_PENDING_RECORDS = 512
/** Default minimum time between consecutive relay deliveries in milliseconds. */
export const DEFAULT_MIN_DELIVERY_INTERVAL_MS = 1000

/** One relay delivery: the accepted records plus the overflow folded since the previous delivery. */
export interface ObservationDelivery {
  readonly records: readonly ObservationRecord[]
  /** Records dropped since the previous delivery because the queue was full. */
  readonly dropped: number
}

/** Options for {@link ObservationRelay}. */
export interface ObservationRelayOptions {
  /** Upper bound on queued records; overflow drops the oldest. */
  readonly maxPendingRecords: number
  /** Upper bound on records per delivery; the remainder waits for the next interval. */
  readonly maxDeliveryRecords: number
  /** Minimum time between consecutive deliveries. */
  readonly minDeliveryIntervalMs: number
  /**
   * Delivers one delivery synchronously; called with at least one record. The
   * relay is single-flight, so this never re-enters while a delivery is in
   * progress; it is an enqueue (fire-and-return), not an awaited drain.
   */
  readonly deliver: (delivery: ObservationDelivery) => void
  /** Warns on overflow drops; defaults to `console.warn`. */
  readonly warn?: (message: string) => void
  /** Timer scheduler; defaults to `setTimeout`/`clearTimeout`. */
  readonly schedule?: BatcherSchedule
  /** Monotonic clock, injectable for tests; defaults to `Date.now`. */
  readonly now?: () => number
}

/**
 * Bounded, rate-limited observation relay between the accumulator and one
 * agent inbox. It de-duplicates by a per-session sequence high-water mark
 * (accepting a session's first record regardless of its sequence, so a
 * zero-based sequence is not dropped), bounds the queued backlog
 * (`maxPendingRecords`), and delivers at most `maxDeliveryRecords` per message
 * with a single flight at a minimum cadence (`minDeliveryIntervalMs`).
 * Overflow drops the oldest record and folds the count into the next delivery
 * so the supervisor can see that older observations were lost; it never feeds
 * that notice back into the selection set, so it cannot echo.
 */
export class ObservationRelay {
  private readonly pending: ObservationRecord[] = []
  private readonly highWater = new Map<SessionId, number>()
  private dropped = 0
  private lastDeliveryAt = -Infinity
  private timer: (() => void) | undefined
  private delivering = false
  private disposed = false
  private readonly scheduler: BatcherSchedule
  private readonly warn: (message: string) => void
  private readonly now: () => number

  constructor(private readonly options: ObservationRelayOptions) {
    this.scheduler = options.schedule ?? ((flush, afterMs) => {
      const handle = setTimeout(flush, afterMs)
      return () => { clearTimeout(handle) }
    })
    this.warn = options.warn ?? ((message: string) => { console.warn(message) })
    this.now = options.now ?? Date.now
  }

  /**
   * Admit one record, dropping it when its session sequence was already seen.
   * @param record - selected observation to de-duplicate and queue.
   */
  push(record: ObservationRecord): void {
    if (this.disposed) return
    const previous = this.highWater.get(record.sessionId)
    // The first record of a session is admitted regardless of its sequence,
    // because a zero-based sequence (the very first appended event) must not
    // be mistaken for "already seen".
    if (previous !== undefined && record.seq <= previous) return
    this.highWater.set(record.sessionId, record.seq)
    this.pending.push(record)
    this.dropOverflow()
    this.armTimer()
  }

  /** Deliver up to `maxDeliveryRecords` queued records now; no-op while delivering. */
  flush(): void {
    if (this.disposed || this.delivering) return
    this.cancelTimer()
    if (this.pending.length === 0) return
    this.delivering = true
    try {
      const records = this.pending.splice(0, this.options.maxDeliveryRecords)
      const dropped = this.dropped
      this.dropped = 0
      this.lastDeliveryAt = this.now()
      this.options.deliver({ records, dropped })
    } finally {
      this.delivering = false
      this.armTimer()
    }
  }

  /** Drop the pending timer and any queued records; no further delivery. */
  dispose(): void {
    this.disposed = true
    this.cancelTimer()
    this.pending.length = 0
    this.dropped = 0
  }

  /** Drop the oldest records beyond the bound, counting and warning once per overflow. */
  private dropOverflow(): void {
    while (this.pending.length > this.options.maxPendingRecords) {
      this.pending.shift()
      if (this.dropped === 0) {
        this.warn('system supervisor observation relay overflowed: older records dropped')
      }
      this.dropped += 1
    }
  }

  /** Arm one delivery timer, respecting the rate limit and single flight. */
  private armTimer(): void {
    if (this.disposed || this.delivering || this.timer !== undefined || this.pending.length === 0) return
    const elapsed = this.now() - this.lastDeliveryAt
    const wait = Math.max(0, this.options.minDeliveryIntervalMs - elapsed)
    this.timer = this.scheduler(() => { this.flush() }, wait)
  }

  /** Cancel any pending delivery timer. */
  private cancelTimer(): void {
    this.timer?.()
    this.timer = undefined
  }
}
