/** Pure read fold: range, type, char, privacy, goal, and signal boundaries. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, TurnEndReason } from '@deepseek-ai/dsh-session'
import { GOAL_CHANGE_VERSION, GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalChangeMeta } from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-subagent'
import { buildReadEvents, foldSignals } from '../src/reflect.ts'
import type { ReflectorSignalThresholds } from '../src/reflect.ts'

const THRESHOLDS: ReflectorSignalThresholds = {
  consecutiveFailureTurns: 2,
  repeatReminderCount: 2,
  repeatToolCallCount: 2,
}

let ctx: Context
let session: Session
beforeEach(async () => {
  ctx = new Context()
  await ctx.plugin(SessionStore)
  session = ctx.sessions.create(SessionId('main'))
})
afterEach(async () => {
  await ctx.fiber.dispose()
  ctx = undefined as never
  session = undefined as never
})

/** Append one user-role message with a fixed source. */
function user(text: string, source: Parameters<typeof createUserMessage>[0]['source'], blocks: Parameters<typeof createUserMessage>[0]['content'] = [{ type: 'text', text }]) {
  return session.append('user/message', createUserMessage({ content: blocks, source }), { surfaceOp: 'append' })
}

/** Append one visible-text assistant message in turn `turn`. */
function assistant(turn: number, text: string) {
  return session.append('assistant/message', {
    turn,
    step: 1,
    message: createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'mock', model: 'mock' } }),
  }, { surfaceOp: 'append' })
}

/** Append one tool call with canonical-argument content. */
function toolCall(turn: number, name: string, args: unknown) {
  return session.append('tool/call', {
    turn,
    step: 1,
    callId: CallId(`call-${session.events.length}`),
    name,
    arguments: JSON.stringify(args),
  })
}

/** Append one turn ending with the given reason. */
function turnEnd(turn: number, reason: TurnEndReason) {
  return session.append('turn/end', { turn, reason })
}

/** A valid create → block goal sequence (block must advance one revision). */
function goalCreateBlock(): void {
  session.append('goal/change', {
    kind: 'goal/change',
    version: GOAL_CHANGE_VERSION,
    operation: 'create',
    goal: {
      id: GoalId('goal-1'),
      revision: 1,
      objective: 'ship the reflector',
      phase: 'active',
      maxGoalRounds: 256,
    },
    roundsStarted: 0,
    createdAt: 1,
    updatedAt: 1,
  } satisfies GoalChangeMeta)
  session.append('goal/change', {
    kind: 'goal/change',
    version: GOAL_CHANGE_VERSION,
    operation: 'block',
    goal: {
      id: GoalId('goal-1'),
      revision: 2,
      objective: 'ship the reflector',
      phase: 'blocked',
      blockedReason: { code: 'blocked-code', message: 'blocked message' },
      maxGoalRounds: 256,
    },
    roundsStarted: 0,
    createdAt: 1,
    updatedAt: 2,
  } satisfies GoalChangeMeta)
}

describe('foldSignals', () => {
  it('reports goal-blocked with the blocked goal and not otherwise', () => {
    session.append('turn/start', { turn: 1 })
    goalCreateBlock()
    expect(foldSignals(session.events, THRESHOLDS)).toEqual(['goal-blocked'])
  })

  it('clears the goal tombstone to null with no goal-blocked signal', () => {
    goalCreateBlock()
    session.append('goal/change', {
      kind: 'goal/change',
      version: GOAL_CHANGE_VERSION,
      operation: 'clear',
      cleared: { id: GoalId('goal-1'), revision: 3 },
      clearedAt: 3,
    } satisfies GoalChangeMeta)
    expect(foldSignals(session.events, THRESHOLDS)).toEqual([])
  })

  it('reports turn-blocked, turn-error, and consecutive-failure separately', () => {
    session.append('turn/start', { turn: 1 })
    turnEnd(1, { kind: 'blocked' })
    session.append('turn/start', { turn: 2 })
    turnEnd(2, { kind: 'error', error: { code: 'E', message: 'boom' } })
    expect(foldSignals(session.events, THRESHOLDS)).toEqual(['turn-blocked', 'turn-error', 'consecutive-failure'])
  })

  it('resets the consecutive-failure run on a human user message', () => {
    session.append('turn/start', { turn: 1 })
    turnEnd(1, { kind: 'max-tokens' })
    user('fix it', { kind: 'user' })
    session.append('turn/start', { turn: 2 })
    turnEnd(2, { kind: 'error', error: { code: 'E', message: 'boom' } })
    expect(foldSignals(session.events, THRESHOLDS)).toEqual(['turn-error'])
  })

  it('treats a completed turn as breaking the consecutive-failure run', () => {
    session.append('turn/start', { turn: 1 })
    turnEnd(1, { kind: 'max-tokens' })
    session.append('turn/start', { turn: 2 })
    turnEnd(2, { kind: 'completed' })
    session.append('turn/start', { turn: 3 })
    turnEnd(3, { kind: 'error', error: { code: 'E', message: 'boom' } })
    expect(foldSignals(session.events, THRESHOLDS)).toEqual(['turn-error'])
  })

  it('reports subagent-unfinished only for non-finished settlement wording', () => {
    user('', {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent x was stopped before it finished.',
      senderSessionId: SessionId('child'),
    }, [{ type: 'reasoning', text: 'private' }])
    expect(foldSignals(session.events, THRESHOLDS)).toEqual(['subagent-unfinished'])
  })

  it('does not report subagent-unfinished for the finished wording', () => {
    user('', {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent x finished and will do no further work unless you send it more.',
      senderSessionId: SessionId('child'),
    }, [{ type: 'reasoning', text: 'private' }])
    expect(foldSignals(session.events, THRESHOLDS)).toEqual([])
  })

  it('reports repeat-tool-loop on enough injected repeat-tool-reminder notices', () => {
    user('notice', { kind: 'plugin', plugin: 'repeat-tool-reminder' })
    expect(foldSignals(session.events, THRESHOLDS)).toEqual([])
    user('notice', { kind: 'plugin', plugin: 'repeat-tool-reminder' })
    expect(foldSignals(session.events, THRESHOLDS)).toEqual(['repeat-tool-loop'])
  })

  it('reports repeat-tool-call on consecutive canonical-equal calls', () => {
    session.append('turn/start', { turn: 1 })
    toolCall(1, 'bash', { cmd: 'ls', a: 1 })
    toolCall(1, 'bash', { a: 1, cmd: 'ls' })
    expect(foldSignals(session.events, THRESHOLDS)).toEqual(['repeat-tool-call'])
  })

  it('breaks the repeat-tool-call run on a different argument shape', () => {
    session.append('turn/start', { turn: 1 })
    toolCall(1, 'bash', { cmd: 'ls' })
    toolCall(1, 'bash', { cmd: 'other' })
    toolCall(1, 'bash', { cmd: 'ls' })
    expect(foldSignals(session.events, THRESHOLDS)).toEqual([])
  })

  it('breaks the repeat-tool-call run on a human user message', () => {
    session.append('turn/start', { turn: 1 })
    toolCall(1, 'bash', { cmd: 'ls' })
    user('stop', { kind: 'user' })
    toolCall(1, 'bash', { cmd: 'ls' })
    expect(foldSignals(session.events, THRESHOLDS)).toEqual([])
  })
})

describe('buildReadEvents', () => {
  it('folds the full range with total events and captured-through-seq', () => {
    session.append('turn/start', { turn: 1 })
    user('hello', { kind: 'user' })
    assistant(1, 'hi there')
    turnEnd(1, { kind: 'completed' })
    const result = buildReadEvents(session.id, session.events, {
      range: 'full', n: 1, fromSeq: 0, toSeq: 0, maxChars: 100,
    }, THRESHOLDS)
    expect(result.mainSessionId).toBe('main')
    expect(result.totalEvents).toBe(4)
    expect(result.capturedThroughSeq).toBe(3)
    expect(result.truncated).toBe(false)
    expect(result.goal).toBeNull()
    expect(result.events.map(event => event.type)).toEqual(['turn/start', 'user/message', 'assistant/message', 'turn/end'])
  })

  it('restricts last_n_turns to the n highest turns and excludes events appended before the first turn', () => {
    user('preamble', { kind: 'user' })
    session.append('turn/start', { turn: 1 })
    user('first', { kind: 'user' })
    turnEnd(1, { kind: 'completed' })
    session.append('turn/start', { turn: 2 })
    user('second', { kind: 'user' })
    turnEnd(2, { kind: 'completed' })
    const result = buildReadEvents(session.id, session.events, {
      range: 'last_n_turns', n: 1, fromSeq: 0, toSeq: 0, maxChars: 100,
    }, THRESHOLDS)
    expect(result.capturedThroughSeq).toBe(6)
    expect(result.events.map(event => event.seq)).toEqual([4, 5, 6])
  })

  it('returns the complete log for last_n_turns when the session has no turn to delimit the window', () => {
    user('preamble', { kind: 'user' })
    const result = buildReadEvents(session.id, session.events, {
      range: 'last_n_turns', n: 3, fromSeq: 0, toSeq: 0, maxChars: 100,
    }, THRESHOLDS)
    expect(result.events).toHaveLength(1)
    expect(result.capturedThroughSeq).toBe(0)
  })

  it('selects an inclusive seq_range', () => {
    user('a', { kind: 'user' })
    user('b', { kind: 'user' })
    user('c', { kind: 'user' })
    const result = buildReadEvents(session.id, session.events, {
      range: 'seq_range', n: 1, fromSeq: 1, toSeq: 1, maxChars: 100,
    }, THRESHOLDS)
    expect(result.events.map(event => event.seq)).toEqual([1])
    expect(result.capturedThroughSeq).toBe(1)
  })

  it('filters by event_types and returns no events for an empty subset', () => {
    session.append('turn/start', { turn: 1 })
    user('hello', { kind: 'user' })
    const onlyUser = buildReadEvents(session.id, session.events, {
      range: 'full', n: 1, fromSeq: 0, toSeq: 0, maxChars: 100, eventTypes: ['user/message'],
    }, THRESHOLDS)
    expect(onlyUser.events.map(event => event.type)).toEqual(['user/message'])
    const none = buildReadEvents(session.id, session.events, {
      range: 'full', n: 1, fromSeq: 0, toSeq: 0, maxChars: 100, eventTypes: [],
    }, THRESHOLDS)
    expect(none.events).toHaveLength(0)
  })

  it('bounds each excerpt to the char budget and marks truncation', () => {
    user('abcdefghij', { kind: 'user' })
    const result = buildReadEvents(session.id, session.events, {
      range: 'full', n: 1, fromSeq: 0, toSeq: 0, maxChars: 4,
    }, THRESHOLDS)
    expect(result.events[0]?.excerpt).toBe('abc…')
    expect(result.truncated).toBe(true)
  })

  it('strips reasoning, tool-result payloads, tool-call arguments, and image data from excerpts', () => {
    user('', { kind: 'user' }, [
      { type: 'text', text: 'visible request' },
      { type: 'reasoning', text: 'private reasoning' },
      { type: 'tool-result', toolCallId: CallId('c'), content: [{ type: 'text', text: 'private payload' }] },
      { type: 'image', attachment: {} as never },
    ])
    session.append('turn/start', { turn: 1 })
    toolCall(1, 'read', { path: '/secret/path' })
    const result = buildReadEvents(session.id, session.events, {
      range: 'full', n: 1, fromSeq: 0, toSeq: 0, maxChars: 1000,
    }, THRESHOLDS)
    const text = result.events.map(event => `${event.label}\n${event.excerpt}`).join('\n')
    expect(text).toContain('visible request')
    expect(text).not.toContain('private reasoning')
    expect(text).not.toContain('private payload')
    expect(text).not.toContain('/secret/path')
    const toolRow = result.events.find(event => event.type === 'tool/call')
    expect(toolRow?.label).toContain('[tool-call read')
    expect(toolRow?.excerpt).toBe('')
  })

  it('folds the latest goal last-wins and nulls after a clear', () => {
    goalCreateBlock()
    const blocked = buildReadEvents(session.id, session.events, {
      range: 'full', n: 1, fromSeq: 0, toSeq: 0, maxChars: 100,
    }, THRESHOLDS)
    expect(blocked.goal?.phase).toBe('blocked')
    expect(blocked.goal?.blockedReason).toEqual({ code: 'blocked-code', message: 'blocked message' })
    expect(blocked.signals).toContain('goal-blocked')
  })
})
