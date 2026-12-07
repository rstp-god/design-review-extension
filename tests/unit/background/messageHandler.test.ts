import 'fake-indexeddb/auto'
import { makeIssue, makeSession } from '@tests/fixtures/data'
import { type ChromeMock, installChromeMock, mockTab } from '@tests/mocks/chrome'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, countSessions, putBlob, putIssue, putSession } from '@/background/db'
import { handlers, messageListener } from '@/background/messageHandler'
import { sendToBackground } from '@/shared/messaging'

describe('background message handler', () => {
  let mock: ChromeMock

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    mock = installChromeMock()
    mock.runtime.onMessage.addListener(messageListener)
  })

  afterEach(async () => {
    await closeDb()
  })

  it('answers session/get, session/list and storage/usage from the database', async () => {
    const session = makeSession()
    await putSession(session)
    await putIssue(makeIssue({ number: 1, severity: 'blocker' }))

    await expect(
      sendToBackground('session/get', { scope: 'domain', key: session.key }),
    ).resolves.toEqual({
      session,
      issueCount: 1,
      pageCount: 1,
      bySeverity: { blocker: 1, major: 0, minor: 0 },
    })
    await expect(
      sendToBackground('session/get', { scope: 'page', key: session.key }),
    ).resolves.toBeNull()
    await expect(sendToBackground('session/list', {})).resolves.toHaveLength(1)
    await expect(sendToBackground('storage/usage', {})).resolves.toEqual({ bytes: 0, sessions: 1 })
  })

  it('deletes one session or all of them', async () => {
    await putSession(makeSession({ id: 'a', key: 'https://a.ru' }))
    await putSession(makeSession({ id: 'b', key: 'https://b.ru' }))

    await expect(sendToBackground('session/delete', { id: 'a' })).resolves.toEqual({ ok: true })
    expect(await countSessions()).toBe(1)

    await expect(sendToBackground('session/deleteAll', {})).resolves.toEqual({ ok: true })
    expect(await countSessions()).toBe(0)
  })

  it('restricts panel operations to the top frame and the matching session', async () => {
    const session = makeSession()
    const issue = makeIssue()
    await putSession(session)
    await putIssue(issue)
    const sender = {
      tab: { id: 3 },
      frameId: 0,
      url: 'https://shop.example.ru/catalog',
    } as chrome.runtime.MessageSender
    const list = handlers['issue/list']
    const remove = handlers['issue/delete']
    const crop = handlers['issue/crop']
    if (!list || !remove || !crop) throw new Error('Panel handlers missing')
    await expect(list({ sessionId: session.id }, sender)).resolves.toEqual([issue])
    await expect(
      list({ sessionId: session.id }, { ...sender, url: 'https://other.example/' }),
    ).rejects.toThrow()
    await expect(
      remove({ sessionId: session.id, issueId: issue.id }, { ...sender, frameId: 2 }),
    ).rejects.toThrow()
    await expect(crop({ sessionId: session.id, issueId: 'other' }, sender)).rejects.toThrow()
    await expect(list({ sessionId: session.id }, sender)).resolves.toEqual([issue])
  })

  it('starts a review on the requested tab', async () => {
    mock.tabs.get.mockResolvedValue(mockTab({ id: 3, url: 'https://shop.example.ru/' }))
    mock.tabs.sendMessage.mockImplementation(async (_tabId, message) => {
      const { type } = message as { type: string }
      if (type === 'review/status') throw new Error('Receiving end does not exist.')
      return { ok: true, data: { ok: true } }
    })

    await expect(sendToBackground('review/start', { tabId: 3 })).resolves.toEqual({ ok: true })
    expect(mock.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ target: { tabId: 3 }, files: ['content.js'] }),
    )
  })

  it('only serves report data to the top-level extension report page', async () => {
    const session = makeSession()
    const issue = makeIssue()
    await putSession(session)
    await putIssue(issue)
    await putBlob({
      id: issue.shots.cropId,
      blob: new Blob(['RIFF0000WEBP'], { type: 'image/webp' }),
    })
    await putBlob({
      id: issue.shots.viewportId,
      blob: new Blob(['corrupt'], { type: 'image/webp' }),
    })
    const sender = {
      id: mock.runtime.id,
      frameId: 0,
      url: mock.runtime.getURL('report.html?session=session-shop'),
    }
    const get = handlers['report/get']
    const images = handlers['report/images']
    if (!get || !images) throw new Error('Report handlers missing')
    const params = { sessionId: session.id, issueId: issue.id }
    await expect(get(params, sender)).resolves.toEqual({ session, issues: [issue] })
    await expect(get({ sessionId: 'missing' }, sender)).resolves.toBeNull()
    await expect(images(params, sender)).resolves.toEqual({
      crop: 'data:image/webp;base64,UklGRjAwMDBXRUJQ',
      viewport: null,
    })
    await expect(images({ ...params, sessionId: 'other' }, sender)).resolves.toEqual({
      crop: null,
      viewport: null,
    })
    for (const invalid of [
      { ...sender, frameId: 1 },
      { ...sender, id: 'foreign-extension' },
      { ...sender, url: 'https://shop.example.ru/report.html' },
      { ...sender, url: mock.runtime.getURL('src/issue/index.html') },
    ]) {
      await expect(() => get(params, invalid)).toThrow('Invalid report sender')
      await expect(images(params, invalid)).rejects.toThrow('Invalid report sender')
    }
  })

  it('opens the extension report from the popup and checks the content session', async () => {
    const session = makeSession({ id: 'id&format=html' })
    await putSession(session)
    const open = handlers['report/open']
    if (!open) throw new Error('Report handler missing')
    const payload = { sessionId: session.id, format: 'pdf' } as const
    const popup = { id: mock.runtime.id, url: mock.runtime.getURL('src/popup/index.html') }
    await expect(open(payload, popup)).resolves.toEqual({ ok: true })
    const content = {
      id: mock.runtime.id,
      url: 'https://shop.example.ru/catalog',
      frameId: 0,
      tab: mockTab({ id: 3 }),
    }
    await expect(open(payload, content)).resolves.toEqual({ ok: true })
    expect(mock.tabs.create).toHaveBeenLastCalledWith({
      url: mock.runtime.getURL('report.html?session=id%26format%3Dhtml&format=pdf'),
    })
    await expect(open(payload, { ...content, url: 'https://other.example/' })).rejects.toThrow()
    await expect(open(payload, { ...content, frameId: 1 })).rejects.toThrow()
  })

  it('serves both original images to a private report already loading when its session moves', async () => {
    const session = makeSession()
    const issue = makeIssue()
    await putSession(session)
    await putIssue(issue)
    for (const id of [issue.shots.cropId, issue.shots.viewportId]) {
      await putBlob({ id, blob: new Blob(['RIFF0000WEBP'], { type: 'image/webp' }) })
    }
    const report = { id: mock.runtime.id, frameId: 0, url: mock.runtime.getURL('report.html') }
    const get = handlers['report/get']
    const images = handlers['report/images']
    const preview = handlers['session/migrate/preview']
    const migrate = handlers['session/migrate']
    if (!get || !images || !preview || !migrate) throw new Error('Handlers missing')
    const records = await get({ sessionId: session.id }, report)
    if (!records) throw new Error('Report records missing')
    const tabUrl = issue.pageUrl
    mock.tabs.get.mockResolvedValue(mockTab({ id: 3, url: tabUrl }))
    const context = { tabId: 3, tabUrl, toScope: 'page' } as const
    const popup = { id: mock.runtime.id, url: mock.runtime.getURL('src/popup/index.html') }
    const proposal = await preview(context, popup)
    if (proposal?.status !== 'ready') throw new Error('Preview missing')
    await expect(
      migrate({ ...context, token: proposal.token, includeSiblings: false }, popup),
    ).resolves.toMatchObject({ status: 'migrated', settingsSaved: true })

    const params = { sessionId: records.session.id, issueId: records.issues[0].id }
    const originalShots = records.issues[0].shots
    await expect(images(params, report)).resolves.toEqual({ crop: null, viewport: null })
    await expect(
      images({ ...params, originalShots: { ...originalShots, viewportId: 'other' } }, report),
    ).resolves.toEqual({ crop: null, viewport: null })
    await expect(images({ ...params, originalShots }, report)).resolves.toEqual({
      crop: 'data:image/webp;base64,UklGRjAwMDBXRUJQ',
      viewport: 'data:image/webp;base64,UklGRjAwMDBXRUJQ',
    })
    await expect(images({ ...params, originalShots }, popup)).rejects.toThrow(
      'Invalid report sender',
    )
  })

  it('validates migration messages and confines them to the popup and the live tab', async () => {
    const session = makeSession()
    await putSession(session)
    await putIssue(makeIssue())
    const url = `${session.origin}/catalog/`
    mock.tabs.get.mockResolvedValue(mockTab({ id: 3, url }))
    const request = { tabId: 3, tabUrl: url, toScope: 'page' } as const
    const popup = { id: mock.runtime.id, url: mock.runtime.getURL('src/popup/index.html') }
    const preview = handlers['session/migrate/preview']
    const migrate = handlers['session/migrate']
    const setScope = handlers['session/scope/set']
    if (!preview || !migrate || !setScope) throw new Error('Migration handlers missing')

    const content = { ...popup, frameId: 0, url }
    await expect(preview(request, content)).rejects.toThrow('Invalid settings sender')
    await expect(setScope({ scope: 'page' }, content)).rejects.toThrow('Invalid settings sender')
    await expect(preview(request, { ...popup, frameId: 3 })).rejects.toThrow(
      'Invalid settings sender',
    )
    await expect(
      preview({ ...request, tabUrl: 'https://other.example/catalog' }, popup),
    ).rejects.toThrow('Review tab changed')

    const result = await preview(request, popup)
    if (result?.status !== 'ready') throw new Error('Preview missing')
    const confirmation = { ...request, includeSiblings: false, token: result.token }
    await expect(migrate(confirmation, content)).rejects.toThrow('Invalid settings sender')
    await expect(
      sendToBackground('session/migrate', { ...confirmation, tabId: -1 }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    mock.tabs.get.mockResolvedValue(mockTab({ id: 3, url: `${session.origin}/cart` }))
    await expect(migrate(confirmation, popup)).resolves.toEqual({ status: 'stale', preview: null })
    expect(await countSessions()).toBe(1)

    const local = { ...request, tabUrl: 'file:///tmp/catalog.html' }
    mock.tabs.get.mockResolvedValue(mockTab({ id: 3, url: local.tabUrl }))
    await expect(preview(local, popup)).resolves.toEqual({ status: 'file' })
    await expect(migrate({ ...confirmation, ...local }, popup)).resolves.toEqual({
      status: 'stale',
      preview: { status: 'file' },
    })
    expect(await countSessions()).toBe(1)
  })

  it('reports a restricted page as a failed handler', async () => {
    mock.tabs.get.mockResolvedValue(mockTab({ id: 3, url: 'chrome://settings/' }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(sendToBackground('review/start', { tabId: 3 })).rejects.toMatchObject({
      code: 'handler-failed',
    })
    expect(warn).not.toHaveBeenCalled()
  })
})
