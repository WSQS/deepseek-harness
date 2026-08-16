/**
 * Loader fixture for the unserved-default reverse case: it resumes the parent
 * on the unserved deployment default (`openai`) with no live selection, so a
 * delegated child inherits the unserved route and is rejected at the
 * delegation boundary.
 * @module subagent-route-drift-default-agent
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Fixture plugin name. */
export const name = 'subagent-route-drift-default-agent'
/** Services that must exist before the fixture resumes its agent. */
export const inject = ['agents', 'agentLoop', 'sessionPersistence']

/**
 * Resume the seeded session on the unserved default snapshot.
 * @param ctx - settled agent and persistence services from the Loader tree.
 * @returns after the resumed agent is published.
 */
export async function apply(ctx: Context): Promise<void> {
  const handle = await ctx.agents.resume({
    resumeSessionId: 'subagent-route-drift-default-parent' as SessionId,
    agentOptions: { provider: 'openai', model: 'gpt-5.6-sol' },
  })
  ctx.effect(() => () => handle.dispose(), 'subagent-route-drift-default-agent.handle')
}
