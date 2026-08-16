/** Package-owned invariant companion for the Session Reflector. @module @deepseek-ai/dsh-host-session-reflector/invariant */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-host-session-reflector'

/** Cordis companion plugin name. */
export const name = 'session-reflector-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the runtime already enforces the load-bearing safety
 * properties in code — the Host-owned identity is never log/preset asserted,
 * both tools fail closed outside the exact live Reflector Agent, and the fold
 * is a pure function of the read-only session-query snapshot, so it never
 * writes another session.
 */
const install: InvariantInstaller = () => {}

/**
 * Register the session-reflector invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
