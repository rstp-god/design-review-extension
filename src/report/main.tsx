import { TestId } from '@tests/constants/testIds'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { resolveLanguage } from '@/i18n/resolveLanguage'
import { getUILanguage } from '@/services/chrome/i18n'
import { APP_NAME } from '@/shared/constants'
import { parseReportFormat, type ReportFormat, sendToBackground } from '@/shared/messaging'
import { defaultSettings } from '@/shared/model'
import { readSettings } from '@/store/settingsStorage'
import { renderHtml } from './html'
import { createReportI18n } from './i18n'
import { loadImages } from './images'
import { buildReport, type Report } from './model'
import './page.css'

function download(url: string, filename: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
}

type Translate = Awaited<ReturnType<typeof createReportI18n>>

function ReportView({
  report,
  t,
  htmlUrl,
  initialFormat,
}: {
  report: Report
  t: Translate
  htmlUrl: string
  initialFormat?: ReportFormat
}) {
  const [pdf, setPdf] = useState<'idle' | 'pending' | 'error'>('idle')

  const downloadHtml = () => download(htmlUrl, report.filenames.html)
  const downloadPdf = async () => {
    setPdf('pending')
    try {
      const { renderPdf } = await import('./pdf')
      const url = URL.createObjectURL(await renderPdf(report))
      download(url, report.filenames.pdf)
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      setPdf('idle')
    } catch (error) {
      console.warn('PDF generation failed', error instanceof Error ? error.name : '')
      setPdf('error')
    }
  }

  // The ref runs once when the download controls are mounted. Drop the format from the tab URL
  // before starting, so reloading the preview does not produce another automatic download.
  const startDownload = (node: HTMLDivElement | null) => {
    if (!node || !initialFormat) return
    const url = new URL(location.href)
    if (!url.searchParams.has('format')) return
    url.searchParams.delete('format')
    history.replaceState(null, '', url.href)
    if (initialFormat === 'html') downloadHtml()
    else void downloadPdf()
  }

  return (
    <>
      <header className="controls">
        <h1>{report.brand}</h1>
        <div className="actions" ref={startDownload}>
          <button type="button" data-testid={TestId.ReportHtml} onClick={downloadHtml}>
            {t('html')}
          </button>
          <button
            type="button"
            data-testid={TestId.ReportPdf}
            disabled={pdf === 'pending'}
            onClick={downloadPdf}
          >
            {t(pdf === 'pending' ? 'pdfBusy' : 'pdf')}
          </button>
        </div>
      </header>
      {pdf === 'error' && (
        <p className="status" role="alert">
          {t('pdfFailed')}
        </p>
      )}
      {/* Preserve same-document links on the blob URL while blocking scripts in the preview. */}
      <iframe
        data-testid={TestId.ReportPreview}
        sandbox="allow-same-origin"
        src={htmlUrl}
        title={t('preview')}
      />
    </>
  )
}

async function main(host: HTMLElement) {
  const uiLanguage = resolveLanguage(getUILanguage())
  const settings = await readSettings(uiLanguage).catch(() => defaultSettings(uiLanguage))
  const t = await createReportI18n(settings.reportLang)
  document.documentElement.lang = settings.reportLang
  document.title = APP_NAME
  const root = createRoot(host)
  const status = (key: 'loading' | 'failed' | 'missing') => {
    root.render(
      <p className="status" role={key === 'loading' ? 'status' : 'alert'}>
        {t(key)}
      </p>,
    )
  }
  status('loading')
  const params = new URLSearchParams(location.search)
  const sessionId = params.get('session')
  try {
    const data = sessionId ? await sendToBackground('report/get', { sessionId }) : null
    if (!data) {
      status('missing')
      return
    }
    const images = await loadImages(data.session.id, data.issues)
    const report = buildReport(
      data,
      images,
      {
        reviewer: settings.reviewer,
        language: settings.reportLang,
        date: new Date(),
      },
      t,
    )
    const htmlUrl = URL.createObjectURL(
      new Blob([renderHtml(report)], { type: 'text/html;charset=utf-8' }),
    )
    root.render(
      <ReportView
        report={report}
        t={t}
        htmlUrl={htmlUrl}
        initialFormat={parseReportFormat(params.get('format'))}
      />,
    )
  } catch {
    status('failed')
  }
}

const host = document.getElementById('root')
if (host) void main(host)
