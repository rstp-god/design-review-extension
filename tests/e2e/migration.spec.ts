import { type BrowserContext, expect, type Page, test } from '@playwright/test'
import { MigrationTestId, TestId, testIds } from '@tests/constants/testIds'
import { makeFixtureSession, makeIssue, makeSettingsEnvelope } from '@tests/fixtures/data'
import {
  clearExtensionStorage,
  closePagesExcept,
  getServiceWorker,
  launchExtensionContext,
  openKeeperPage,
  openPopup,
  seedSessions,
  startReview,
} from '@tests/helpers/extension'
import { FIXTURE_SITE_URL } from '@tests/helpers/fixtureSite'
import { SETTINGS_KEY } from '@/shared/constants'
import type { Issue, ReviewSession, SessionScope } from '@/shared/model'

const catalog = pageSession('/catalog')
const cart = pageSession('/cart')
const domain = makeFixtureSession({ id: 'domain' })

function pageSession(path: string) {
  return makeFixtureSession({
    id: path.slice(1),
    scope: 'page',
    key: FIXTURE_SITE_URL + path,
    path,
    title: path,
  })
}

function issue(session: ReviewSession, id: string, number: number, path: string): Issue {
  return makeIssue({
    id,
    number,
    sessionId: session.id,
    pagePath: path,
    pageUrl: FIXTURE_SITE_URL + path,
    text: id,
    shots: { cropId: `${id}-crop`, viewportId: `${id}-viewport` },
  })
}

async function images(page: Page, issues: Issue[]) {
  const shot = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 120
    canvas.height = 80
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas unavailable')
    ctx.fillStyle = '#548bf6'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/webp').split(',')[1]
  })
  return issues.flatMap(({ shots }) => [
    { id: shots.cropId, base64: shot },
    { id: shots.viewportId, base64: shot },
  ])
}

async function addAreaIssue(page: Page, text: string) {
  await page.bringToFront()
  const area = page.getByTestId(TestId.ToolbarArea)
  if ((await area.getAttribute('aria-pressed')) !== 'true') await page.keyboard.press('a')
  await page.mouse.move(160, 240)
  await page.mouse.down()
  await page.mouse.move(320, 340, { steps: 4 })
  await page.mouse.up()
  await expect(page.getByTestId(TestId.AreaIssue)).toBeEnabled()
  await page.keyboard.press('Enter')
  const form = page.frameLocator('[data-testid="issue-frame"]')
  await form.getByTestId(TestId.IssueText).fill(text)
  await page.keyboard.press('Enter')
  await expect(form.getByTestId(TestId.IssueForm)).toHaveCount(0)
}

test.describe('session scope migration', () => {
  let context: BrowserContext
  let keeper: Page
  let host: Page

  test.beforeAll(async () => {
    context = await launchExtensionContext()
    keeper = await openKeeperPage(context)
  })
  test.afterAll(async () => context.close())
  test.beforeEach(async () => {
    await clearExtensionStorage(context)
    host = await context.newPage()
    await host.goto(`${FIXTURE_SITE_URL}/catalog/`)
  })
  test.afterEach(async () => closePagesExcept(context, keeper))

  const selectScope = async (popup: Page, scope: SessionScope) => {
    await popup.getByTestId(TestId.PopupSettingsButton).click()
    await popup.getByTestId(testIds.segmentOption(TestId.SettingScope, scope)).click()
    await expect(popup.getByRole('dialog')).toBeVisible()
  }

  test('moves a page into an existing domain, refreshes the active marker, and exports both images', async () => {
    await (await getServiceWorker(context)).evaluate(
      async ([key, envelope]) => {
        await chrome.storage.sync.set({ [key]: envelope })
      },
      [SETTINGS_KEY, makeSettingsEnvelope({ sessionScope: 'page' })] as const,
    )
    const seeded = [
      issue(domain, 'Existing domain issue', 3, '/catalog'),
      issue(cart, 'Sibling issue', 1, '/cart'),
    ]
    await seedSessions(context, {
      sessions: [catalog, cart, domain],
      issues: seeded,
      images: await images(host, seeded),
    })
    const tabId = await startReview(context, host)
    await addAreaIssue(host, 'Move this area')
    await expect(host.getByTestId(TestId.IssueMarker)).toHaveText('4')

    const popup = await openPopup(context, tabId)
    await selectScope(popup, 'domain')
    await expect(popup.getByTestId(MigrationTestId.Siblings)).toBeChecked()
    await expect(popup.getByTestId(MigrationTestId.Confirm)).toHaveText('Move 2')
    await popup.getByTestId(MigrationTestId.Siblings).uncheck()
    await expect(popup.getByTestId(MigrationTestId.Confirm)).toHaveText('Move 1')

    const [before] = await Promise.all([
      context.waitForEvent('page'),
      popup.getByTestId(MigrationTestId.Export).click(),
    ])
    await expect(
      before.frameLocator(`[data-testid="${TestId.ReportPreview}"]`).locator('article h3'),
    ).toContainText('#4')
    expect(new URL(before.url()).searchParams.has('format')).toBe(false)
    await before.close()

    await popup.getByTestId(MigrationTestId.Confirm).click()
    await expect(popup.getByRole('dialog')).toHaveCount(0)
    await popup.getByTestId(TestId.PopupBackButton).click()
    await expect(popup.getByTestId(TestId.PopupSessionSummary)).toContainText('2 issues')
    await expect(popup.getByTestId(testIds.recentItem(cart.id))).toContainText('1 issue')
    await expect(popup.getByTestId(testIds.recentItem(catalog.id))).toHaveCount(0)
    await expect(host.getByTestId(TestId.ToolbarIssuesBadge)).toHaveText('2')
    await expect(host.getByTestId(TestId.IssueMarker)).toHaveText('2')

    const reportPromise = context.waitForEvent('page').then(async (report) => {
      const file = await report.waitForEvent('download')
      expect(file.suggestedFilename()).toMatch(/\.html$/)
      expect(await file.failure()).toBeNull()
      return report
    })
    await popup.getByTestId(TestId.PopupExportHtml).click()
    const report = await reportPromise
    const preview = report.frameLocator(`[data-testid="${TestId.ReportPreview}"]`)
    const moved = preview.locator('article').filter({ hasText: 'Move this area' })
    await expect(moved).toContainText('On the screenshot: #4')
    await expect(moved.locator('img')).toHaveCount(2)
    for (const image of await moved.locator('img').all()) {
      await expect
        .poll(() => image.evaluate((img) => (img as HTMLImageElement).naturalWidth))
        .toBeGreaterThan(0)
    }
    const pdf = report.waitForEvent('download')
    await report.getByTestId(TestId.ReportPdf).click()
    const pdfFile = await pdf
    expect(pdfFile.suggestedFilename()).toMatch(/\.pdf$/)
    expect(await pdfFile.failure()).toBeNull()
  })

  test('finishes a confirmed split after the popup closes and refreshes both open reviews', async () => {
    const seeded = [
      issue(domain, 'Catalog from domain', 1, '/catalog'),
      issue(domain, 'Cart from domain', 2, '/cart'),
      issue(cart, 'Cart already saved', 4, '/cart'),
    ]
    await seedSessions(context, {
      sessions: [domain, cart],
      issues: seeded,
      images: await images(host, seeded),
    })
    const tabId = await startReview(context, host)
    const other = await context.newPage()
    await other.goto(`${FIXTURE_SITE_URL}/cart/`)
    await startReview(context, other)
    await expect(host.getByTestId(TestId.ToolbarIssuesBadge)).toHaveText('2')
    await expect(other.getByTestId(TestId.ToolbarIssuesBadge)).toHaveText('2')

    const popup = await openPopup(context, tabId)
    await selectScope(popup, 'page')
    await expect(popup.getByRole('dialog')).toContainText('2 issues across 2 pages')
    await expect(popup.getByRole('dialog')).toContainText('Existing (1)')
    await expect(popup.getByRole('dialog')).toContainText('New session')
    const closed = popup.waitForEvent('close')
    await popup
      .getByTestId(MigrationTestId.Confirm)
      .evaluate((button) => {
        if (!(button instanceof HTMLButtonElement)) throw new Error('Missing confirmation button')
        button.click()
        window.close()
      })
      .catch((error: unknown) => {
        if (!popup.isClosed()) throw error
      })
    await closed

    await expect(host.getByTestId(TestId.ToolbarIssuesBadge)).toHaveText('1')
    const reopened = await openPopup(context, tabId)
    await expect(reopened.getByTestId(TestId.PopupSessionScope)).toHaveText('By page')
    await expect(reopened.getByTestId(TestId.PopupSessionSummary)).toContainText('1 issue')
    await expect(reopened.getByTestId(testIds.recentItem(cart.id))).toContainText('2 issues')
    await expect(reopened.getByTestId(testIds.recentItem(domain.id))).toHaveCount(0)
    await other.bringToFront()
    await other.getByTestId(TestId.ToolbarIssues).click()
    await expect(other.getByTestId(TestId.IssueCard)).toHaveCount(2)
    await expect(other.getByTestId(TestId.IssuesPanel)).toContainText('Cart from domain')
    await expect(other.getByTestId(TestId.IssuesPanel)).toContainText('Cart already saved')
  })

  test('dismissing the dialog changes nothing; only for new reviews keeps the running review', async () => {
    const seeded = [issue(domain, 'Kept domain issue', 1, '/catalog')]
    await seedSessions(context, { sessions: [domain], issues: seeded })
    const tabId = await startReview(context, host)
    const initial = await openPopup(context, tabId)
    await selectScope(initial, 'page')
    await initial.close()

    const popup = await openPopup(context, tabId)
    await expect(popup.getByTestId(TestId.PopupSessionScope)).toHaveText('By domain')
    await selectScope(popup, 'page')
    await popup.getByTestId(MigrationTestId.Keep).click()
    await expect(popup.getByRole('dialog')).toHaveCount(0)
    await popup.getByTestId(TestId.PopupBackButton).click()
    await expect(popup.getByTestId(TestId.PopupSessionScope)).toHaveText('By page')
    await expect(popup.getByTestId(TestId.PopupSessionSummary)).toHaveCount(0)
    await expect(popup.getByTestId(testIds.recentItem(domain.id))).toContainText('1 issue')

    await expect(host.getByTestId(TestId.ToolbarIssuesBadge)).toHaveText('1')
    await addAreaIssue(host, 'Still in the running domain review')
    await expect(host.getByTestId(TestId.ToolbarIssuesBadge)).toHaveText('2')
    await startReview(context, host)
    await expect(host.getByTestId(TestId.ToolbarIssuesBadge)).toHaveCount(0)
    await addAreaIssue(host, 'First issue in the new page review')
    await expect(host.getByTestId(TestId.ToolbarIssuesBadge)).toHaveText('1')
    await expect(host.getByTestId(TestId.IssueMarker).filter({ hasText: '1' })).toHaveCount(1)
  })
})
