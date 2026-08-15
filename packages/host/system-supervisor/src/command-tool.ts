/**
 * Model-facing, Host-injected command tool for the dedicated System Supervisor
 * Session.
 *
 * The tool sends one next-turn message to another live Agent. Ordinary live
 * Agents accept through their own inbox; session-backed subagents route through
 * the continuation manager so only a live continuable Activation can accept.
 * Cold sessions and one-shot subagents are never resumed. The target keeps its
 * existing sandbox, approval, filesystem, lifecycle, and settlement ownership.
 *
 * @module @deepseek-ai/dsh-host-system-supervisor/command-tool
 */

import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, errorChain } from '@deepseek-ai/dsh-llm'
import type { CallId, ContentBlock, MessageId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SupervisorFollowupCapability } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Model-facing name of the Host-injected supervisor command tool. */
export const SUPERVISOR_SEND_MESSAGE_TOOL = 'supervisor_send_message'

/** Canonical result of one accepted supervisor command. */
export interface SupervisorCommandResult {
  readonly commandId: CallId
  readonly messageId: MessageId
  readonly targetSessionId: SessionId
}

/**
 * Render one accepted command for the model-facing text view.
 * @param result - accepted command and target identities.
 * @returns one correlation line for the Supervisor model.
 */
export function renderSupervisorCommand(result: {
  readonly commandId: string
  readonly messageId: string
  readonly targetSessionId: string
}): string {
  return `supervisor command ${result.commandId} queued as target message ${result.messageId}`
    + ` for session ${result.targetSessionId}'s next turn`
}

/**
 * Install the supervisor command tool into one agent-scoped context.
 *
 * @param ctx - Host context supplying the live Agent registry and subagent runtime.
 * @param agentCtx - the dedicated supervisor's agent-scoped context.
 * @param supervisorSessionId - exact supervisor session id the tool is bound to.
 * @param getSupervisorFollowup - current exact-Agent-bound continuable-child capability.
 * @param isSupervisorActive - private runtime capability that closes before teardown.
 */
export function registerSupervisorCommandTool(
  ctx: Context,
  agentCtx: Context,
  supervisorSessionId: SessionId,
  getSupervisorFollowup: () => SupervisorFollowupCapability | undefined,
  isSupervisorActive: () => boolean,
): void {
  agentCtx.tools.register(defineTool({
    name: SUPERVISOR_SEND_MESSAGE_TOOL,
    description:
      'Send a Host-authorized command to another live session as its next FIFO turn. Supported targets are '
      + 'live ordinary Agents whose waking admission remains open (including top-level and forked sessions), plus live '
      + 'continuable subagents. A '
      + 'command sent while the target is working waits for its current turn to finish, so it does not steer '
      + 'work already underway. Cold sessions, one-shot subagents, closing targets, and the '
      + 'Supervisor Session itself are rejected and never resumed. Acceptance means durable inbox insertion, not '
      + 'execution: later target cancellation can discard unclaimed work. It returns command and target message ids; '
      + 'a terminal visible-text answer arrives through the observation stream only after the target turn ends, while intermediate '
      + 'assistant tool-call steps are not completion observations. A failure means the message was '
      + 'not delivered. Observation never relays reasoning blocks. The target keeps its existing sandbox, approval, '
      + 'filesystem, lifecycle, and settlement policy.',
    parameters: {
      target_session_id: {
        type: 'string',
        required: true,
        description: 'Session id of the live Agent that should receive the next-turn command.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'Command content to deliver to the target session.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          commandId: { type: 'string', required: true },
          messageId: { type: 'string', required: true },
          targetSessionId: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSupervisorCommand(value) }],
    },
    async execute(args, exec) {
      const supervisor = exec.agent
      const supervisorFollowup = getSupervisorFollowup()
      if (!isSupervisorActive()
        || supervisor === undefined
        || supervisor.id !== supervisorSessionId
        || ctx.agents.get(supervisorSessionId) !== supervisor
        || supervisorFollowup === undefined) {
        throw new Error('supervisor_send_message is only available to the exact live supervisor Agent')
      }
      const targetSessionId = SessionId(args.target_session_id)
      if (targetSessionId === supervisorSessionId) {
        throw new Error('supervisor_send_message cannot target the supervisor session; the message was not delivered')
      }
      const target = ctx.agents.get(targetSessionId)
      if (target === undefined) {
        throw new Error(`supervisor_send_message target "${targetSessionId}" is not a live Agent; the message was not delivered`)
      }
      const content: ContentBlock[] = [{ type: 'text', text: args.message }]
      let commandId: CallId
      let messageId: MessageId
      try {
        if (target.session.header.origin === 'subagent') {
          const admission = await supervisorFollowup.followup(targetSessionId, content, { signal: exec.signal })
          commandId = admission.commandId
          messageId = admission.messageId
        } else {
          exec.signal.throwIfAborted()
          commandId = exec.callId
          const message = createUserMessage({
            content,
            source: {
              kind: 'supervisor',
              form: 'relay',
              senderSessionId: supervisorSessionId,
              commandId,
            },
          })
          target.followup(message)
          messageId = message.id
        }
      } catch (error: unknown) {
        throw new Error(
          `supervisor_send_message did not deliver to "${targetSessionId}": ${errorChain(error)}`,
          { cause: error },
        )
      }
      return { commandId, messageId, targetSessionId }
    },
  }))
}
