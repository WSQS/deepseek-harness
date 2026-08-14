// @vitest-environment jsdom
// Assembled session-title refresh snapshot: boots the real built Client plugin
// graph against FixtureApiClient, opens the title dialog, invokes the explicit
// refresh RPC, and pins the three live title surfaces plus the shipped action
// copy. No API key or model call is involved.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { installAssembledBootEnv, mountAssembledApp, REFRESHING_GOLDEN } from './assembled-boot.ts'

const EXPECTED = join(process.cwd(), 'apps/web/tests/snapshots/session-title-refresh/refresh.expected.txt')

installAssembledBootEnv()

describe('assembled session title refresh', () => {
  it('regenerates through the title dialog and updates the row, hierarchy, and document title', async () => {
    mountAssembledApp()

    const tree = await screen.findByRole('tree', { name: 'Sessions' }, { timeout: 10_000 })
    const initialTitle = await within(tree).findByText('Fixture 历史会话')
    fireEvent.click(initialTitle)
    const row = initialTitle.closest('[role="treeitem"]')
    if (row === null) throw new Error('fixture session row is missing')
    fireEvent.click(within(row as HTMLElement).getByLabelText('Session actions for Fixture 历史会话'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename', hidden: true }))

    const dialog = await screen.findByRole('dialog', { name: 'Rename session' })
    const actionLabels = ['Cancel', 'Regenerate title', 'Rename'].map(label =>
      within(dialog).getByRole('button', { name: label }).textContent?.trim() ?? '<absent>',
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Regenerate title' }))

    await waitFor(() => {
      expect(document.title).toBe('Fixture regenerated title — DeepSeek Harness')
      expect(within(tree).getByText('Fixture regenerated title')).toBeTruthy()
      expect(within(screen.getByRole('navigation', { name: 'Session hierarchy' }))
        .getByText('Fixture regenerated title')).toBeTruthy()
      expect(screen.queryByRole('dialog', { name: 'Rename session' })).toBeNull()
    })

    const shape = [
      `dialog-actions=${actionLabels.join(' | ')}`,
      `document=${document.title}`,
      `row=${within(tree).getByText('Fixture regenerated title').textContent}`,
      `hierarchy=${within(screen.getByRole('navigation', { name: 'Session hierarchy' }))
        .getByText('Fixture regenerated title').textContent}`,
    ].join('\n')
    if (REFRESHING_GOLDEN) {
      mkdirSync(dirname(EXPECTED), { recursive: true })
      writeFileSync(EXPECTED, shape)
    }
    await expect(shape).toMatchFileSnapshot(EXPECTED)
  })
})
