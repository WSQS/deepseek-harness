// Browser compatibility scenario: the real Web composition must complete its
// initial HTTP/WebSocket handshake when Web Crypto has getRandomValues but no
// secure-context randomUUID convenience method. No model call is issued.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

describe('web e2e: insecure-origin UUID compatibility', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const apiCalls = new Set<string>()

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    // CI uses Playwright's pinned browser. A developer may point this scenario
    // at an installed Chromium when the matching download is unavailable.
    const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
    browser = await chromium.launch(executablePath === undefined ? {} : { executablePath })
    page = await newEnglishPage(browser)
    await page.addInitScript(() => {
      Object.defineProperty(Crypto.prototype, 'randomUUID', {
        configurable: true,
        value: undefined,
      })
    })
    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname
      if (request.method() === 'POST' && pathname.startsWith('/api/')) apiCalls.add(pathname.slice('/api/'.length))
    })
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.getByRole('tree', { name: 'Sessions' }).waitFor({ timeout: 30_000 })
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('loads the initial Host state without crypto.randomUUID', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-insecure-origin-random-uuid'))

    expect({
      crypto: await page.evaluate(() => ({
        getRandomValues: typeof crypto.getRandomValues,
        randomUUID: typeof crypto.randomUUID,
      })),
      requests: {
        hostDescribe: apiCalls.has('host.describe'),
        sessionList: apiCalls.has('session.list'),
        workspaceList: apiCalls.has('workspace.list'),
      },
      sessionsVisible: await page.getByRole('tree', { name: 'Sessions' }).isVisible(),
      workspacePickerVisible: await page.getByRole('textbox', { name: 'Choose workspace' }).isVisible(),
      pageErrors: tripwire.pageErrors,
    }).toMatchInlineSnapshot(`
      {
        "crypto": {
          "getRandomValues": "function",
          "randomUUID": "undefined",
        },
        "pageErrors": [],
        "requests": {
          "hostDescribe": true,
          "sessionList": true,
          "workspaceList": true,
        },
        "sessionsVisible": true,
        "workspacePickerVisible": true,
      }
    `)
  }, 120_000)
})
