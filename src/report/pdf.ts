import pdfmake from 'pdfmake/build/pdfmake'
import type { Content, ContentStack, TDocumentDefinitions } from 'pdfmake/interfaces'
import interRegular from './fonts/Inter-Regular.ttf?inline'
import interSemiBold from './fonts/Inter-SemiBold.ttf?inline'
import { pdfImage } from './images'
import type { Report, ReportIssue } from './model'

// Inter 4.1 (SIL OFL). The TTFs include Latin, Cyrillic, Greek and common symbols.
// pdfmake uses the virtual filesystem and embeds the used glyphs in the PDF.
pdfmake.addVirtualFileSystem({
  'Inter-Regular.ttf': interRegular.slice(interRegular.indexOf(',') + 1),
  'Inter-SemiBold.ttf': interSemiBold.slice(interSemiBold.indexOf(',') + 1),
})
pdfmake.addFonts({
  Inter: {
    normal: 'Inter-Regular.ttf',
    bold: 'Inter-SemiBold.ttf',
    italics: 'Inter-Regular.ttf',
    bolditalics: 'Inter-SemiBold.ttf',
  },
})
pdfmake.setUrlAccessPolicy(() => false)

const muted = '#4b5563'
const severityColors = { blocker: '#991b1b', major: '#92400e', minor: '#374151' }

function figure(
  image: string | null,
  caption: string,
  unavailable: string,
  fit: [number, number],
): ContentStack {
  return {
    stack: [
      image ? { image, fit } : { text: unavailable, fontSize: 9, color: muted },
      { text: caption, fontSize: 9, color: muted, margin: [0, 3, 0, 0] },
    ],
  }
}

async function issueBlock(issue: ReportIssue, labels: Report['labels']): Promise<ContentStack> {
  const [crop, viewport] = await Promise.all([
    pdfImage(issue.images.crop),
    pdfImage(issue.images.viewport),
  ])
  const body: ContentStack = {
    unbreakable: true,
    stack: [
      {
        text: `#${issue.number}  ${issue.severityLabel}`,
        bold: true,
        color: severityColors[issue.severity],
      },
      {
        text: issue.selector === null ? labels.area : `${labels.selector} · ${issue.selector}`,
        color: muted,
        fontSize: 9,
        margin: [0, 3, 0, 6],
      },
      { text: issue.text, fontSize: 12, margin: [0, 0, 0, 8] },
      ...(issue.shotNote
        ? [
            {
              text: issue.shotNote,
              fontSize: 9,
              color: muted,
              margin: [0, 0, 0, 6],
            } satisfies Content,
          ]
        : []),
      {
        columns: [
          { ...figure(crop, labels.crop, labels.imageUnavailable, [320, 205]), width: '*' },
          { ...figure(viewport, labels.position, labels.imageUnavailable, [176, 120]), width: 176 },
        ],
        columnGap: 12,
      },
      {
        text: `${labels.viewport} · ${issue.viewport}`,
        fontSize: 9,
        color: muted,
        margin: [0, 6, 0, 0],
      },
    ],
  }
  return {
    unbreakable: true,
    margin: [0, 12, 0, 6],
    stack: [
      body,
      ...(issue.styles.length
        ? [
            {
              text: labels.styles,
              bold: true,
              fontSize: 9,
              margin: [0, 6, 0, 1],
            } satisfies Content,
            ...issue.styles.map(([label, value]) => ({ text: `${label} · ${value}`, fontSize: 9 })),
          ]
        : []),
    ],
  }
}

export async function renderPdf(report: Report): Promise<Blob> {
  const content: Content[] = [
    { text: report.brand, fontSize: 10, color: muted, margin: [0, 0, 0, 4] },
    { text: report.title, fontSize: 24, bold: true },
    { text: report.url, fontSize: 11 },
    { text: report.subject, fontSize: 9, color: muted, margin: [0, 2, 0, 10] },
    ...report.metadata.map(([label, value]) => ({ text: `${label} · ${value}`, fontSize: 10 })),
    {
      text: [
        { text: report.issueCount, bold: true },
        ...report.severity.map(({ value, label, count }) => ({
          text: `     ${label} · ${count}`,
          color: severityColors[value],
        })),
      ],
      margin: [0, 8, 0, 0],
    },
  ]

  for (const page of report.pages) {
    for (const [index, issue] of page.issues.entries()) {
      const block = await issueBlock(issue, report.labels)
      content.push(
        index === 0 && report.domain
          ? {
              unbreakable: true,
              margin: [0, 16, 0, 0],
              stack: [
                { text: `${page.path} · ${page.issueCount}`, bold: true },
                { text: page.url, fontSize: 9, color: muted },
                block,
              ],
            }
          : block,
      )
    }
  }
  if (!report.pages.length) content.push(report.labels.empty)

  const definition: TDocumentDefinitions = {
    info: { title: report.title, creator: report.brand },
    pageSize: 'A4',
    pageMargins: [42, 40, 42, 40],
    defaultStyle: { font: 'Inter', fontSize: 10, color: '#111827' },
    footer: (page, total) => ({
      text: `${page} / ${total}`,
      alignment: 'right',
      color: muted,
      fontSize: 9,
      margin: [42, 10, 42, 0],
    }),
    content,
  }
  return pdfmake.createPdf(definition).getBlob()
}
