/**
 * Loader fixture for the model-route drift incident: it resumes the parent on
 * the stale deployment-default snapshot (`openai`) and simulates the live UI
 * selection that actually routes the parent's requests to `deepseek-official`,
 * so the logged header names the served route while `agent.options` stays
 * stale.
 * @module subagent-route-drift-agent
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Fixture plugin name. */
export const name = 'subagent-route-drift-agent'
/** Services that must exist before the fixture resumes its agent. */
export const inject = ['agents', 'agentLoop', 'sessionPersistence']

/**
 * Resume the seeded session on the stale snapshot and route requests through the live selection.
 * @param ctx - settled agent and persistence services from the Loader tree.
 * @returns after the resumed agent is published.
 */
export async function apply(ctx: Context): Promise<void> {
  const handle = await ctx.agents.resume({
    resumeSessionId: 'subagent-route-drift-parent' as SessionId,
    agentOptions: { provider: 'openai', model: 'gpt-5.6-sol' },
  })
  const parent = handle.agent
  ctx.on('agent/request', async ({ agent }, next) => {
    const config = await next()
    if (agent !== parent) return config
    return { ...config, provider: 'deepseek-official', model: 'deepseek-v4-flash' }
  })
  ctx.effect(() => () => handle.dispose(), 'subagent-route-drift-agent.handle')
}
