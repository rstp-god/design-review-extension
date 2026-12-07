import css from './document.css?raw'
import type { Report, ReportIssue } from './model'
import { typefaces } from './typefaces'

/** Everything from a reviewed page goes through text/attribute escaping, never into CSS. */
function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function definitionList(rows: readonly (readonly string[])[]): string {
  return `<dl>${rows.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl>`
}

function badge(severity: ReportIssue['severity'], text: string): string {
  return `<span class="severity ${severity}">${escapeHtml(text)}</span>`
}

function figure(label: string, image: string | null, unavailable: string): string {
  return `<figure>${image ? `<img alt="${escapeHtml(label)}" src="${escapeHtml(image)}">` : `<div class="missing">${escapeHtml(unavailable)}</div>`}<figcaption>${escapeHtml(label)}</figcaption></figure>`
}

function article(issue: ReportIssue, labels: Report['labels']): string {
  const shotNote = issue.shotNote
    ? `<p class="viewport">${escapeHtml(issue.shotNote)}</p>
  `
    : ''
  return `<article>
  <header class="issue-head">
    <h3>#${issue.number} ${badge(issue.severity, issue.severityLabel)}</h3>
    ${issue.selector === null ? `<span>${escapeHtml(labels.area)}</span>` : `<code title="${escapeHtml(labels.selector)}">${escapeHtml(issue.selector)}</code>`}
  </header>
  <p class="issue-text" dir="auto">${escapeHtml(issue.text)}</p>
  ${shotNote}<div class="issue-visuals">
    ${figure(labels.crop, issue.images.crop, labels.imageUnavailable)}
    <div>
      ${figure(labels.position, issue.images.viewport, labels.imageUnavailable)}
      <p class="viewport">${escapeHtml(labels.viewport)} <code>${escapeHtml(issue.viewport)}</code></p>
      ${issue.styles.length ? `<div class="styles"><h4>${escapeHtml(labels.styles)}</h4>${definitionList(issue.styles)}</div>` : ''}
    </div>
  </div>
</article>`
}

export function renderHtml(report: Report): string {
  const { labels, pages } = report
  const toc =
    report.domain && pages.length
      ? `<nav aria-label="${escapeHtml(labels.pages)}">
  <h2>${escapeHtml(labels.pages)}</h2>
  <ol>${pages.map((page) => `<li><a href="#${page.anchor}"><code>${escapeHtml(page.path)}</code><span>${escapeHtml(page.issueCount)}</span></a></li>`).join('')}</ol>
</nav>`
      : ''
  return `<!doctype html>
<html lang="${report.language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(report.brand)}</title>
<style>${typefaces}\n${css}</style>
</head>
<body>
<main>
<header class="report-head">
  <p class="report-type">${escapeHtml(report.title)}</p>
  <h1>${escapeHtml(report.brand)}</h1>
  <p class="subject"><code>${escapeHtml(report.url)}</code> <span>${escapeHtml(report.subject)}</span></p>
  ${definitionList(report.metadata)}
  <div class="counts"><strong>${escapeHtml(report.issueCount)}</strong>
    ${report.severity.map(({ value, label, count }) => badge(value, `${label} · ${count}`)).join('')}
  </div>
</header>
${toc}
${pages
  .map(
    (page) => `<section id="${page.anchor}">
${report.domain ? `<header class="group-head"><h2><code>${escapeHtml(page.path)}</code></h2><span>${escapeHtml(page.issueCount)}</span><code>${escapeHtml(page.url)}</code></header>` : ''}
${page.issues.map((issue) => article(issue, labels)).join('\n')}
</section>`,
  )
  .join('\n')}
${pages.length ? '' : `<p>${escapeHtml(labels.empty)}</p>`}
</main>
</body>
</html>
`
}
