/** Pure selection and batching behavior of the system-supervisor observation relay. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import {
  buildObservationMessage,
  contentText,
  ObservationBatcher,
  observeEvent,
  truncate,
} from '../src/observation.ts'
import type { ObservationRecord } from '../src/observation.ts'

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

describe('contentText and truncate', () => {
  it('folds readable blocks and drops tool results and blank text', () => {
    expect(contentText([
      { type: 'text', text: 'hello' },
      { type: 'text', text: '   ' },
      { type: 'reasoning', text: 'thinking' },
      { type: 'tool-call', id: 'c1' as never, name: 'read', arguments: '{}' },
      { type: 'tool-result', toolCallId: 'c1' as never, content: [{ type: 'text', text: 'nested' }] },
      { type: 'image', attachment: {} as never },
    ])).toBe('hello\nthinking\n[tool-call read]\n[image]')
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

  it('observes the final assistant message but not chunks, and skips empty output', () => {
    const session = ctx.sessions.create(SessionId('s'))
    const chunk = session.append('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'hi' } })
    const empty = session.append('assistant/message', {
      turn: 1, step: 1,
      message: { id: 'm-empty' as never, role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, { surfaceOp: 'append' })
    const final = session.append('assistant/message', {
      turn: 1, step: 1,
      message: { id: 'm1' as never, role: 'assistant', content: [{ type: 'text', text: 'answer' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, { surfaceOp: 'append' })

    expect(observeEvent(session, chunk, SessionId('sup'), 100)).toBeUndefined()
    expect(observeEvent(session, empty, SessionId('sup'), 100)).toBeUndefined()
    expect(observeEvent(session, final, SessionId('sup'), 100)?.observedKind).toBe('assistant')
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

describe('buildObservationMessage', () => {
  it('stamps the dedicated supervisor-observation source', () => {
    const message = buildObservationMessage([record(1)])
    expect(message.source).toEqual({ kind: 'supervisor-observation', form: 'recall' })
    expect(contentText(message.content)).toContain('[System supervisor observation batch: 1 records]')
  })
})

function record(seq: number): ObservationRecord {
  return { sessionId: SessionId('s'), seq, observedKind: 'user', label: `[user s #${seq}]`, excerpt: `excerpt ${seq}` }
}
