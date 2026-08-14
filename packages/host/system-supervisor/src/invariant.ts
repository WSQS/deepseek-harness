/** Package-owned invariant companion for the system supervisor. @module @deepseek-ai/dsh-host-system-supervisor/invariant */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-host-system-supervisor'

/** Cordis companion plugin name. */
export const name = 'system-supervisor-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant yet: the runtime already enforces the load-bearing
 * safety properties in code — the Host-owned identity is never log/preset
 * asserted, observation is read-only and self-excluded, and the delivered
 * source kind is outside the selection set so it cannot re-enter the relay.
 */
const install: InvariantInstaller = () => {}

/**
 * Register the system-supervisor invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
