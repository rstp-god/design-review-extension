import { APP_NAME } from '@/shared/constants'
import type { ReportFormat, ResponseOf } from '@/shared/messaging'
import { type Issue, type ReportLang, type ReviewSession, SEVERITIES } from '@/shared/model'
import { normalizePath } from '@/shared/sessionKey'
import type { createReportI18n } from './i18n'

export type ReportImages = ResponseOf<'report/images'>
type Translate = Awaited<ReturnType<typeof createReportI18n>>

export interface ReportIssue {
  number: number
  shotNote?: string
  severity: Issue['severity']
  severityLabel: string
  text: string
  selector: string | null
  images: ReportImages
  styles: [string, string][]
  viewport: string
}

interface ReportPage {
  anchor: string
  path: string
  url: string
  issueCount: string
  issues: ReportIssue[]
}

export function reportDate(date: Date): string {
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function filenamePart(value: string, limit: number): string {
  const safe = value.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-')
  const encoder = new TextEncoder()
  let length = 0
  let result = ''
  for (const char of safe) {
    length += encoder.encode(char).length
    if (length > limit) break
    result += char
  }
  return result.replace(/^[._-]+|[._-]+$/g, '')
}

export function reportFilename(session: ReviewSession, date: string, format: ReportFormat): string {
  const url = URL.canParse(session.origin) ? new URL(session.origin) : null
  const host = filenamePart(url?.host ?? '', 120) || 'local'
  if (session.scope === 'domain') return `design-review_${host}_${date}.${format}`
  let path = normalizePath(session.path ?? session.key.slice(session.origin.length))
  try {
    path = decodeURI(path)
  } catch {
    // URL pathnames can contain stray percent signs. Keep their original text for sanitization.
  }
  const name = filenamePart(path, 90) || 'root'
  return `design-review_${host}_${name}_${date}.${format}`
}

function browserName(userAgent: string): string {
  // Edge includes the Chrome token. The last browser token identifies the browser.
  const match = Array.from(userAgent.matchAll(/\b(Edg|Chrome|Chromium|Firefox)\/(\d+)/g)).at(-1)
  return match ? `${match[1] === 'Edg' ? 'Edge' : match[1]} ${match[2]}` : userAgent
}

export function buildReport(
  { session, issues }: NonNullable<ResponseOf<'report/get'>>,
  images: ReadonlyMap<string, ReportImages>,
  { reviewer, language, date }: { reviewer: string; language: ReportLang; date: Date },
  t: Translate,
) {
  const groups = new Map<string, { first: Issue; issues: ReportIssue[] }>()
  const browsers = new Set<string>()
  const counts = { blocker: 0, major: 0, minor: 0 }

  for (const issue of issues.toSorted((a, b) => a.number - b.number)) {
    const path = normalizePath(issue.pagePath)
    const group = groups.get(path) ?? { first: issue, issues: [] }
    groups.set(path, group)
    const { viewport, dpr, userAgent } = issue.env
    if (userAgent) browsers.add(browserName(userAgent))
    counts[issue.severity]++
    group.issues.push({
      number: issue.number,
      ...(issue.shots.number !== undefined && issue.shots.number !== issue.number
        ? { shotNote: t('shotNumber', { number: issue.shots.number }) }
        : {}),
      severity: issue.severity,
      severityLabel: t(`common:severity.${issue.severity}`),
      text: issue.text,
      selector: issue.target.kind === 'element' ? issue.target.selector : null,
      images: images.get(issue.id) ?? { crop: null, viewport: null },
      styles: Object.entries(issue.styles ?? {}),
      viewport: `${viewport.w} × ${viewport.h} @${dpr}x`,
    })
  }

  const pages: ReportPage[] = Array.from(
    groups,
    ([path, { first, issues: groupIssues }], index) => ({
      anchor: `page-${index + 1}`,
      path,
      url: first.pageUrl,
      issueCount: t('common:issues', { count: groupIssues.length }),
      issues: groupIssues,
    }),
  )
  const domain = session.scope === 'domain'
  const isoDate = reportDate(date)

  return {
    language,
    domain,
    brand: APP_NAME,
    title: t('title'),
    url: domain ? session.origin : (pages[0]?.url ?? session.key),
    subject: domain ? t('common:scope.domain') : session.title,
    issueCount: t('common:issues', { count: issues.length }),
    metadata: [
      [
        t('date'),
        new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(date),
      ],
      [t('reviewer'), reviewer.trim() || '—'],
      [t('browser'), Array.from(browsers).join(', ') || '—'],
      [t('pages'), String(pages.length)],
    ],
    severity: SEVERITIES.map((value) => ({
      value,
      label: t(`common:severity.${value}`),
      count: counts[value],
    })),
    pages,
    labels: {
      pages: t('pages'),
      selector: t('selector'),
      area: t('area'),
      crop: t('crop'),
      position: t('position'),
      styles: t('styles'),
      viewport: t('viewport'),
      imageUnavailable: t('imageUnavailable'),
      empty: t('empty'),
    },
    filenames: {
      html: reportFilename(session, isoDate, 'html'),
      pdf: reportFilename(session, isoDate, 'pdf'),
    },
  }
}

export type Report = ReturnType<typeof buildReport>
