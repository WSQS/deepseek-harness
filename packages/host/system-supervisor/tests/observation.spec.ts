/** Pure selection and batching behavior of the system-supervisor observation relay. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import {
  buildObservationMessage,
  ObservationBatcher,
  observationContentText,
  ObservationRelay,
  observeEvent,
  truncate,
} from '../src/observation.ts'
import type { ObservationDelivery, ObservationRecord, ObservationRelayOptions } from '../src/observation.ts'

let ctx: Context
afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined as never
})

beforeEach(async () => {
  ctx = new Context()
  await ctx.plugin(SessionStore)
})

/** Append one committed user-role message and return its logged event. */
function appendUser(session: Session, source: UserMessage['source'], text: string) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source,
  }), { surfaceOp: 'append' })
}

describe('observationContentText and truncate', () => {
  it('keeps visible text and coarse markers while dropping reasoning and tool results', () => {
    expect(observationContentText([
      { type: 'text', text: 'hello' },
      { type: 'text', text: '   ' },
      { type: 'reasoning', text: 'thinking' },
      { type: 'tool-call', id: 'c1' as never, name: 'read', arguments: '{}' },
      { type: 'tool-result', toolCallId: 'c1' as never, content: [{ type: 'text', text: 'nested' }] },
      { type: 'image', attachment: {} as never },
    ])).toBe('hello\n[tool-call read]\n[image]')
  })

  it('truncates to the budget with an ellipsis', () => {
    expect(truncate('abcdef', 10)).toBe('abcdef')
    expect(truncate('abcdef', 4)).toBe('abc…')
  })
})

describe('observeEvent selection', () => {
  it('declines the supervisor session and irrelevant event types', () => {
    const session = ctx.sessions.create(SessionId('other'))
    expect(observeEvent(session, { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } } as never, SessionId('other'), 100)).toBeUndefined()

    const supervisor = ctx.sessions.create(SessionId('supervisor'))
    const own = appendUser(supervisor, { kind: 'user' }, 'self activity')
    expect(observeEvent(supervisor, own, supervisor.id, 100)).toBeUndefined()
  })

  it('observes human and agent-addressed user messages and drops synthetic ones', () => {
    const session = ctx.sessions.create(SessionId('s'))

    const user = appendUser(session, { kind: 'user' }, 'direct')
    const coordinator = appendUser(session, { kind: 'coordinator', form: 'relay', senderSessionId: SessionId('peer') }, 'peer directive')
    const report = appendUser(session, { kind: 'subagent-report', form: 'relay', senderSessionId: SessionId('child') }, 'child report')
    const settled = appendUser(session, { kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: SessionId('child') }, 'settlement')
    const plugin = appendUser(session, { kind: 'plugin', plugin: 'x' }, 'synthetic context')

    expect(observeEvent(session, user, SessionId('sup'), 100)?.observedKind).toBe('user')
    expect(observeEvent(session, coordinator, SessionId('sup'), 100)?.observedKind).toBe('coordinator')
    expect(observeEvent(session, report, SessionId('sup'), 100)?.observedKind).toBe('subagent-report')
    expect(observeEvent(session, settled, SessionId('sup'), 100)?.observedKind).toBe('subagent-settled')
    expect(observeEvent(session, plugin, SessionId('sup'), 100)).toBeUndefined()
  })

  it.each([
    ['user', { kind: 'user' }],
    ['coordinator', { kind: 'coordinator', form: 'relay', senderSessionId: SessionId('peer') }],
    ['subagent report', { kind: 'subagent-report', form: 'relay', senderSessionId: SessionId('child') }],
    ['subagent settlement', { kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: SessionId('child') }],
  ] as const)('excludes reasoning from an observable %s message', (_name, source) => {
    const session = ctx.sessions.create(SessionId('s'))
    const event = session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'visible content' },
        { type: 'reasoning', text: 'private reasoning' },
      ],
      source,
    }), { surfaceOp: 'append' })

    const observed = observeEvent(session, event, SessionId('sup'), 100)
    expect(observed?.excerpt).toBe('visible content')
    expect(observed?.excerpt).not.toContain('private reasoning')
  })

  it('drops reasoning-only user content except for the runtime-authored settlement summary', () => {
    const session = ctx.sessions.create(SessionId('s'))
    const reasoning = [{ type: 'reasoning' as const, text: 'private reasoning' }]
    const user = session.append('user/message', createUserMessage({ content: reasoning, source: { kind: 'user' } }), { surfaceOp: 'append' })
    const settled = session.append('user/message', createUserMessage({
      content: reasoning,
      source: { kind: 'subagent-settled', form: 'notice', summary: 'child finished', senderSessionId: SessionId('child') },
    }), { surfaceOp: 'append' })

    expect(observeEvent(session, user, SessionId('sup'), 100)).toBeUndefined()
    expect(observeEvent(session, settled, SessionId('sup'), 100)?.excerpt).toBe('child finished')
  })

  it('drops Team Manager mirrors so a manager relay cannot echo into the system relay', () => {
    const session = ctx.sessions.create(SessionId('s'))
    const mirror = appendUser(session, {
      kind: 'manager-observation',
      form: 'relay',
      senderSessionId: SessionId('worker'),
      targetSessionId: SessionId('manager'),
      observedKind: 'user',
    }, 'a mirrored descendant message')
    expect(observeEvent(session, mirror, SessionId('sup'), 100)).toBeUndefined()
  })

  it('falls back to the settlement summary when the settled content is empty', () => {
    const session = ctx.sessions.create(SessionId('s'))
    const settled = session.append('user/message', createUserMessage({
      content: [],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'child finished', senderSessionId: SessionId('child') },
    }), { surfaceOp: 'append' })
    const observed = observeEvent(session, settled, SessionId('sup'), 100)
    expect(observed?.observedKind).toBe('subagent-settled')
    expect(observed?.excerpt).toBe('child finished')
  })

  it('drops a user message whose text folds to empty', () => {
    const session = ctx.sessions.create(SessionId('s'))
    const empty = appendUser(session, { kind: 'user' }, '   ')
    expect(observeEvent(session, empty, SessionId('sup'), 100)).toBeUndefined()
  })

  it('waits for turn completion, drops intermediate tool-call steps, and emits final text once', () => {
    const session = ctx.sessions.create(SessionId('s'))
    const chunk = session.append('assistant/chunk', { turn: 1, step: 0, chunk: { type: 'text-delta', index: 0, text: 'checking' } })
    const toolStep = session.append('assistant/message', {
      turn: 1,
      step: 0,
      message: {
        id: 'm-tool' as never,
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1' as never, name: 'read', arguments: '{}' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, { surfaceOp: 'append' })
    const final = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'm-final' as never,
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text: 'answer' },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, { surfaceOp: 'append' })
    const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    expect(observeEvent(session, chunk, SessionId('sup'), 100)).toBeUndefined()
    expect(observeEvent(session, toolStep, SessionId('sup'), 100)).toBeUndefined()
    expect(observeEvent(session, final, SessionId('sup'), 100)).toBeUndefined()
    expect(observeEvent(session, end, SessionId('sup'), 100)).toMatchObject({
      seq: end.seq,
      observedKind: 'assistant',
      excerpt: 'answer',
    })
    expect(observeEvent(session, end, SessionId('sup'), 100)?.label).toContain('assistant-final s turn 1')
  })

  it('observes max-token visible text and drops non-successful turn endings', () => {
    const session = ctx.sessions.create(SessionId('s'))
    session.append('assistant/message', {
      turn: 4,
      step: 0,
      message: {
        id: 'm-max-tokens' as never,
        role: 'assistant',
        content: [{ type: 'text', text: 'bounded answer' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, { surfaceOp: 'append' })
    const maxTokens = session.append('turn/end', { turn: 4, reason: { kind: 'max-tokens' } })
    expect(observeEvent(session, maxTokens, SessionId('sup'), 100)?.excerpt).toBe('bounded answer')

    session.append('assistant/message', {
      turn: 5,
      step: 0,
      message: {
        id: 'm-blocked' as never,
        role: 'assistant',
        content: [{ type: 'text', text: 'not terminal success' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, { surfaceOp: 'append' })
    const blocked = session.append('turn/end', { turn: 5, reason: { kind: 'blocked' } })
    expect(observeEvent(session, blocked, SessionId('sup'), 100)).toBeUndefined()
  })

  it('does not present tool-call-only or reasoning-only terminal steps as an assistant answer', () => {
    const session = ctx.sessions.create(SessionId('s'))
    session.append('assistant/message', {
      turn: 2,
      step: 0,
      message: {
        id: 'm-tool' as never,
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c2' as never, name: 'conclude', arguments: '{}' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, { surfaceOp: 'append' })
    const toolEnd = session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    expect(observeEvent(session, toolEnd, SessionId('sup'), 100)).toBeUndefined()

    session.append('assistant/message', {
      turn: 3,
      step: 0,
      message: {
        id: 'm-reasoning' as never,
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'private reasoning without an answer' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    }, { surfaceOp: 'append' })
    const reasoningEnd = session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    expect(observeEvent(session, reasoningEnd, SessionId('sup'), 100)).toBeUndefined()
  })

  it('observes goal/change status mutations and skips an empty objective', () => {
    const session = ctx.sessions.create(SessionId('s'))
    const complete = session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'complete',
      goal: { id: 'g1' as never, revision: 2, objective: 'ship the supervisor', phase: 'complete', maxGoalRounds: 3 },
      roundsStarted: 1,
      createdAt: 1,
      updatedAt: 2,
    })
    const observed = observeEvent(session, complete, SessionId('sup'), 100)
    expect(observed?.observedKind).toBe('goal')
    expect(observed?.excerpt).toBe('ship the supervisor')
    expect(observed?.label).toContain('complete')

    const empty = session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'create',
      goal: { id: 'g2' as never, revision: 1, objective: '', phase: 'active', maxGoalRounds: 3 },
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 2,
    })
    expect(observeEvent(session, empty, SessionId('sup'), 100)).toBeUndefined()

    const cleared = session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'clear',
      cleared: { id: 'g1' as never, revision: 2 },
      clearedAt: 3,
    })
    expect(observeEvent(session, cleared, SessionId('sup'), 100)?.excerpt).toBe('(goal cleared)')
  })
})

describe('ObservationBatcher', () => {
  it('flushes on the size bound and delivers each batch once', () => {
    const delivered: ObservationRecord[][] = []
    const batcher = new ObservationBatcher({
      maxBatchSize: 2,
      maxBatchMs: 10_000,
      deliver: records => delivered.push([...records]),
    })
    batcher.push(record(1))
    batcher.push(record(2))
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toHaveLength(2)
    batcher.push(record(3))
    batcher.flush()
    expect(delivered).toHaveLength(2)
    batcher.flush()
    expect(delivered).toHaveLength(2)
    batcher.dispose()
  })

  it('flushes on the time bound and drops pending work on dispose', () => {
    const scheduled: Array<{ flush: () => void; afterMs: number }> = []
    const delivered: ObservationRecord[][] = []
    const batcher = new ObservationBatcher({
      maxBatchSize: 100,
      maxBatchMs: 500,
      deliver: records => delivered.push([...records]),
      schedule: (flush, afterMs) => {
        scheduled.push({ flush, afterMs })
        return () => {}
      },
    })
    batcher.push(record(1))
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]?.afterMs).toBe(500)
    expect(delivered).toHaveLength(0)
    scheduled[0]?.flush()
    expect(delivered).toHaveLength(1)
    batcher.push(record(2))
    batcher.dispose()
    expect(delivered).toHaveLength(1)
    // Both push and flush are no-ops after dispose.
    batcher.flush()
    batcher.push(record(3))
    expect(delivered).toHaveLength(1)
  })
})

describe('ObservationRelay', () => {
  /** A relay wired to a manual scheduler and clock, capturing deliveries and warnings. */
  function makeRelay(overrides: Partial<ObservationRelayOptions> = {}) {
    const scheduled: Array<{ flush: () => void; afterMs: number }> = []
    const delivered: ObservationDelivery[] = []
    const warnings: string[] = []
    let clock = 0
    const relay = new ObservationRelay({
      maxPendingRecords: 4,
      maxDeliveryRecords: 2,
      minDeliveryIntervalMs: 1000,
      deliver: delivery => delivered.push({ records: [...delivery.records], dropped: delivery.dropped }),
      warn: message => warnings.push(message),
      schedule: (flush, afterMs) => { scheduled.push({ flush, afterMs }); return () => {} },
      now: () => clock,
      ...overrides,
    })
    return {
      relay,
      scheduled,
      delivered,
      warnings,
      advance: (ms: number) => { clock += ms },
    }
  }

  it('admits a zero-sequence first record, then dedupes later repeats per session', () => {
    const { relay, delivered } = makeRelay()
    relay.push(recordFor('a', 0))
    relay.push(recordFor('a', 0))
    relay.push(recordFor('a', 1))
    relay.flush()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.records.map(r => r.seq)).toEqual([0, 1])
  })

  it('dedupes per session, never globally', () => {
    const { relay, delivered } = makeRelay()
    relay.push(recordFor('a', 0))
    relay.push(recordFor('b', 0))
    relay.flush()
    expect(delivered[0]!.records.map(r => String(r.sessionId))).toEqual(['a', 'b'])
  })

  it('delivers at most maxDeliveryRecords per flush and keeps the remainder for the next', () => {
    const { relay, delivered } = makeRelay({ maxDeliveryRecords: 2 })
    relay.push(recordFor('a', 0))
    relay.push(recordFor('a', 1))
    relay.push(recordFor('a', 2))
    relay.flush()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.records).toHaveLength(2)
    relay.flush()
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.records).toHaveLength(1)
  })

  it('paces the first delivery immediately and later ones by the minimum interval', () => {
    const { relay, scheduled, delivered } = makeRelay({ maxDeliveryRecords: 1 })
    relay.push(recordFor('a', 0))
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]!.afterMs).toBe(0)
    scheduled[0]!.flush()
    expect(delivered).toHaveLength(1)
    relay.push(recordFor('a', 1))
    expect(scheduled).toHaveLength(2)
    expect(scheduled[1]!.afterMs).toBe(1000)
  })

  it('drops the oldest on overflow, warns once per episode, and folds the count into the next delivery', () => {
    const { relay, delivered, warnings } = makeRelay({ maxPendingRecords: 2 })
    relay.push(recordFor('a', 0))
    relay.push(recordFor('a', 1))
    relay.push(recordFor('a', 2))
    relay.push(recordFor('a', 3))
    expect(warnings).toHaveLength(1)
    relay.flush()
    expect(delivered[0]!.records.map(r => r.seq)).toEqual([2, 3])
    expect(delivered[0]!.dropped).toBe(2)
  })

  it('never re-enters delivery (single flight)', () => {
    const delivered: ObservationDelivery[] = []
    const self: { relay?: ObservationRelay } = {}
    const relay = new ObservationRelay({
      maxPendingRecords: 10,
      maxDeliveryRecords: 10,
      minDeliveryIntervalMs: 0,
      deliver: (delivery) => {
        delivered.push(delivery)
        self.relay!.flush()
      },
      schedule: () => () => {},
    })
    self.relay = relay
    relay.push(recordFor('a', 0))
    relay.flush()
    expect(delivered).toHaveLength(1)
  })

  it('stops delivery and clears the queue on dispose', () => {
    const { relay, delivered } = makeRelay()
    relay.push(recordFor('a', 0))
    relay.dispose()
    relay.push(recordFor('b', 0))
    relay.flush()
    expect(delivered).toHaveLength(0)
  })

  it('no-ops a flush when the queue is empty', () => {
    const { relay, delivered } = makeRelay()
    relay.flush()
    expect(delivered).toHaveLength(0)
  })

  it('falls back to console.warn when no warn callback is provided', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const relay = new ObservationRelay({
      maxPendingRecords: 1,
      maxDeliveryRecords: 1,
      minDeliveryIntervalMs: 0,
      deliver: () => {},
      schedule: () => () => {},
    })
    relay.push(recordFor('a', 0))
    relay.push(recordFor('a', 1))
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe('buildObservationMessage', () => {
  it('stamps the dedicated supervisor-observation source', () => {
    const message = buildObservationMessage([record(1)])
    expect(message.source).toEqual({ kind: 'supervisor-observation', form: 'recall' })
    expect(observationContentText(message.content)).toContain('[System supervisor observation batch: 1 records]')
  })

  it('folds a synthetic dropped notice into the header when records were lost', () => {
    const message = buildObservationMessage([record(1)], 3)
    const text = observationContentText(message.content)
    expect(text).toContain('[System supervisor observation batch: 1 records, 3 dropped]')
    expect(text).toContain('[observation overflow: 3 older records dropped since the previous batch]')
  })
})

function record(seq: number): ObservationRecord {
  return recordFor('s', seq)
}

function recordFor(sessionId: string, seq: number): ObservationRecord {
  return { sessionId: SessionId(sessionId), seq, observedKind: 'user', label: `[user ${sessionId} #${seq}]`, excerpt: `excerpt ${seq}` }
}
