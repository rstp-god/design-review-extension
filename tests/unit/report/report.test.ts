import { makeIssue, makeSession } from '@tests/fixtures/data'
import { describe, expect, it } from 'vitest'
import { renderHtml } from '@/report/html'
import { createReportI18n } from '@/report/i18n'
import { buildReport, reportDate, reportFilename } from '@/report/model'

const date = new Date(2026, 9, 26, 14, 20)
const domain = makeSession({ origin: 'https://shop.example.ru:8443' })

describe('report filename', () => {
  it('uses the calendar date and omits the path for a domain session', () => {
    expect(reportDate(date)).toBe('2026-10-26')
    expect(reportFilename(domain, reportDate(date), 'html')).toBe(
      'design-review_shop.example.ru-8443_2026-10-26.html',
    )
  })

  it('includes a safe path in a page report, including the root', () => {
    const page = makeSession({ scope: 'page', path: '/catalog//winter:sale/' })
    expect(reportFilename(page, reportDate(date), 'pdf')).toBe(
      'design-review_shop.example.ru_catalog-winter-sale_2026-10-26.pdf',
    )
    expect(reportFilename({ ...page, path: '/' }, reportDate(date), 'html')).toBe(
      'design-review_shop.example.ru_root_2026-10-26.html',
    )
    const long = reportFilename({ ...page, path: `/${'я'.repeat(300)}` }, reportDate(date), 'pdf')
    expect(new TextEncoder().encode(long).length).toBeLessThan(255)
  })
})

describe('report model and HTML', () => {
  const issues = [
    makeIssue({ number: 8, pagePath: '/cart', severity: 'minor' }),
    makeIssue({ number: 2, pagePath: '/z', pageUrl: 'https://shop.example.ru/z?a=1&b=2' }),
    makeIssue({ number: 4, pagePath: '/cart', severity: 'blocker' }),
    makeIssue({ number: 9, pagePath: '/z/' }),
  ]

  it('groups pages by their first issue, preserving issue numbers and the first full URL', async () => {
    const report = buildReport(
      { session: domain, issues },
      new Map(),
      { reviewer: 'Анна', language: 'ru', date },
      await createReportI18n('ru'),
    )
    expect(
      report.pages.map(({ path, issues }) => [path, issues.map(({ number }) => number)]),
    ).toEqual([
      ['/z', [2, 9]],
      ['/cart', [4, 8]],
    ])
    expect(report.pages[0].url).toBe(issues[1].pageUrl)
    expect(report.severity.map(({ count }) => count)).toEqual([1, 2, 1])
    expect(report.issueCount).toBe('4 замечания')
  })

  it('renders self-contained markup with escaped values and only internal links', async () => {
    const issue = makeIssue({
      pagePath: '/"><img src=https://bad.example>',
      pageUrl: 'javascript:alert(1)',
      text: '<script>fake()</script> & "quotes"',
      target: {
        kind: 'element',
        selector: 'div[data-demo="><img src=https://bad.example>"]',
        path: [],
        rect: { x: 1, y: 1, w: 2, h: 2 },
      },
      styles: { '<style>': 'url(https://bad.example/image)' },
    })
    const report = buildReport(
      { session: domain, issues: [issue] },
      new Map([[issue.id, { crop: 'data:image/webp;base64,AAAA', viewport: null }]]),
      { reviewer: 'A & B', language: 'en', date },
      await createReportI18n('en'),
    )
    const html = renderHtml(report)
    expect(html).toContain('font-src data:')
    expect(html).toContain('src="data:image/webp;base64,AAAA"')
    expect(html).toContain('&lt;script&gt;fake()&lt;/script&gt;')
    expect(html).not.toMatch(/<(script|link)\b|(?:href|src)="https?:/)
    expect(html.slice(html.indexOf('<body>'))).toMatchSnapshot()
  })

  it('omits the table of contents for a page session', async () => {
    const report = buildReport(
      { session: makeSession({ scope: 'page', path: '/catalog' }), issues: [makeIssue()] },
      new Map(),
      { reviewer: '', language: 'en', date },
      await createReportI18n('en'),
    )
    expect(renderHtml(report)).not.toContain('<nav')
  })
})
