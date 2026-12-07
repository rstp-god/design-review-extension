import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'

const brand = 'Design Review Helper (DRH)'
const viewport = { width: 1280, height: 800 }
const dist = path.resolve(import.meta.dirname, '../../dist')
const manifest = JSON.parse(await readFile(path.join(dist, 'manifest.json'), 'utf8'))
assert.equal(manifest.host_permissions, undefined, 'Build the production extension first')

const output = process.argv[2]
assert.ok(output, 'Usage: node scripts/store-demo/capture.mjs <output-directory>')
await mkdir(output, { recursive: true })

const demoFiles = new Map([
  ['/', ['text/html', await readFile(new URL('./index.html', import.meta.url))]],
  ['/styles.css', ['text/css', await readFile(new URL('./styles.css', import.meta.url))]],
])
const server = createServer((request, response) => {
  const file = demoFiles.get(request.url)
  if (!file) {
    response.writeHead(404).end()
    return
  }
  response.writeHead(200, { 'Content-Type': `${file[0]}; charset=utf-8` }).end(file[1])
})
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
})
const demoUrl = `http://fieldwork.localhost:${server.address().port}/`

// Chromium exposes the native action popup as a CDP page outside Playwright's tab list.
async function startReview(context, page) {
  const cdp = await context.browser().newBrowserCDPSession()
  const [{ extensions }, { targetInfos }] = await Promise.all([
    cdp.send('Extensions.getExtensions'),
    cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] }),
  ])
  const extension = extensions.find((item) => item.path === dist)
  const tab = targetInfos.find((target) => target.url === page.url())
  assert.ok(extension?.enabled && tab, 'The demo tab and production extension must be loaded')
  assert.equal(extension.name, brand)
  await page.bringToFront()
  await cdp.send('Extensions.triggerAction', { id: extension.id, targetId: tab.targetId })

  const popupUrl = `chrome-extension://${extension.id}/${manifest.action.default_popup}`
  let popup
  await expect
    .poll(async () => {
      const { targetInfos: targets } = await cdp.send('Target.getTargets')
      popup = targets.find((target) => target.url === popupUrl)
      return popup?.targetId
    })
    .toBeTruthy()
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: popup.targetId })
  const evaluate = async (expression) => {
    let receive
    const result = new Promise((resolve, reject) => {
      receive = ({ sessionId: source, message }) => {
        if (source !== sessionId) return
        const reply = JSON.parse(message)
        if (reply.id !== 1) return
        if (reply.error || reply.result.exceptionDetails) {
          reject(new Error(reply.error?.message ?? reply.result.exceptionDetails.text))
        } else {
          resolve(reply.result.result.value)
        }
      }
      cdp.on('Target.receivedMessageFromTarget', receive)
    })
    try {
      await cdp.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true },
        }),
      })
      return await result
    } finally {
      cdp.off('Target.receivedMessageFromTarget', receive)
    }
  }

  await expect
    .poll(() => evaluate("document.querySelector('[data-testid=popup-root]')?.dataset.status"))
    .toBe('ready')
  const popupBrand = await evaluate(`(() => {
    const heading = document.querySelector('h1')
    const icon = document.querySelector('header img')
    return { title: document.title, heading: heading?.textContent, icon: icon?.naturalWidth,
      fits: heading?.scrollWidth === heading?.clientWidth }
  })()`)
  assert.deepEqual(popupBrand, { title: brand, heading: brand, icon: 32, fits: true })
  await evaluate("setTimeout(() => document.querySelector('[data-testid=popup-start]').click(), 0)")
  await expect(page.getByTestId('toolbar')).toBeVisible()
  await cdp.detach()
}

async function capture(page, name) {
  const png = await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css' })
  assert.equal(png.readUInt32BE(16), viewport.width)
  assert.equal(png.readUInt32BE(20), viewport.height)
  await writeFile(path.join(output, name), png)
  process.stdout.write(`${name}\n`)
}

async function fillIssue(page, selector, text, severity) {
  const target = page.locator(selector)
  const position = { x: 18, y: 8 }
  await page.getByTestId('toolbar-picker').click()
  await target.hover({ position })
  await expect(page.getByTestId('picker-tooltip')).toContainText(selector)
  await target.click({ position })
  await expect(page.getByTestId('picker-locked-chip')).toContainText(selector)
  await page.keyboard.press('Enter')
  const form = page.getByTestId('issue-frame').contentFrame()
  await form.getByTestId('issue-text').fill(text)
  await form.getByTestId('issue-severity').selectOption(severity)
  return form.getByTestId('issue-save')
}

let context
try {
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: false,
    viewport,
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'dark',
    args: [
      '--enable-unsafe-extension-debugging',
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
    ],
  })
  const page = context.pages()[0]
  await page.goto(demoUrl)
  await startReview(context, page)

  const picker = page.getByTestId('toolbar-picker')
  await picker.click()
  await page.locator('#browse-components').click({ position: { x: 24, y: 15 } })
  await expect(page.getByTestId('picker-locked-chip')).toContainText('#browse-components')
  await capture(page, '01-picker.png')
  await picker.click()
  await expect(picker).toHaveAttribute('aria-pressed', 'false')

  const first = 'Match the secondary button height to Continue. Both actions should use 36 px.'
  await (await fillIssue(page, '#actions', first, 'major')).click()
  await expect(page.getByTestId('toolbar-issues-badge')).toHaveText('1')
  if ((await picker.getAttribute('aria-pressed')) === 'true') await picker.click()

  const second = 'Match the left and right padding on the status badge.'
  const save = await fillIssue(page, '#status', second, 'minor')
  await capture(page, '02-create-issue.png')
  await save.click()
  await expect(page.getByTestId('toolbar-issues-badge')).toHaveText('2')
  if ((await picker.getAttribute('aria-pressed')) === 'true') await picker.click()

  const menu = page.locator('#collection-menu')
  await page.getByRole('button', { name: 'Components' }).hover()
  await expect(menu).toBeVisible()
  await page.keyboard.press('f')
  await expect(page.getByTestId('snapshot-badge')).toBeVisible()
  await page.mouse.move(1180, 743)
  await capture(page, '03-page-snapshot.png')
  await page.keyboard.press('f')
  await expect(page.getByTestId('snapshot-badge')).toHaveCount(0)

  const grip = await page.getByTestId('toolbar-grip').boundingBox()
  assert.ok(grip)
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(512, 45, { steps: 10 })
  await page.mouse.up()
  await page.getByTestId('toolbar-issues').click()
  // The production panel uses a closed shadow root, with its content exposed to accessibility.
  const pageCdp = await context.newCDPSession(page)
  await expect
    .poll(async () => {
      const { nodes } = await pageCdp.send('Accessibility.getFullAXTree')
      const labels = nodes.map(({ name }) => name?.value)
      return labels.includes('Issues · 2') && labels.includes(first) && labels.includes(second)
    })
    .toBe(true)
  await pageCdp.detach()
  await page.mouse.move(74, 757)
  await capture(page, '04-issues-panel.png')
  await page.keyboard.press('Escape')

  const reportOpened = context.waitForEvent('page')
  await page.getByTestId('toolbar-export').click()
  await page.getByRole('menuitem', { name: 'Download HTML' }).click()
  const report = await reportOpened
  await report.waitForURL('**/report.html?**')
  await expect(report).toHaveTitle(brand)
  const document = report.getByTestId('report-preview').contentFrame()
  const images = document.locator('article img[src^="data:image/webp"]')
  await expect(images).toHaveCount(4)
  await expect(document.getByRole('heading', { level: 1 })).toHaveText(brand)
  await expect(document.locator('article').first()).toContainText(first)
  await expect(document.locator('article').last()).toContainText(second)
  await expect
    .poll(() =>
      images.evaluateAll((items) => items.every((img) => img.complete && img.naturalWidth)),
    )
    .toBe(true)
  await document.locator('html').evaluate((html) => {
    html.ownerDocument.defaultView.scrollTo(0, 64)
  })
  await capture(report, '05-report.png')
} finally {
  try {
    await context?.close()
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}
