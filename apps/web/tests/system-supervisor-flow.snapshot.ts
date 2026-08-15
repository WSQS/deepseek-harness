import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import {
  CallId,
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import {
  SUPERVISOR_LIST_SESSIONS_TOOL,
  SUPERVISOR_SEND_MESSAGE_TOOL,
} from '@deepseek-ai/dsh-host-system-supervisor'
import {
  assertFixtureInventory,
  compareOrRefreshGolden,
  launchWebScaffold,
} from './scaffold.ts'

const OVERLAY = fileURLToPath(new URL('./system-supervisor-flow.overlay.yml', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/system-supervisor-flow', import.meta.url))
const EXPECTED = join(SNAPSHOT_DIR, 'flow.expected.json')
const TARGET_SESSION_ID = SessionId('system-supervisor-flow-target')
const DIRECTORY_CALL_ID = CallId('supervisor-flow-directory')
const COMMAND_CALL_ID = CallId('supervisor-flow-command')
const TARGET_TOOL_CALL_ID = CallId('supervisor-flow-target-tool')
const INITIAL_TEXT = 'initial target activity'
const COMMAND_TEXT = 'complete the supervisor command'
const INITIAL_RESULT = 'TARGET_INITIAL_COMPLETE'
const COMMAND_RESULT = 'TARGET_COMMAND_COMPLETE'
const PRIVATE_REASONING = 'TARGET_PRIVATE_REASONING'
const OBSERVED_RESULT = 'SUPERVISOR_OBSERVED_TARGET_COMPLETION'

/** Stable text response chunks for the deterministic keyless adapter. */
function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Stable reasoning plus visible text, proving observation keeps the reasoning private. */
function reasoningThenTextChunks(reasoning: string, text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: reasoning },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text },
    { type: 'block-end', index: 1, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 8 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Stable tool-call chunks with one complete JSON argument object. */
function toolCallChunks(callId: CallId, name: string, args: unknown): StreamChunk[] {
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsJson },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: callId, name, arguments: argumentsJson },
    },
    { type: 'usage', usage: { inputTokens: 12, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/** Read every model-visible text and tool-result text in one request. */
function requestText(options: GenerateOptions): string {
  return options.messages.flatMap(message => message.content.flatMap((block): string[] => {
    if (block.type === 'text' || block.type === 'reasoning') return [block.text]
    if (block.type === 'tool-result') {
      return block.content.flatMap(content => content.type === 'text' ? [content.text] : [])
    }
    return []
  })).join('\n')
}

/** Stable System Supervisor mode section from one assembled system prompt. */
function supervisorModeSection(system: string): string {
  const start = system.indexOf('# System supervisor mode')
  if (start < 0) throw new Error('assembled system prompt omitted System supervisor mode')
  const end = system.indexOf('\n# ', start + 2)
  return system.slice(start, end < 0 ? undefined : end).trim()
}

/** Last durable tool result in one assembled request, when present. */
function lastToolResult(options: GenerateOptions) {
  return options.messages.flatMap(message => message.content.filter(block => block.type === 'tool-result')).at(-1)
}

/**
 * Deterministic LLM boundary for both the target and the Supervisor Session.
 * The target's initial turn stays open until the command tool reports inbox
 * acceptance, proving that Host commands queue a later turn rather than steer.
 */
class SupervisorFlowAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  directoryResultText: string | undefined
  commandResultText: string | undefined
  supervisorSystem: string | undefined
  supervisorToolSchemas: ToolSchema[] | undefined
  private readonly initialGate = Promise.withResolvers<undefined>()
  private initialReleased = false

  releaseInitial(): void {
    if (this.initialReleased) return
    this.initialReleased = true
    this.initialGate.resolve(undefined)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'System Supervisor test' }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'supervisor-test', name: 'System Supervisor test' }])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, contextWindow: 128_000 })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (options.sessionId === TARGET_SESSION_ID) {
      const text = requestText(options)
      if (text.includes(COMMAND_TEXT)) {
        const result = lastToolResult(options)
        if (result?.toolCallId === TARGET_TOOL_CALL_ID) {
          for (const chunk of reasoningThenTextChunks(PRIVATE_REASONING, COMMAND_RESULT)) yield chunk
        } else {
          for (const chunk of toolCallChunks(TARGET_TOOL_CALL_ID, 'todo_write', {
            todos: [{ content: 'Record Supervisor flow execution', status: 'completed' }],
          })) yield chunk
        }
        return
      }
      await this.initialGate.promise
      for (const chunk of textChunks(INITIAL_RESULT)) yield chunk
      return
    }

    this.supervisorSystem ??= options.system
    this.supervisorToolSchemas ??= (options.tools ?? [])
      .filter(tool => tool.name === SUPERVISOR_LIST_SESSIONS_TOOL || tool.name === SUPERVISOR_SEND_MESSAGE_TOOL)
      .map(tool => ({ ...tool, parameters: { ...tool.parameters } }))
      .sort((left, right) => left.name.localeCompare(right.name))
    const supervisorTools = new Set(options.tools?.map(tool => tool.name) ?? [])
    if (!supervisorTools.has(SUPERVISOR_LIST_SESSIONS_TOOL)
      || !supervisorTools.has(SUPERVISOR_SEND_MESSAGE_TOOL)) {
      throw new Error(`unexpected model route for session ${String(options.sessionId)}`)
    }
    const result = lastToolResult(options)
    if (result === undefined) {
      for (const chunk of toolCallChunks(DIRECTORY_CALL_ID, SUPERVISOR_LIST_SESSIONS_TOOL, {})) yield chunk
      return
    }
    const renderedResult = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    if (result.toolCallId === DIRECTORY_CALL_ID) {
      this.directoryResultText = renderedResult
      if (!renderedResult.includes(TARGET_SESSION_ID)) throw new Error('supervisor directory omitted the live target')
      for (const chunk of toolCallChunks(COMMAND_CALL_ID, SUPERVISOR_SEND_MESSAGE_TOOL, {
        target_session_id: TARGET_SESSION_ID,
        message: COMMAND_TEXT,
      })) yield chunk
      return
    }
    if (result.toolCallId === COMMAND_CALL_ID) this.commandResultText = renderedResult
    const text = requestText(options)
    const reply = text.includes(COMMAND_RESULT) ? OBSERVED_RESULT : 'SUPERVISOR_COMMAND_ACCEPTED'
    for (const chunk of textChunks(reply)) yield chunk
  }
}

/** Assistant text values recorded in one Session. */
function assistantTexts(session: Session): string[] {
  return session.events.flatMap(event => event.type === 'assistant/message'
    ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
    : [])
}

it('snapshots a usable Host directory-command-observation loop', async () => {
  const scaffold = await launchWebScaffold({ extraOverlayPath: OVERLAY })
  const adapter = new SupervisorFlowAdapter()
  scaffold.ctx.llm.registerAdapter(['supervisor-test'], adapter)
  let targetHandle: AgentHandle | undefined
  try {
    const supervisor = await vi.waitFor(() => {
      const found = scaffold.ctx.agents.list().find(agent => agent.session.header.agentPreset === 'system-supervisor')
      expect(found).toBeDefined()
      return found!
    })
    targetHandle = await scaffold.ctx.agents.create({
      sessionId: TARGET_SESSION_ID,
      meta: { cwd: scaffold.workspaceCwd, agentPreset: 'standard' },
      agentOptions: { provider: 'supervisor-test', model: 'supervisor-test' },
      setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx, 'standard').then(() => undefined),
    })

    expect(scaffold.ctx.tools.schemas(supervisor).map(schema => schema.name))
      .toEqual(expect.arrayContaining([SUPERVISOR_LIST_SESSIONS_TOOL, SUPERVISOR_SEND_MESSAGE_TOOL]))
    expect(scaffold.ctx.tools.schemas(targetHandle.agent).map(schema => schema.name)
      .filter(name => name.startsWith('supervisor_'))).toEqual([])

    targetHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: INITIAL_TEXT }],
      source: { kind: 'user' },
    }))

    await vi.waitFor(() => {
      expect(supervisor.session.events.some(event =>
        event.type === 'tool/result' && event.data.message.source.callId === COMMAND_CALL_ID)).toBe(true)
    }, { timeout: 20_000 })
    const acceptedCommand = targetHandle.agent.inbox.nextTurn.find(message => message.source.kind === 'supervisor')
    if (acceptedCommand === undefined || acceptedCommand.source.kind !== 'supervisor') {
      throw new Error('accepted supervisor command is not pending in the target inbox')
    }
    const insertionEvent = targetHandle.agent.session.events.find(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => message.id === acceptedCommand.id))
    if (insertionEvent?.type !== 'agent/inbox/spliced') {
      throw new Error('accepted supervisor command has no durable inbox insertion')
    }
    await vi.waitFor(() => {
      expect(adapter.commandResultText).toContain(acceptedCommand.id)
    }, { timeout: 20_000 })
    adapter.releaseInitial()

    await vi.waitFor(() => {
      expect(assistantTexts(targetHandle!.agent.session)).toContain(COMMAND_RESULT)
      expect(supervisor.session.events.some(event => event.type === 'user/message'
        && event.data.source.kind === 'supervisor-observation'
        && event.data.content.some(block => block.type === 'text' && block.text.includes(COMMAND_RESULT)))).toBe(true)
      expect(assistantTexts(supervisor.session)).toContain(OBSERVED_RESULT)
    }, { timeout: 20_000 })

    const directory = adapter.directoryResultText
    if (directory === undefined) throw new Error('model never received the directory result')
    const targetRow = directory.split('\n').find(line => line.startsWith(`${TARGET_SESSION_ID} `))
    if (targetRow === undefined) throw new Error(`directory result has no target row: ${JSON.stringify(directory)}`)
    const normalizedTargetRow = targetRow
      .replace(/createdAt=\d+/, 'createdAt={{timestamp}}')
      .replace(scaffold.workspaceCwd, '{{workspace}}')
    const commandEvent = targetHandle.agent.session.events.find(event =>
      event.type === 'user/message' && event.data.source.kind === 'supervisor')
    if (commandEvent?.type !== 'user/message' || commandEvent.data.source.kind !== 'supervisor') {
      throw new Error('target session did not durably record the supervisor command')
    }
    const observationEvent = supervisor.session.events.find(event => event.type === 'user/message'
      && event.data.source.kind === 'supervisor-observation'
      && event.data.content.some(block => block.type === 'text' && block.text.includes(COMMAND_RESULT)))
    if (observationEvent?.type !== 'user/message') {
      throw new Error('supervisor session omitted the model-visible completion observation')
    }
    const observationText = observationEvent.data.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])
      .join('\n')
      .replace(/#\d+/g, '#{{seq}}')
      .replace(/at=\d+/g, 'at={{timestamp}}')
    const observedIntermediateToolCall = supervisor.session.events.some(event => event.type === 'user/message'
      && event.data.source.kind === 'supervisor-observation'
      && event.data.content.some(block => block.type === 'text' && block.text.includes('[tool-call todo_write]')))
    const supervisorObservedReasoning = supervisor.session.events.some(event => event.type === 'user/message'
      && event.data.source.kind === 'supervisor-observation'
      && event.data.content.some(block => block.type === 'text' && block.text.includes(PRIVATE_REASONING)))
    const supervisorProviderSawReasoning = adapter.requests.some(request => request.sessionId === supervisor.id
      && requestText(request).includes(PRIVATE_REASONING))
    expect(observedIntermediateToolCall).toBe(false)
    expect(supervisorObservedReasoning).toBe(false)
    expect(supervisorProviderSawReasoning).toBe(false)
    if (adapter.supervisorSystem === undefined) throw new Error('model never received a supervisor system prompt')
    if (adapter.supervisorToolSchemas === undefined) throw new Error('model never received supervisor tool schemas')
    const durableToolEvents: Array<{
      type: 'tool/call' | 'tool/result'
      callId: string
      name?: string
      isError?: boolean
    }> = []
    for (const event of supervisor.session.events) {
      if (event.type === 'tool/call'
        && (event.data.callId === DIRECTORY_CALL_ID || event.data.callId === COMMAND_CALL_ID)) {
        durableToolEvents.push({ type: event.type, callId: event.data.callId, name: event.data.name })
      }
      if (event.type === 'tool/result'
        && (event.data.message.source.callId === DIRECTORY_CALL_ID
          || event.data.message.source.callId === COMMAND_CALL_ID)) {
        durableToolEvents.push({
          type: event.type,
          callId: event.data.message.source.callId,
          isError: event.data.message.content[0].isError ?? false,
        })
      }
    }
    const projection = {
      supervisorMode: supervisorModeSection(adapter.supervisorSystem),
      supervisorToolSchemas: adapter.supervisorToolSchemas,
      supervisorTools: scaffold.ctx.tools.schemas(supervisor).map(schema => schema.name)
        .filter(name => name.startsWith('supervisor_')).sort(),
      targetSupervisorTools: scaffold.ctx.tools.schemas(targetHandle.agent).map(schema => schema.name)
        .filter(name => name.startsWith('supervisor_')).sort(),
      directoryTargetRow: normalizedTargetRow,
      commandResult: (adapter.commandResultText ?? 'missing command result')
        .replace(/target message [0-9a-f-]{36}/, 'target message {{messageId}}'),
      targetInboxInsertion: {
        messageId: '{{messageId}}',
        content: acceptedCommand.content,
        source: {
          ...acceptedCommand.source,
          senderSessionId: '{{supervisorSessionId}}',
        },
      },
      targetClaimedCommand: {
        messageId: '{{messageId}}',
        content: commandEvent.data.content,
        source: {
          ...commandEvent.data.source,
          senderSessionId: '{{supervisorSessionId}}',
        },
      },
      targetAssistantMessages: assistantTexts(targetHandle.agent.session),
      supervisorCompletionObservation: observationText,
      supervisorObservedIntermediateToolCall: observedIntermediateToolCall,
      supervisorObservedReasoning,
      supervisorProviderSawReasoning,
      supervisorObservedCompletion: assistantTexts(supervisor.session).includes(OBSERVED_RESULT),
      durableSupervisorToolEvents: durableToolEvents,
    }
    await compareOrRefreshGolden(EXPECTED, JSON.stringify(projection, null, 2), scaffold.mode)
    await assertFixtureInventory(SNAPSHOT_DIR, ['flow.expected.json'])
  } finally {
    adapter.releaseInitial()
    await targetHandle?.dispose()
    await scaffold.close()
  }
}, 120_000)
