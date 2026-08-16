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
  REFLECTOR_LIST_SESSIONS_TOOL,
  REFLECTOR_READ_EVENTS_TOOL,
  REFLECTOR_SETTINGS_NAMESPACE,
  type ReflectorSettings,
} from '@deepseek-ai/dsh-host-session-reflector'
import {
  assertFixtureInventory,
  compareOrRefreshGolden,
  launchWebScaffold,
} from './scaffold.ts'

const OVERLAY = fileURLToPath(new URL('./session-reflector-flow.overlay.yml', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/session-reflector-flow', import.meta.url))
const EXPECTED = join(SNAPSHOT_DIR, 'flow.expected.json')
const FIXTURE_INVENTORY = ['flow.expected.json']
const TARGET_SESSION_ID = SessionId('session-reflector-flow-target')
const LIST_CALL_ID = CallId('reflector-flow-list')
const READ_CALL_ID = CallId('reflector-flow-read')
const INITIAL_TEXT = 'initial target activity'
const PRIVATE_REASONING = 'TARGET_PRIVATE_REASONING'
const TARGET_RESULT = 'TARGET_COMPLETE'
const REFLECTOR_DONE = 'REFLECTOR_ANALYSIS_DONE'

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

/** Stable reasoning plus visible text, proving the read fold keeps reasoning private. */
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

/** Last durable tool result in one assembled request, when present. */
function lastToolResult(options: GenerateOptions) {
  return options.messages.flatMap(message => message.content.filter(block => block.type === 'tool-result')).at(-1)
}

/** Visible text carried by one rendered tool result. */
function renderedResultText(result: NonNullable<ReturnType<typeof lastToolResult>>): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

/** Stable System Reflector mode section from one assembled system prompt. */
function reflectorModeSection(system: string): string {
  const start = system.indexOf('# Session reflector mode')
  if (start < 0) throw new Error('assembled system prompt omitted Session reflector mode')
  const end = system.indexOf('\n# ', start + 2)
  return system.slice(start, end < 0 ? undefined : end).trim()
}

/** Assistant text values recorded in one Session. */
function assistantTexts(session: Pick<Session, 'events'>): string[] {
  return session.events.flatMap(event => event.type === 'assistant/message'
    ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
    : [])
}

/**
 * Deterministic LLM boundary for both the target and the Reflector Session.
 * The Reflector route is detected by its two Host-injected tools, then driven
 * through a directory read and a target read before a final text answer.
 */
class ReflectorFlowAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  reflectorSystem: string | undefined
  reflectorToolSchemas: ToolSchema[] | undefined
  listResultText: string | undefined
  readResultText: string | undefined

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Session Reflector test' }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'reflector-test', name: 'Session Reflector test' }])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, contextWindow: 128_000 })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const tools = new Set(options.tools?.map(tool => tool.name) ?? [])
    if (tools.has(REFLECTOR_LIST_SESSIONS_TOOL) && tools.has(REFLECTOR_READ_EVENTS_TOOL)) {
      this.reflectorSystem ??= options.system
      this.reflectorToolSchemas ??= (options.tools ?? [])
        .filter(tool => tool.name === REFLECTOR_LIST_SESSIONS_TOOL || tool.name === REFLECTOR_READ_EVENTS_TOOL)
        .map(tool => ({ ...tool, parameters: { ...tool.parameters } }))
        .sort((left, right) => left.name.localeCompare(right.name))
      const result = lastToolResult(options)
      if (result === undefined) {
        for (const chunk of toolCallChunks(LIST_CALL_ID, REFLECTOR_LIST_SESSIONS_TOOL, {})) yield chunk
        return
      }
      if (result.toolCallId === LIST_CALL_ID) {
        this.listResultText = renderedResultText(result)
        for (const chunk of toolCallChunks(READ_CALL_ID, REFLECTOR_READ_EVENTS_TOOL, {
          session_id: TARGET_SESSION_ID,
          range: 'full',
        })) yield chunk
        return
      }
      if (result.toolCallId === READ_CALL_ID) {
        this.readResultText = renderedResultText(result)
        for (const chunk of textChunks(REFLECTOR_DONE)) yield chunk
        return
      }
      throw new Error('reflector route received an unexpected tool result')
    }

    if (options.sessionId === TARGET_SESSION_ID) {
      for (const chunk of reasoningThenTextChunks(PRIVATE_REASONING, TARGET_RESULT)) yield chunk
      return
    }
    throw new Error(`unexpected model route for session ${String(options.sessionId)}`)
  }
}

it('snapshots a usable read-only directory-and-read loop over a real main session', async () => {
  const scaffold = await launchWebScaffold({ extraOverlayPath: OVERLAY })
  const adapter = new ReflectorFlowAdapter()
  scaffold.ctx.llm.registerAdapter(['reflector-test'], adapter)
  let targetHandle: AgentHandle | undefined
  try {
    const reflector = await vi.waitFor(() => {
      const found = scaffold.ctx.agents.list().find(agent => agent.session.header.agentPreset === 'session-reflector')
      expect(found).toBeDefined()
      return found!
    })
    // One singleton: the reserved preset marks exactly the dedicated session.
    expect(scaffold.ctx.agents.list().filter(agent => agent.session.header.agentPreset === 'session-reflector')).toHaveLength(1)

    // The Host-owned identity is persisted before the session publishes; the
    // runtime already registered this namespace, so read it rather than re-registering.
    const reflectorSettings = scaffold.ctx.settings.get(REFLECTOR_SETTINGS_NAMESPACE) as ReflectorSettings
    expect(reflectorSettings.sessionId).toBe(reflector.id)

    expect(scaffold.ctx.tools.schemas(reflector).map(schema => schema.name))
      .toEqual(expect.arrayContaining([REFLECTOR_LIST_SESSIONS_TOOL, REFLECTOR_READ_EVENTS_TOOL]))

    targetHandle = await scaffold.ctx.agents.create({
      sessionId: TARGET_SESSION_ID,
      meta: { cwd: scaffold.workspaceCwd, agentPreset: 'standard' },
      agentOptions: { provider: 'reflector-test', model: 'reflector-test' },
      setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx, 'standard').then(() => undefined),
    })
    expect(scaffold.ctx.tools.schemas(targetHandle.agent).map(schema => schema.name)
      .filter(name => name.startsWith('reflector_'))).toEqual([])

    // The target produces one visible assistant answer with private reasoning.
    targetHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: INITIAL_TEXT }],
      source: { kind: 'user' },
    }))
    await vi.waitFor(() => {
      expect(assistantTexts(targetHandle!.agent.session)).toContain(TARGET_RESULT)
    }, { timeout: 20_000 })
    await scaffold.ctx.sessions.flush(targetHandle.agent.session)

    // Wake the Reflector, which reads the directory and then the target.
    reflector.followup(createUserMessage({
      content: [{ type: 'text', text: 'analyze the target session' }],
      source: { kind: 'user' },
    }))
    await vi.waitFor(() => {
      expect(adapter.readResultText).toBeDefined()
    }, { timeout: 20_000 })

    const listResult = adapter.listResultText ?? 'missing list result'
    const readResult = adapter.readResultText ?? 'missing read result'
    expect(listResult).toContain(TARGET_SESSION_ID)
    expect(readResult).toContain(TARGET_RESULT)
    expect(readResult).not.toContain(PRIVATE_REASONING)

    if (adapter.reflectorSystem === undefined) throw new Error('model never received a reflector system prompt')
    if (adapter.reflectorToolSchemas === undefined) throw new Error('model never received reflector tool schemas')

    // The reflector's reserved cwd and the target workspace both nest the
    // scaffold workspace as a prefix, and the runtime-context snapshot
    // JSON-stringifies that path (escaped separators on Windows). Collapse the
    // longer reflector cwd first so its workspace prefix is absorbed, then
    // every raw and escaped spelling of the remaining workspace path.
    const reflectorCwd = reflector.session.header.cwd
    if (reflectorCwd === undefined) throw new Error('reflector session omitted its reserved cwd')
    const normalizePaths = (text: string): string => text
      .split(reflectorCwd).join('{{reflectorCwd}}')
      .split(JSON.stringify(reflectorCwd).slice(1, -1)).join('{{reflectorCwd}}')
      .split(scaffold.workspaceCwd).join('{{workspace}}')
      .split(JSON.stringify(scaffold.workspaceCwd).slice(1, -1)).join('{{workspace}}')

    const projection = {
      reflectorMode: reflectorModeSection(adapter.reflectorSystem),
      reflectorToolSchemas: adapter.reflectorToolSchemas,
      reflectorTools: scaffold.ctx.tools.schemas(reflector).map(schema => schema.name)
        .filter(name => name.startsWith('reflector_')).sort(),
      targetReflectorTools: scaffold.ctx.tools.schemas(targetHandle.agent).map(schema => schema.name)
        .filter(name => name.startsWith('reflector_')).sort(),
      settingsSessionId: reflectorSettings.sessionId === reflector.id,
      listResult: normalizePaths(listResult)
        .split(reflector.id).join('{{reflectorId}}')
        .replace(/createdAt=\d+/g, 'createdAt={{timestamp}}'),
      readResult: normalizePaths(readResult.replace(/#\d+/g, '#{{seq}}')),
      reflectorAssistant: assistantTexts(reflector.session).includes(REFLECTOR_DONE),
    }
    await compareOrRefreshGolden(EXPECTED, JSON.stringify(projection, null, 2), scaffold.mode)
    await assertFixtureInventory(SNAPSHOT_DIR, FIXTURE_INVENTORY)
  } finally {
    await targetHandle?.dispose()
    await scaffold.close()
  }
}, 120_000)
