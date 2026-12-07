import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { type BrowserContext, type Download, expect, type Page, test } from '@playwright/test'
import { TestId, testIds } from '@tests/constants/testIds'
import { makeFixtureSession, makeIssue, makeSettingsEnvelope } from '@tests/fixtures/data'
import {
  clearExtensionStorage,
  closePagesExcept,
  extensionUrl,
  getExtensionId,
  getServiceWorker,
  getTabId,
  launchExtensionContext,
  openKeeperPage,
  openPopup,
  seedSessions,
  startReview,
} from '@tests/helpers/extension'
import { FIXTURE_SITE_URL } from '@tests/helpers/fixtureSite'
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { REPORT_PAGE, SETTINGS_KEY } from '@/shared/constants'
import type { Issue, ReportLang } from '@/shared/model'

const domain = makeFixtureSession()
const catalogUrl = `${FIXTURE_SITE_URL}/catalog/`
const filenameStem = /^design-review_localhost-4173_\d{4}-\d{2}-\d{2}\./
const unsafe = '<img src="https://invalid.example/capture"> & "quoted"'

function reportIssues() {
  return Array.from({ length: 5 }, (_, index) => {
    const number = index + 1
    const path = index % 2 ? '/cart' : '/catalog'
    return makeIssue({
      number,
      sessionId: domain.id,
      pagePath: path,
      pageTitle: path,
      pageUrl: `${FIXTURE_SITE_URL}${path}?q=${number}&preview=1`,
      text: `Замечание ${number}\n${number === 1 ? `${unsafe}\n` : ''}${'Строка замечания.\n'.repeat(5)}Конец замечания ${number}`,
      env: { viewport: { w: 1280, h: 720 }, dpr: 2, userAgent: 'Chrome/141.0.0.0' },
      styles: { height: '48px', background: 'url(https://invalid.example/style)' },
    })
  }).reverse()
}

async function seedImages(page: Page, issues: Issue[], corruptCrop = false) {
  const shots = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    return [680, 360].map((width) => {
      canvas.width = width
      canvas.height = width * 0.65
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Canvas unavailable')
      ctx.fillStyle = '#dbeafe'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#1d4ed8'
      ctx.fillRect(32, 32, 64, 64)
      return canvas.toDataURL('image/webp').split(',')[1]
    })
  })
  return issues.flatMap(({ shots: ids }) => [
    { id: ids.cropId, base64: corruptCrop ? 'UklGRjAwMDBXRUJQ' : shots[0] },
    { id: ids.viewportId, base64: shots[1] },
  ])
}

async function openAndDownload(context: BrowserContext, trigger: () => Promise<void>) {
  const report = context.waitForEvent('page').then(async (page) => {
    const download = await page.waitForEvent('download')
    return { page, download }
  })
  const [result] = await Promise.all([report, trigger()])
  return result
}

async function downloadFile(download: Download): Promise<string> {
  expect(await download.failure()).toBeNull()
  const filename = await download.path()
  if (!filename) throw new Error('Download path is missing')
  return filename
}

async function setReportLanguage(context: BrowserContext, reportLang: ReportLang) {
  const worker = await getServiceWorker(context)
  await worker.evaluate(async ([key, value]) => chrome.storage.sync.set({ [key]: value }), [
    SETTINGS_KEY,
    makeSettingsEnvelope({ reportLang, reviewer: 'Анна, QA' }),
  ] as const)
}

test.describe('report export', () => {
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
    await host.goto(catalogUrl)
  })

  test.afterEach(async () => {
    await context.setOffline(false)
    await closePagesExcept(context, keeper)
  })

  test('popup downloads the complete RU report, with identical offline HTML and paginated PDF', async () => {
    const testInfo = test.info()
    const issues = reportIssues()
    await seedSessions(context, {
      sessions: [domain],
      issues,
      images: await seedImages(host, issues),
    })
    await setReportLanguage(context, 'ru')
    const popup = await openPopup(context, await getTabId(context, host))
    await expect(popup.getByTestId(TestId.PopupStart)).toHaveText(/Continue review/)

    const requests: string[] = []
    const collect = (request: { url: () => string }) => {
      if (/^https?:/.test(request.url())) requests.push(request.url())
    }
    context.on('request', collect)
    try {
      await context.setOffline(true)
      const { page: report, download: html } = await openAndDownload(context, () =>
        popup.getByTestId(TestId.PopupExportHtml).click(),
      )
      expect(html.suggestedFilename()).toMatch(filenameStem)
      expect(html.suggestedFilename()).toMatch(/\.html$/)
      await expect(report).toHaveURL(/\/report\.html\?session=session-fixture$/)
      await expect(report).toHaveTitle('Design Review Helper (DRH)')
      await expect(report.getByTestId(TestId.ReportHtml)).toHaveText('Скачать HTML')
      const preview = report.getByTestId(TestId.ReportPreview)
      const content = preview.contentFrame()
      await expect(content.getByRole('heading', { level: 1 })).toHaveText(
        'Design Review Helper (DRH)',
      )
      await expect(content.locator('article')).toHaveCount(5)
      const file = await downloadFile(html)
      const actual = await readFile(file, 'utf8')
      const previewHtml = await report.evaluate(
        async (src) => (await fetch(src)).text(),
        (await preview.getAttribute('src')) ?? '',
      )
      expect(previewHtml).toBe(actual)
      await expect(content.locator('nav a')).toHaveText(['/catalog3 замечания', '/cart2 замечания'])
      await content.locator('nav a').last().click()
      await expect(content.locator('section:target h2')).toHaveText('/cart')

      const htmlPath = testInfo.outputPath('report.html')
      await html.saveAs(htmlPath)
      const offline = await context.newPage()
      await offline.goto(pathToFileURL(htmlPath).href)
      await expect(offline.locator('html')).toHaveAttribute('lang', 'ru')
      await expect(offline.locator('article')).toHaveCount(issues.length)
      await expect(offline.locator('article img')).toHaveCount(issues.length * 2)
      await expect(offline.locator('article').first()).toContainText(unsafe)
      await expect(offline.locator('article').first()).toContainText('1280 × 720 @2x')
      await expect(offline.locator('article').first()).toContainText(
        'url(https://invalid.example/style)',
      )
      const images = await offline
        .locator('article img')
        .evaluateAll((nodes) => nodes.every((node) => (node as HTMLImageElement).naturalWidth > 0))
      expect(images).toBe(true)
      expect(
        await offline
          .locator('a')
          .evaluateAll((links) =>
            links.every((link) => link.getAttribute('href')?.startsWith('#')),
          ),
      ).toBe(true)

      const [pdf] = await Promise.all([
        report.waitForEvent('download'),
        report.getByTestId(TestId.ReportPdf).click(),
      ])
      expect(pdf.suggestedFilename()).toBe(html.suggestedFilename().replace(/\.html$/, '.pdf'))
      await pdf.saveAs(testInfo.outputPath('report.pdf'))
      const task = getDocument({
        data: new Uint8Array(await readFile(await downloadFile(pdf))),
        stopAtErrors: true,
        useSystemFonts: false,
      })
      try {
        const document = await task.promise
        expect(document.numPages).toBeGreaterThan(1)
        const numbers = []
        for (let index = 1; index <= document.numPages; index++) {
          const page = await document.getPage(index)
          expect(page.view[2]).toBeCloseTo(595.28)
          expect(page.view[3]).toBeCloseTo(841.89)
          const { items } = await page.getTextContent()
          const text = items.map((item) => ('str' in item ? item.str : '')).join(' ')
          if (index === 1) expect(text).toContain('Дизайн-ревью')
          const heads = [...text.matchAll(/#(\d+)\s+(?:Blocker|Major|Minor)/g)].map((match) =>
            Number(match[1]),
          )
          for (const number of heads) {
            expect(text).toContain(`Замечание ${number}`)
            expect(text).toContain(`Конец замечания ${number}`)
          }
          const { fnArray } = await page.getOperatorList()
          const pictures = fnArray.filter(
            (op) => op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject,
          )
          expect(pictures).toHaveLength(heads.length * 2)
          numbers.push(...heads)
        }
        expect(numbers).toEqual([1, 3, 5, 2, 4])
      } finally {
        await task.destroy()
      }
      expect(requests).toEqual([])
    } finally {
      context.off('request', collect)
    }
  })

  test('toolbar and issues panel start exports for an EN page session', async () => {
    const session = makeFixtureSession({
      scope: 'page',
      path: '/catalog',
      key: `${FIXTURE_SITE_URL}/catalog`,
    })
    const issue = makeIssue({ sessionId: session.id, pageUrl: catalogUrl })
    await seedSessions(context, {
      sessions: [session],
      issues: [issue],
      images: await seedImages(host, [issue]),
    })
    const worker = await getServiceWorker(context)
    await worker.evaluate(async ([key, value]) => chrome.storage.sync.set({ [key]: value }), [
      SETTINGS_KEY,
      makeSettingsEnvelope({ sessionScope: 'page', reportLang: 'en' }),
    ] as const)
    await startReview(context, host)
    await host.getByTestId(TestId.ToolbarExport).click()
    const pdf = await openAndDownload(context, () =>
      host.getByTestId(testIds.menuItem('export-pdf')).click(),
    )
    expect(pdf.download.suggestedFilename()).toMatch(
      /^design-review_localhost-4173_catalog_.*\.pdf$/,
    )
    const pdfBytes = await readFile(await downloadFile(pdf.download))
    expect(pdfBytes.toString('ascii', 0, 5)).toBe('%PDF-')
    await expect(pdf.page.getByTestId(TestId.ReportPdf)).toHaveText('Download PDF')
    await pdf.page.close()
    await host.bringToFront()

    await host.getByTestId(TestId.ToolbarIssues).click()
    const html = await openAndDownload(context, () =>
      host.getByTestId(TestId.IssuesExportHtml).click(),
    )
    const preview = html.page.getByTestId(TestId.ReportPreview).contentFrame()
    await expect(html.page).toHaveTitle('Design Review Helper (DRH)')
    await expect(preview.getByRole('heading', { level: 1 })).toHaveText(
      'Design Review Helper (DRH)',
    )
    await expect(preview.locator('html')).toHaveAttribute('lang', 'en')
    await expect(preview.locator('article')).toContainText(issue.text)
    await expect(preview.locator('nav')).toHaveCount(0)
    expect(html.download.suggestedFilename()).toBe(
      pdf.download.suggestedFilename().replace(/\.pdf$/, '.html'),
    )
  })

  test('missing sessions and corrupt WebP are handled in a private report tab', async () => {
    const extensionId = await getExtensionId(context)
    const url = extensionUrl(extensionId, `${REPORT_PAGE}?session=${domain.id}`)
    expect(
      await host.evaluate(async (src) => {
        try {
          return (await fetch(src)).ok
        } catch {
          return false
        }
      }, url),
    ).toBe(false)
    const page = await context.newPage()
    await page.goto(`${url}&format=pdf`)
    await expect(page.getByRole('alert')).toHaveText('This review session could not be found.')
    await expect(page.getByTestId(TestId.ReportHtml)).toHaveCount(0)

    const issue = makeIssue({
      sessionId: domain.id,
      pageUrl: catalogUrl,
      styles: { height: `${'48px\n'.repeat(100)}CSS_END` },
    })
    await seedSessions(context, {
      sessions: [domain],
      issues: [issue],
      images: await seedImages(host, [issue], true),
    })
    await page.goto(url)
    const report = page.getByTestId(TestId.ReportPreview).contentFrame()
    await expect(report.locator('article')).toContainText(issue.text)
    await expect(report.locator('figure').first()).toContainText('Image unavailable')
    await expect(report.locator('article img')).toHaveCount(1)
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId(TestId.ReportPdf).click(),
    ])
    const task = getDocument({ data: new Uint8Array(await readFile(await downloadFile(download))) })
    try {
      const document = await task.promise
      expect(document.numPages).toBeGreaterThan(1)
      const pages = await Promise.all(
        Array.from({ length: document.numPages }, (_, index) => document.getPage(index + 1)),
      )
      const texts = await Promise.all(
        pages.map(async (page) => {
          const { items } = await page.getTextContent()
          return items.map((item) => ('str' in item ? item.str : '')).join(' ')
        }),
      )
      const issuePage = texts.findIndex((text) => text.includes(issue.text))
      expect(issuePage).toBeGreaterThanOrEqual(0)
      expect((await pages[issuePage].getOperatorList()).fnArray).toContain(OPS.paintImageXObject)
      expect(texts.at(-1)).toContain('CSS_END')
    } finally {
      await task.destroy()
    }
  })
})
