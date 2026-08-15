import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '../src/index.ts'

let root: string | undefined
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Minimal live Agent surface the relay consumes in this composition test. */
function agent(ctx: Context, session: ReturnType<SessionStore['create']>, delivered: UserMessage[]): Agent {
  return {
    id: session.id,
    ctx,
    session,
    options: {},
    status: 'idle',
    send: () => { throw new Error('not used') },
    followup: (message: UserMessage) => {
      delivered.push(message)
      return message.id
    },
    steer: () => { throw new Error('not used') },
    inject: () => { throw new Error('not used') },
    cancel: () => {},
    whenIdle: async () => {},
  } as unknown as Agent
}

describe('manager relay through a real Loader composition', () => {
  it('mirrors a committed descendant message and revokes the listener on unload', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-manager-relay-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-session'",
      "- name: '@deepseek-ai/dsh-agent'",
      "- name: '@deepseek-ai/dsh-subagent'",
      '',
    ].join('\n'))

    ctx = new Context()
    ctx.baseUrl = pathToFileURL(root).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-session', SessionStore],
      ['@deepseek-ai/dsh-agent', AgentRegistry],
      ['@deepseek-ai/dsh-subagent', SubagentRuntime],
    ])
    ctx.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof ctx.loader.internal>
    await ctx.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await ctx.loader.await()
    expect([...ctx.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)).toEqual([])

    const managerSession = ctx.sessions.create(SessionId('manager'))
    managerSession.append('subagent/manager-mode', {
      version: 1,
      managerSessionId: managerSession.id,
    })
    const workerSession = ctx.sessions.create(SessionId('worker'), {
      meta: { parentSession: managerSession.id, origin: 'subagent', delegationDepth: 1 },
    })
    const delivered: UserMessage[] = []
    ctx.agents.register(agent(ctx, managerSession, delivered))
    ctx.agents.register(agent(ctx, workerSession, []))

    workerSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'direct worker message' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      source: {
        kind: 'manager-observation',
        observedKind: 'user',
        senderSessionId: workerSession.id,
        targetSessionId: workerSession.id,
      },
    })

    const subagentEntry = [...ctx.loader.entries()]
      .find(entry => entry.options.name === '@deepseek-ai/dsh-subagent')
    expect(subagentEntry?.fiber).toBeDefined()
    await subagentEntry?.fiber?.dispose()
    workerSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'after unload' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(delivered).toHaveLength(1)
  })
})
