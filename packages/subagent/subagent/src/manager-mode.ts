/**
 * Durable manager-mode identity and descendant-message observation.
 *
 * A preset marks only its ordinary root Session. The Host subagent runtime then
 * mirrors selected descendant messages into that live manager's inbox without
 * changing ordinary subagent delivery or creating a second message store.
 *
 * @module @deepseek-ai/dsh-subagent/manager-mode
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, visibleCrossSessionText } from '@deepseek-ai/dsh-llm'
import type { MessageSource, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/** Current durable marker payload. */
export interface ManagerModeMarker {
  readonly version: 1
  readonly managerSessionId: SessionId
}

/** Descendant message kinds a root manager observes. */
export type ManagerObservedMessageKind =
  | 'user'
  | 'coordinator'
  | 'subagent-report'
  | 'subagent-settled'

/** Source retained on one message mirrored to the root manager. */
export interface ManagerObservationMessageSource {
  readonly kind: 'manager-observation'
  readonly form: 'relay'
  /** Agent that originated the observed message, or the target worker for a direct user message. */
  readonly senderSessionId: SessionId
  /** Descendant Session whose log accepted the observed message. */
  readonly targetSessionId: SessionId
  readonly observedKind: ManagerObservedMessageKind
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Opt-in root identity consumed by the Host manager relay. */
    'subagent/manager-mode': ManagerModeMarker
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** A descendant message copied into its manager root's durable conversation. */
    'manager-observation': ManagerObservationMessageSource
  }
}

/** Read one marker payload without trusting persisted unknown data. */
function markerFrom(event: SessionEvent): ManagerModeMarker | undefined {
  const data = event.data as Partial<ManagerModeMarker>
  return data.version === 1
    && typeof data.managerSessionId === 'string'
    && data.managerSessionId !== ''
    ? data as ManagerModeMarker
    : undefined
}

/**
 * Test whether a Session owns the latest durable manager marker.
 *
 * Matching the marker's id to the Session id prevents a subagent fork seed from
 * inheriting its parent's manager identity.
 * @param session - durable Session whose latest marker is inspected.
 * @returns whether the Session is its own marked manager root.
 */
export function isManagerSession(session: Session): boolean {
  for (let index = session.events.length - 1; index >= 0; index--) {
    const event = session.events[index]
    if (event?.type !== 'subagent/manager-mode') continue
    return markerFrom(event)?.managerSessionId === session.id
  }
  return false
}

/**
 * Mark one root Session idempotently.
 * @param session - root Session to mark as a manager.
 */
export function markManagerSession(session: Session): void {
  if (isManagerSession(session)) return
  session.append('subagent/manager-mode', {
    version: 1,
    managerSessionId: session.id,
  })
}

/** Walk the live direct-parent chain to the nearest marked manager root. */
function managerAncestor(ctx: Context, session: Session): Agent | undefined {
  if (isManagerSession(session)) return undefined
  let parentId = session.header.parentSession
  const visited = new Set<SessionId>()
  while (parentId !== undefined && !visited.has(parentId)) {
    visited.add(parentId)
    const parent = ctx.agents.get(parentId)
    if (parent === undefined) return undefined
    if (isManagerSession(parent.session)) return parent
    parentId = parent.session.header.parentSession
  }
  return undefined
}

/** Select message sources the manager does not already receive directly. */
function observedSource(
  source: MessageSource,
  targetSessionId: SessionId,
  managerSessionId: SessionId,
): Pick<ManagerObservationMessageSource, 'observedKind' | 'senderSessionId'> | undefined {
  switch (source.kind) {
    case 'user':
      return { observedKind: 'user', senderSessionId: targetSessionId }
    case 'coordinator':
      return source.senderSessionId === managerSessionId
        ? undefined
        : { observedKind: 'coordinator', senderSessionId: source.senderSessionId }
    case 'subagent-report':
      return { observedKind: 'subagent-report', senderSessionId: source.senderSessionId }
    case 'subagent-settled':
      return { observedKind: 'subagent-settled', senderSessionId: source.senderSessionId }
    default:
      return undefined
  }
}

/** Model-facing route label prepended to one visible projection. */
function observationLabel(
  observed: Pick<ManagerObservationMessageSource, 'observedKind' | 'senderSessionId'>,
  targetSessionId: SessionId,
): string {
  switch (observed.observedKind) {
    case 'user':
      return `[Manager observation: the user messaged agent ${targetSessionId} directly.]\n`
    case 'coordinator':
      return `[Manager observation: agent ${observed.senderSessionId} messaged agent ${targetSessionId}.]\n`
    case 'subagent-report':
      return `[Manager observation: nested agent ${observed.senderSessionId} reported to agent ${targetSessionId}.]\n`
    case 'subagent-settled':
      return `[Manager observation: nested agent ${observed.senderSessionId} settled under agent ${targetSessionId}.]\n`
  }
}

/**
 * Construct an owned visible observation. Contentless ordinary messages are
 * omitted; a contentless runtime-authored settlement retains its summary.
 */
function managerObservation(
  message: UserMessage,
  targetSessionId: SessionId,
  managerSessionId: SessionId,
): UserMessage | undefined {
  const observed = observedSource(message.source, targetSessionId, managerSessionId)
  if (observed === undefined) return undefined
  let visible = visibleCrossSessionText(message.content)
  if (visible === '' && message.source.kind === 'subagent-settled') visible = message.source.summary
  if (visible === '') return undefined
  return createUserMessage({
    content: [
      { type: 'text', text: observationLabel(observed, targetSessionId) },
      { type: 'text', text: visible },
    ],
    source: {
      kind: 'manager-observation',
      form: 'relay',
      senderSessionId: observed.senderSessionId,
      targetSessionId,
      observedKind: observed.observedKind,
    },
  })
}

/** Deliver one observation without changing the manager's current turn semantics. */
function deliverObservation(manager: Agent, message: UserMessage): void {
  if (manager.status === 'running') manager.steer(message)
  else manager.followup(message)
}

/**
 * Install the Host-wide relay over committed `user/message` events.
 *
 * Direct reports and settlements already land in a manager root and therefore
 * have no marked ancestor; only nested copies are mirrored. Coordinator
 * messages sent by the manager itself are likewise skipped, and this plugin's
 * own `manager-observation` source is outside the selected set, preventing
 * feedback loops.
 * @param ctx - Host context supplying global Session events and live Agents.
 */
export function installManagerModeRelay(ctx: Context): void {
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message') return
    const manager = managerAncestor(ctx, session)
    if (manager === undefined) return
    const observation = managerObservation(event.data, session.id, manager.id)
    if (observation !== undefined) deliverObservation(manager, observation)
  })
}
