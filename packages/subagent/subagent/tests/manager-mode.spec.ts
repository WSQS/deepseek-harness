import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  CallId,
  createUserMessage,
  LlmAdapter,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, MessageSource, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import { isManagerSession, markManagerSession } from '../src/manager-mode.ts'

const signal = new AbortController().signal

/** Adapter that keeps every admitted turn open until teardown releases it. */
class HeldAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly gate = Promise.withResolvers<undefined>()

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    await this.gate.promise
    for (const chunk of textResponse('held answer')) yield chunk
  }

  release(): void {
    this.gate.resolve(undefined)
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Append one committed user-role message to exercise the post-commit relay. */
function appendMessage(
  session: Session,
  source: MessageSource,
  content: string | ContentBlock[],
): void {
  session.append('user/message', createUserMessage({
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    source,
  }), { surfaceOp: 'append' })
}

/** Boot a real continuable direct child under one idle root. */
async function setupRelay() {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-manager-mode-'))
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const adapter = new HeldAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const manager = ctx.agentLoop.create(SessionId('manager'), { provider: 'mock', model: 'mock' })
  const started = await ctx.subagents.startContinuable({
    provider: 'spawn',
    label: 'worker',
    request: {
      prompt: [{ type: 'text', text: 'work' }],
      parent: manager,
    },
    signal,
  })
  const worker = await vi.waitFor(() => {
    const child = ctx.agents.get(started.childId)
    expect(child).toBeDefined()
    return child as Agent
  })
  cleanups.push(async () => {
    adapter.release()
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  return { ctx, manager, worker, adapter }
}

describe('manager-mode marker', () => {
  it('is idempotent, rejects inherited ids, and lets a fork claim its own root identity', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const manager = ctx.sessions.create(SessionId('manager'))

    expect(isManagerSession(manager)).toBe(false)
    markManagerSession(manager)
    markManagerSession(manager)
    expect(isManagerSession(manager)).toBe(true)
    expect(manager.events.filter(event => event.type === 'subagent/manager-mode')).toHaveLength(1)

    const fork = ctx.sessions.fork(manager, undefined, SessionId('manager-fork'))
    expect(isManagerSession(fork)).toBe(false)
    markManagerSession(fork)
    expect(isManagerSession(fork)).toBe(true)

    fork.append('subagent/manager-mode', {
      version: 2,
      managerSessionId: fork.id,
    } as never)
    expect(isManagerSession(fork)).toBe(false)
    fork.append('subagent/manager-mode', {
      version: 1,
      managerSessionId: '',
    } as never)
    expect(isManagerSession(fork)).toBe(false)
    fork.append('subagent/manager-mode', {
      version: 1,
      managerSessionId: 42,
    } as never)
    expect(isManagerSession(fork)).toBe(false)

    await ctx.fiber.dispose()
  })

  it('persists and cold-recovers the team manager marker', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const root = mkdtempSync(join(tmpdir(), 'dsh-manager-mode-persist-'))
    await ctx.plugin(JsonlSessionPersistence, { root })
    const id = SessionId('manager')
    await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt: 1000,
    })
    await ctx.sessionPersistence.append(id, [
      {
        type: 'subagent/manager-mode',
        seq: 0,
        time: 1,
        data: { version: 1, managerSessionId: id },
      },
    ])
    // A cold read goes through the persistence read path, which must recognize
    // the marker event type rather than refusing the log as foreign vocabulary.
    const loaded = await ctx.sessionPersistence.load(id)
    const markers = loaded.events.filter(event => event.type === 'subagent/manager-mode')
    expect(markers).toHaveLength(1)
    expect(markers[0]?.data).toEqual({ version: 1, managerSessionId: id })
    const recovered = Session.create(loaded.meta.id, [...loaded.events], loaded.meta)
    expect(isManagerSession(recovered)).toBe(true)
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
})

describe('manager-mode descendant relay', () => {
  it('mirrors every selected descendant direction and suppresses loops or manager-origin sends', async () => {
    const { ctx, manager, worker, adapter } = await setupRelay()
    const observed: UserMessage[] = []
    const workerObserved: UserMessage[] = []
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (message.source.kind !== 'manager-observation') return
      if (agent === manager) observed.push(message)
      if (agent === worker) workerObserved.push(message)
    })

    appendMessage(worker.session, { kind: 'user' }, 'before marker')
    expect(observed).toEqual([])

    markManagerSession(manager.session)
    appendMessage(worker.session, {
      kind: 'coordinator', form: 'relay', senderSessionId: manager.id,
    }, 'manager already knows this')
    appendMessage(worker.session, { kind: 'plugin', plugin: 'ignored' }, 'plugin context')
    expect(observed).toEqual([])

    appendMessage(worker.session, { kind: 'user' }, 'direct user message')
    await vi.waitFor(() => {
      expect(adapter.requests.some(request => request.sessionId === manager.id)).toBe(true)
      expect(manager.status).toBe('running')
    })
    appendMessage(worker.session, {
      kind: 'coordinator', form: 'relay', senderSessionId: SessionId('peer'),
    }, 'peer directive')
    appendMessage(worker.session, {
      kind: 'subagent-report', form: 'relay', senderSessionId: SessionId('nested'),
    }, 'nested report')
    appendMessage(worker.session, {
      kind: 'subagent-settled', form: 'notice', summary: 'nested settled',
      senderSessionId: SessionId('nested'),
    }, 'nested settlement')
    appendMessage(worker.session, {
      kind: 'manager-observation', form: 'relay', observedKind: 'user',
      senderSessionId: worker.id, targetSessionId: worker.id,
    }, 'already mirrored')

    expect(observed).toHaveLength(4)
    expect(observed.map(message => message.source)).toEqual([
      {
        kind: 'manager-observation', form: 'relay', observedKind: 'user',
        senderSessionId: worker.id, targetSessionId: worker.id,
      },
      {
        kind: 'manager-observation', form: 'relay', observedKind: 'coordinator',
        senderSessionId: SessionId('peer'), targetSessionId: worker.id,
      },
      {
        kind: 'manager-observation', form: 'relay', observedKind: 'subagent-report',
        senderSessionId: SessionId('nested'), targetSessionId: worker.id,
      },
      {
        kind: 'manager-observation', form: 'relay', observedKind: 'subagent-settled',
        senderSessionId: SessionId('nested'), targetSessionId: worker.id,
      },
    ])
    expect(observed.map(message => message.content[0])).toEqual([
      { type: 'text', text: `[Manager observation: the user messaged agent ${worker.id} directly.]\n` },
      { type: 'text', text: `[Manager observation: agent peer messaged agent ${worker.id}.]\n` },
      { type: 'text', text: `[Manager observation: nested agent nested reported to agent ${worker.id}.]\n` },
      { type: 'text', text: `[Manager observation: nested agent nested settled under agent ${worker.id}.]\n` },
    ])
    expect(observed.map(message => message.content[1])).toEqual([
      { type: 'text', text: 'direct user message' },
      { type: 'text', text: 'peer directive' },
      { type: 'text', text: 'nested report' },
      { type: 'text', text: 'nested settlement' },
    ])

    const nested = ctx.sessions.create(SessionId('nested-worker'), {
      meta: { parentSession: worker.id, origin: 'subagent', delegationDepth: 2 },
    })
    appendMessage(nested, { kind: 'user' }, 'nested direct user message')
    expect(observed.at(-1)?.source).toEqual({
      kind: 'manager-observation', form: 'relay', observedKind: 'user',
      senderSessionId: nested.id, targetSessionId: nested.id,
    })

    markManagerSession(worker.session)
    appendMessage(nested, { kind: 'user' }, 'nearest manager boundary')
    expect(workerObserved).toHaveLength(1)
    expect(workerObserved[0]?.source).toEqual({
      kind: 'manager-observation', form: 'relay', observedKind: 'user',
      senderSessionId: nested.id, targetSessionId: nested.id,
    })
    appendMessage(worker.session, { kind: 'user' }, 'marked session is a boundary')
    appendMessage(manager.session, {
      kind: 'subagent-report', form: 'relay', senderSessionId: worker.id,
    }, 'direct report already arrived')
    expect(observed).toHaveLength(5)
  })

  it('relays only visible content and keeps hidden payloads out of the manager request', async () => {
    const { ctx, manager, worker, adapter } = await setupRelay()
    const observed: UserMessage[] = []
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === manager && message.source.kind === 'manager-observation') observed.push(message)
    })
    markManagerSession(manager.session)

    appendMessage(worker.session, { kind: 'user' }, [
      { type: 'text', text: 'visible request' },
      { type: 'reasoning', text: 'private manager reasoning' },
      {
        type: 'tool-call',
        id: CallId('private-call-id'),
        name: 'read',
        arguments: '{"path":"private.txt"}',
      },
      {
        type: 'tool-result',
        toolCallId: CallId('private-call-id'),
        content: [{ type: 'text', text: 'private tool result' }],
      },
      { type: 'image', attachment: {} as never },
    ])

    await vi.waitFor(() => {
      expect(observed).toHaveLength(1)
      expect(adapter.requests.some(request => request.sessionId === manager.id)).toBe(true)
    })
    expect(observed[0]?.content).toEqual([
      { type: 'text', text: `[Manager observation: the user messaged agent ${worker.id} directly.]\n` },
      { type: 'text', text: 'visible request\n[tool-call read]\n[image]' },
    ])
    const managerLog = JSON.stringify(manager.session.events)
    const providerRequests = JSON.stringify(adapter.requests)
    for (const hidden of [
      'private manager reasoning',
      'private-call-id',
      'private.txt',
      'private tool result',
    ]) {
      expect(managerLog).not.toContain(hidden)
      expect(providerRequests).not.toContain(hidden)
    }

    appendMessage(worker.session, { kind: 'user' }, [{ type: 'reasoning', text: 'reasoning only' }])
    expect(observed).toHaveLength(1)

    appendMessage(worker.session, {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'runtime-authored settlement summary',
      senderSessionId: SessionId('nested'),
    }, [{ type: 'reasoning', text: 'private settlement reasoning' }])
    expect(observed).toHaveLength(2)
    expect(observed[1]?.content[1]).toEqual({ type: 'text', text: 'runtime-authored settlement summary' })
  })

  it('stops at a missing parent or a cyclic live lineage', async () => {
    const { ctx } = await setupRelay()
    const missing = ctx.sessions.create(SessionId('missing-child'), {
      meta: { parentSession: SessionId('not-live') },
    })
    appendMessage(missing, { kind: 'user' }, 'no live ancestor')

    const cycleTarget = ctx.sessions.create(SessionId('cycle-target'), {
      meta: { parentSession: SessionId('cycle-a') },
    })
    const cycleA = {
      id: SessionId('cycle-a'),
      session: {
        id: SessionId('cycle-a'),
        header: { parentSession: SessionId('cycle-b') },
        events: [],
      },
    } as unknown as Agent
    const cycleB = {
      id: SessionId('cycle-b'),
      session: {
        id: SessionId('cycle-b'),
        header: { parentSession: SessionId('cycle-a') },
        events: [],
      },
    } as unknown as Agent
    const get = vi.spyOn(ctx.agents, 'get').mockImplementation((id) => {
      if (id === cycleA.id) return cycleA
      if (id === cycleB.id) return cycleB
      return undefined
    })
    appendMessage(cycleTarget, { kind: 'user' }, 'cyclic ancestor')
    expect(get).toHaveBeenCalledTimes(2)
  })
})
