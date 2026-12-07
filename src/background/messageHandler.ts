import { getUILanguage } from '@/services/chrome/i18n'
import { extensionUrl, requireChrome } from '@/services/chrome/runtime'
import { createTab, getTab } from '@/services/chrome/tabs'
import { REPORT_PAGE } from '@/shared/constants'
import {
  createMessageListener,
  type MessageHandlers,
  type RequestOf,
  type ResponseOf,
} from '@/shared/messaging'
import { isRestrictedUrl, normalizePath, sessionKey } from '@/shared/sessionKey'
import { saveSessionScope } from '@/store/settingsStorage'
import { captureSenderTab } from './capture'
import {
  createIssue,
  deleteAllSessions,
  deleteIssue,
  deleteSession,
  getBlob,
  getReportBlobs,
  getReportRecords,
  getSession,
  getSessionSummary,
  getSessionSummaryByKey,
  listIssues,
  listSessionSummaries,
  updateIssue,
} from './db'
import { migrateSessions, previewMigration } from './migration'
import { refreshMigratedReviews, startReview, stopReview } from './review'
import { getStorageUsage } from './storageUsage'

function decodeWebp(dataUrl: string): Blob {
  const payload = dataUrl.slice('data:image/webp;base64,'.length)
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload)) {
    throw new Error('Invalid image encoding')
  }
  const binary = atob(payload)
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  if (binary.slice(0, 4) !== 'RIFF' || binary.slice(8, 12) !== 'WEBP') {
    throw new Error('Invalid WebP image')
  }
  return new Blob([bytes], { type: 'image/webp' })
}

async function permittedSession(sessionId: string, sender: chrome.runtime.MessageSender) {
  if (sender.tab?.id === undefined || sender.frameId !== 0 || !sender.url)
    throw new Error('Invalid sender')
  const session = await getSession(sessionId)
  if (!session || sessionKey(sender.url, session.scope) !== session.key)
    throw new Error('Invalid session')
  return session
}

function encodeWebp(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return `data:image/webp;base64,${btoa(binary)}`
}

function extensionPage(sender: chrome.runtime.MessageSender, path: string): boolean {
  if (
    sender.id !== requireChrome('runtime').runtime.id ||
    (sender.frameId !== 0 && (sender.frameId !== undefined || sender.tab !== undefined)) ||
    !sender.url
  )
    return false
  if (!URL.canParse(sender.url)) return false
  const url = new URL(sender.url)
  url.search = ''
  url.hash = ''
  return url.href === extensionUrl(path)
}

const POPUP_PAGE = 'src/popup/index.html'

function requirePopup(sender: chrome.runtime.MessageSender): void {
  if (!extensionPage(sender, POPUP_PAGE)) throw new Error('Invalid settings sender')
}

async function migrationUrl(tabId: number, tabUrl: string): Promise<URL | null> {
  const live = (await getTab(tabId))?.url
  if (!live || isRestrictedUrl(live) || isRestrictedUrl(tabUrl)) return null
  const actual = new URL(live)
  const expected = new URL(tabUrl)
  if (
    actual.protocol !== expected.protocol ||
    sessionKey(actual, 'page') !== sessionKey(expected, 'page')
  )
    return null
  return actual
}

async function reportDataUrl(blob: Blob | undefined): Promise<string | null> {
  if (!(blob instanceof Blob) || blob.type !== 'image/webp') return null
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const chars = (start: number) => String.fromCharCode(...bytes.subarray(start, start + 4))
    return chars(0) === 'RIFF' && chars(8) === 'WEBP' ? encodeWebp(bytes) : null
  } catch {
    return null
  }
}

let migrationQueue = Promise.resolve()

async function applyMigration(
  request: RequestOf<'session/migrate'>,
): Promise<ResponseOf<'session/migrate'>> {
  const url = await migrationUrl(request.tabId, request.tabUrl)
  if (!url) return { status: 'stale', preview: null }
  if (url.protocol === 'file:') return { status: 'stale', preview: { status: 'file' } }
  const result = await migrateSessions(url, request)
  if (result.status === 'stale') return result
  const [settingsSaved] = await Promise.all([
    saveSessionScope(request.toScope, getUILanguage()),
    refreshMigratedReviews(request.tabId, result.notice),
  ])
  return { status: 'migrated', sessionIds: result.sessionIds, settingsSaved }
}

/** Background side of the wire contract. Payloads arrive validated; results are validated too. */
export const handlers: MessageHandlers = {
  'review/start': async ({ tabId }) => {
    await startReview(tabId)
    return { ok: true }
  },
  'review/stop': async ({ tabId }) => {
    await stopReview(tabId)
    return { ok: true }
  },
  'session/get': ({ scope, key }) => getSessionSummaryByKey(scope, key),
  'session/migrate/preview': async ({ tabId, tabUrl, toScope }, sender) => {
    requirePopup(sender)
    const url = await migrationUrl(tabId, tabUrl)
    if (!url) throw new Error('Review tab changed')
    if (url.protocol === 'file:') return { status: 'file' }
    return previewMigration(url, toScope)
  },
  'session/migrate': async (request, sender) => {
    requirePopup(sender)
    // Keep scope commits and overlay notifications ordered when two popup windows confirm.
    const action = migrationQueue.then(() => applyMigration(request))
    migrationQueue = action.then(
      () => {},
      () => {},
    )
    return action
  },
  'session/scope/set': async ({ scope }, sender) => {
    requirePopup(sender)
    return { saved: await saveSessionScope(scope, getUILanguage()) }
  },
  'session/list': () => listSessionSummaries(),
  'session/delete': async ({ id }) => {
    await deleteSession(id)
    return { ok: true }
  },
  'session/deleteAll': async () => {
    await deleteAllSessions()
    return { ok: true }
  },
  'storage/usage': () => getStorageUsage(),
  'report/open': async ({ sessionId, format }, sender) => {
    if (sender.id !== requireChrome('runtime').runtime.id) throw new Error('Invalid sender')
    if (!extensionPage(sender, POPUP_PAGE)) await permittedSession(sessionId, sender)
    const url = new URL(extensionUrl(REPORT_PAGE))
    url.searchParams.set('session', sessionId)
    if (format) url.searchParams.set('format', format)
    await createTab(url.href)
    return { ok: true }
  },
  'report/get': ({ sessionId }, sender) => {
    if (sender.frameId !== 0 || !extensionPage(sender, REPORT_PAGE))
      throw new Error('Invalid report sender')
    return getReportRecords(sessionId)
  },
  'report/images': async ({ sessionId, issueId, originalShots }, sender) => {
    if (sender.frameId !== 0 || !extensionPage(sender, REPORT_PAGE))
      throw new Error('Invalid report sender')
    const [cropBlob, viewportBlob] = await getReportBlobs(sessionId, issueId, originalShots)
    const [crop, viewport] = await Promise.all([
      reportDataUrl(cropBlob),
      reportDataUrl(viewportBlob),
    ])
    return { crop, viewport }
  },
  'capture/visible': async (_payload, sender) => ({ dataUrl: await captureSenderTab(sender) }),
  'issue/create': async (payload, sender) => {
    if (sender.tab?.id === undefined || sender.frameId !== 0 || !sender.url) {
      throw new Error('issue/create must come from the top frame of a tab')
    }
    const origin = new URL(sender.url)
    const page = new URL(payload.draft.pageUrl)
    if (
      origin.origin !== page.origin ||
      normalizePath(origin.pathname) !== payload.draft.pagePath ||
      normalizePath(page.pathname) !== payload.draft.pagePath
    ) {
      throw new Error('Issue page does not match the sender')
    }
    return createIssue(payload, decodeWebp(payload.crop), decodeWebp(payload.viewport))
  },
  'issue/list': async ({ sessionId }, sender) => {
    await permittedSession(sessionId, sender)
    return listIssues(sessionId)
  },
  'issue/crop': async ({ sessionId, issueId }, sender) => {
    await permittedSession(sessionId, sender)
    const issue = (await listIssues(sessionId)).find((item) => item.id === issueId)
    if (!issue) throw new Error('Issue not found')
    const record = await getBlob(issue.shots.cropId)
    return record ? encodeWebp(new Uint8Array(await record.blob.arrayBuffer())) : null
  },
  'issue/update': async ({ sessionId, issueId, text, severity }, sender) => {
    const session = await permittedSession(sessionId, sender)
    await updateIssue(sessionId, issueId, text, severity)
    return getSessionSummary(session)
  },
  'issue/delete': async ({ sessionId, issueId }, sender) => {
    const session = await permittedSession(sessionId, sender)
    await deleteIssue(sessionId, issueId)
    return getSessionSummary(session)
  },
}

export const messageListener = createMessageListener(handlers)
