/**
 * Assembled-app regression for child model-route drift (WSQS #7): a child
 * inherits the parent's effective route (the logged `request/header`) rather
 * than the stale seeded `options` snapshot, and an unserved resolved route is
 * rejected loudly at the delegation boundary before a child is published.
 */

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { describe, expect, it } from 'vitest'

const incidentFixtureDir = fileURLToPath(new URL('./subagent-route-drift-snapshots/incident', import.meta.url))
const defaultFixtureDir = fileURLToPath(new URL('./subagent-route-drift-snapshots/default', import.meta.url))
const incidentParentOverride = join(incidentFixtureDir, 'parent.override.json')
const incidentChildReplay = join(incidentFixtureDir, 'child.replay.jsonl')
const defaultParentOverride = join(defaultFixtureDir, 'parent.override.json')
const incidentConfigPath = fileURLToPath(new URL('../subagent-route-drift.cordis.snapshot.yml', import.meta.url))
const defaultConfigPath = fileURLToPath(new URL('../subagent-route-drift-default.cordis.snapshot.yml', import.meta.url))
const binScript = fileURLToPath(new URL('./fixtures/headless-driver.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const task = 'Delegate a drift probe to a subagent.'

/** Seed one resumable parent session with a completed turn and no model route. */
async function seedParent(root: string, cwd: string, sessionId: SessionId): Promise<void> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  const meta: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: 1,
    cwd,
    delegationDepth: 0,
  }
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 11, data: createUserMessage({ content: [{ type: 'text', text: 'Seed turn.' }], source: { kind: 'user' } }), surfaceOp: 'append' },
    { type: 'turn/end', seq: 2, time: 12, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  try {
    await ctx.sessionPersistence.create(meta)
    await ctx.sessionPersistence.append(sessionId, events)
  } finally {
    await ctx.fiber.dispose()
  }
}

/** Read every persisted session log under a run cwd, plus a header-line reader. */
async function persistedLogs(runCwd: string): Promise<{ content: string; header: Record<string, unknown> }[]> {
  const sessionsDir = join(runCwd, '.sessions')
  const files = (await readdir(sessionsDir, { recursive: true })).filter(file => file.endsWith('.jsonl'))
  return Promise.all(files.map(async (file) => {
    const content = await readFile(join(sessionsDir, file), 'utf8')
    return { content, header: JSON.parse(content.split('\n')[0] ?? '{}') as Record<string, unknown> }
  }))
}

/** All text blocks in one tool result. */
function toolResultText(record: Record<string, unknown>): string {
  const content = (record['data'] as { message?: { content?: Array<{ content?: Array<{ type?: string; text?: unknown }>; isError?: unknown }> } } | undefined)?.message?.content ?? []
  return content.flatMap(block => block.content ?? [])
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('')
}

describe('child model-route drift through the assembled headless app', () => {
  it('AC-9 incident: the child inherits the parent effective route and completes without NO_ADAPTER', async () => {
    const result = await runLoaderSmoke({
      label: 'subagent route drift headless stream-json snapshot',
      tempDirPrefix: 'dsh-subagent-route-drift-',
      binScript,
      libBinScript: binScript,
      configPath: incidentConfigPath,
      binArgs: [incidentConfigPath, task],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT_FILE: incidentParentOverride,
        DSH_SNAPSHOT_OVERRIDE: incidentParentOverride,
        DSH_SNAPSHOT_CHILD_FILES: incidentChildReplay,
      },
      prepare: async (cwd) => {
        await seedParent(join(cwd, '.sessions'), cwd, SessionId('subagent-route-drift-parent'))
      },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        const parent = logs.find(log => log.content.includes('"subagent-route-drift-parent"'))
        const child = logs.find(log => typeof log.header['parentSession'] === 'string')
        if (parent === undefined || child === undefined) throw new Error('missing persisted parent or child log')

        // The child inherited the effective route (deepseek-official), not the
        // stale openai snapshot, so its own request header names the served route.
        const childRecords = child.content.trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
        const childHeader = childRecords.find(record => record['type'] === 'request/header')
        expect(childHeader?.['data']).toMatchObject({
          header: { config: { provider: 'deepseek-official' } },
        })
        // No delegation boundary or adapter failure reached the transcript.
        expect([parent.content, child.content].join('\n')).not.toContain('NO_ADAPTER')
        expect([parent.content, child.content].join('\n')).not.toContain('CHILD_ROUTE_UNSERVED')
      },
    })

    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('PARENT_DONE')
    expect(result.stdout).not.toContain('NO_ADAPTER')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('reverse case: an unserved default route is rejected before the child is published', async () => {
    const result = await runLoaderSmoke({
      label: 'subagent unserved default headless stream-json snapshot',
      tempDirPrefix: 'dsh-subagent-route-drift-default-',
      binScript,
      libBinScript: binScript,
      configPath: defaultConfigPath,
      binArgs: [defaultConfigPath, task],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT_FILE: defaultParentOverride,
        DSH_SNAPSHOT_OVERRIDE: defaultParentOverride,
      },
      prepare: async (cwd) => {
        await seedParent(join(cwd, '.sessions'), cwd, SessionId('subagent-route-drift-default-parent'))
      },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        // The child was rejected before publication: only the parent persists.
        expect(logs).toHaveLength(1)
        const parent = logs.find(log => log.content.includes('"subagent-route-drift-default-parent"'))
        if (parent === undefined) throw new Error('missing persisted parent log')

        const records = parent.content.trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
        const toolResult = records.find(record => record['type'] === 'tool/result')
        expect(toolResult).toBeDefined()
        const content = (toolResult?.['data'] as { message?: { content?: Array<{ isError?: unknown }> } } | undefined)?.message?.content ?? []
        expect(content[0]?.isError).toBe(true)
        const text = toolResultText(toolResult!)
        // The actionable boundary text names the unserved provider and the fix.
        expect(text).toContain('openai')
        expect(text).toContain('no adapter')
        expect(text).toContain('registered providers: (none)')
      },
    })

    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('PARENT_REJECTED')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
