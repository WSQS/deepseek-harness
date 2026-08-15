/** Model-facing supervisor command tool: admission, routing, and durable attribution. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CallId, MessageId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId, type UserMessage } from '@deepseek-ai/dsh-session'
import type { SupervisorFollowupCapability } from '@deepseek-ai/dsh-subagent'
import {
  registerSupervisorCommandTool,
  renderSupervisorCommand,
  SUPERVISOR_SEND_MESSAGE_TOOL,
} from '../src/command-tool.ts'

const signal = new AbortController().signal
let ctx: Context

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined as never
})

type FollowupSpy = ReturnType<typeof vi.fn<(input: UserMessage) => void>>

interface Mounted {
  context: Context
  followupContinuable: ReturnType<typeof vi.fn>
}

async function mount(
  isSupervisorActive: () => boolean = () => true,
  exposeCapability = true,
): Promise<Mounted> {
  const context = new Context()
  await mountAgentLoopTestDependencies(context)
  const followupContinuable = vi.fn(async () => ({
    commandId: CallId('continuation-command'),
    messageId: MessageId('accepted-subagent-message'),
  }))
  const capability: SupervisorFollowupCapability = {
    followup: followupContinuable,
    dispose: vi.fn(),
  }
  registerTarget(context, 'supervisor')
  registerSupervisorCommandTool(
    context,
    context,
    SessionId('supervisor'),
    () => exposeCapability ? capability : undefined,
    isSupervisorActive,
  )
  ctx = context
  return { context, followupContinuable }
}

/** Register a minimal exact live Agent for command routing. */
function registerTarget(
  context: Context,
  id: string,
  origin?: 'subagent',
): { agent: Agent; followup: FollowupSpy } {
  const sessionId = SessionId(id)
  const followup = vi.fn<(input: UserMessage) => void>()
  const agent = {
    id: sessionId,
    status: 'idle',
    session: {
      id: sessionId,
      header: {
        version: SESSION_FORMAT_VERSION,
        id: sessionId,
        createdAt: 1,
        ...origin === undefined ? {} : { origin },
      },
    },
    send: (input: UserMessage) => { followup(input) },
    followup,
  } as unknown as Agent
  context.agents.register(agent)
  return { agent, followup }
}

async function execute(
  context: Context,
  targetSessionId: string,
  agentId = 'supervisor',
  callingAgent = context.agents.get(SessionId(agentId))
    ?? ({ id: SessionId(agentId), session: undefined as never } as unknown as Agent),
) {
  return context.tools.execute({
    signal,
    callId: CallId('supervisor-command-call'),
    name: SUPERVISOR_SEND_MESSAGE_TOOL,
    arguments: { target_session_id: targetSessionId, message: 'continue the task' },
    agent: callingAgent,
  })
}

function resultText(result: Awaited<ReturnType<typeof execute>>): string {
  const block = result.content[0]
  return block?.type === 'text' ? block.text : ''
}

describe('renderSupervisorCommand', () => {
  it('renders the accepted command and target identities', () => {
    expect(renderSupervisorCommand({
      commandId: CallId('command-1'),
      messageId: MessageId('message-1'),
      targetSessionId: SessionId('target-1'),
    })).toBe("supervisor command command-1 queued as target message message-1 for session target-1's next turn")
  })
})

describe('registerSupervisorCommandTool', () => {
  it('registers the Host-injected command schema', async () => {
    const { context } = await mount()
    const schema = context.tools.schemas().find(candidate => candidate.name === SUPERVISOR_SEND_MESSAGE_TOOL)
    expect(schema?.description).toContain('live ordinary Agents')
    expect(schema?.description).toContain('failure means the message was not delivered')
    expect(schema?.parameters).toMatchObject({
      type: 'object',
      properties: {
        target_session_id: { type: 'string' },
        message: { type: 'string' },
      },
    })
    expect(schema?.parameters.required).toEqual(['target_session_id', 'message'])
  })

  it('fails closed outside the exact live supervisor Agent', async () => {
    const { context } = await mount()
    const wrongId = await execute(context, 'target', 'other')
    expect(wrongId.isError).toBe(true)
    expect(resultText(wrongId)).toContain('only available to the exact live supervisor Agent')

    const impostor = { id: SessionId('supervisor'), session: undefined as never } as unknown as Agent
    const sameId = await execute(context, 'target', 'supervisor', impostor)
    expect(sameId.isError).toBe(true)
    expect(resultText(sameId)).toContain('only available to the exact live supervisor Agent')
  })

  it('fails closed after the supervisor runtime closes', async () => {
    const { context } = await mount(() => false)
    const result = await execute(context, 'target')
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('only available to the exact live supervisor Agent')
  })

  it('fails closed before the exact-Agent-bound capability is published', async () => {
    const { context } = await mount(() => true, false)
    const result = await execute(context, 'target')
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('only available to the exact live supervisor Agent')
  })

  it('rejects the supervisor itself and unavailable ordinary targets', async () => {
    const { context } = await mount()
    const self = await execute(context, 'supervisor')
    expect(self.isError).toBe(true)
    expect(resultText(self)).toContain('cannot target the supervisor session')

    const absent = await execute(context, 'missing')
    expect(absent.isError).toBe(true)
    expect(resultText(absent)).toContain('is not a live Agent')
    expect(resultText(absent)).toContain('message was not delivered')

    const { followup } = registerTarget(context, 'closing')
    followup.mockImplementation(() => {
      throw new Error('agent "closing" is closing and does not accept input')
    })
    const closing = await execute(context, 'closing')
    expect(closing.isError).toBe(true)
    expect(resultText(closing)).toContain('did not deliver to "closing"')
    expect(resultText(closing)).toContain('does not accept input')
    expect(followup).toHaveBeenCalledTimes(1)
  })

  it('delivers directly to a live ordinary Agent with supervisor attribution', async () => {
    const { context, followupContinuable } = await mount()
    const { followup } = registerTarget(context, 'ordinary')
    const result = await execute(context, 'ordinary')

    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({
      commandId: CallId('supervisor-command-call'),
      targetSessionId: SessionId('ordinary'),
    })
    expect(followup).toHaveBeenCalledTimes(1)
    const message = followup.mock.calls[0]?.[0]
    expect(message?.content).toEqual([{ type: 'text', text: 'continue the task' }])
    expect(message?.source).toEqual({
      kind: 'supervisor',
      form: 'relay',
      senderSessionId: SessionId('supervisor'),
      commandId: CallId('supervisor-command-call'),
    })
    expect(result.value).toMatchObject({ messageId: message?.id })
    expect(followupContinuable).not.toHaveBeenCalled()
  })

  it('routes a live subagent through supervisor continuation admission', async () => {
    const { context, followupContinuable } = await mount()
    const { followup } = registerTarget(context, 'child', 'subagent')
    const result = await execute(context, 'child')

    expect(result.isError).toBe(false)
    expect(followup).not.toHaveBeenCalled()
    expect(followupContinuable).toHaveBeenCalledWith(
      SessionId('child'),
      [{ type: 'text', text: 'continue the task' }],
      { signal },
    )
    expect(result.value).toEqual({
      commandId: CallId('continuation-command'),
      messageId: MessageId('accepted-subagent-message'),
      targetSessionId: SessionId('child'),
    })
  })

  it('materializes subagent admission failure as not delivered', async () => {
    const { context, followupContinuable } = await mount()
    registerTarget(context, 'one-shot', 'subagent')
    followupContinuable.mockRejectedValueOnce(new Error('not a live continuable child'))

    const result = await execute(context, 'one-shot')
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('did not deliver to "one-shot"')
    expect(resultText(result)).toContain('not a live continuable child')
  })
})
