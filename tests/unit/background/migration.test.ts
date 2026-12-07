import 'fake-indexeddb/auto'
import { makeIssue, makeSession } from '@tests/fixtures/data'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeDb,
  createIssue,
  getBlob,
  getReportBlobs,
  getSession,
  getSessionByKey,
  listIssues,
  listSessions,
  putBlob,
  putIssue,
  putSession,
} from '@/background/db'
import { migrateSessions, previewMigration } from '@/background/migration'
import type { Issue, ReviewSession, SessionScope } from '@/shared/model'

const origin = 'https://shop.example.ru'
const url = new URL(`${origin}/catalog/?page=2#top`)
const domain = makeSession({ id: 'domain', nextNumber: 8 })

function page(path: string) {
  return makeSession({ id: path, scope: 'page', key: origin + path, path, nextNumber: 9 })
}

function issue(
  session: ReviewSession,
  id: string,
  number: number,
  path = session.path ?? '/catalog',
) {
  return makeIssue({
    id,
    number,
    sessionId: session.id,
    pagePath: path,
    pageUrl: origin + path,
    pageTitle: path,
    shots: { cropId: `${id}-crop`, viewportId: `${id}-viewport` },
  })
}

async function seed(sessions: ReviewSession[], issues: Issue[]) {
  for (const session of sessions) await putSession(session)
  for (const item of issues) {
    await putIssue(item)
    for (const id of [item.shots.cropId, item.shots.viewportId])
      await putBlob({ id, blob: new Blob([id], { type: 'image/webp' }) })
  }
}

async function request(toScope: SessionScope, includeSiblings = false) {
  const preview = await previewMigration(url, toScope)
  if (preview?.status !== 'ready') throw new Error('Migration preview missing')
  return {
    tabId: 1,
    tabUrl: url.href,
    toScope,
    includeSiblings,
    token: includeSiblings ? preview.tokenWithSiblings : preview.token,
  }
}

async function numbers(sessionId: string) {
  return (await listIssues(sessionId))
    .sort((a, b) => a.number - b.number)
    .map(({ id, number, shots }) => [id, number, shots.number])
}

async function expectImages(sessionId: string, item: Issue) {
  const [crop, viewport] = await getReportBlobs(sessionId, item.id)
  expect(await crop?.text()).toBe(item.shots.cropId)
  expect(await viewport?.text()).toBe(item.shots.viewportId)
}

describe('session scope migration', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await closeDb()
  })

  it('moves page issues into an existing domain, preserving sibling choice, origin and both WebPs', async () => {
    const catalog = page('/catalog')
    const cart = page('/cart')
    const otherOrigin = 'http://shop.example.ru'
    const other = makeSession({
      id: 'other',
      scope: 'page',
      key: `${otherOrigin}/cart`,
      origin: otherOrigin,
      path: '/cart',
    })
    const early = { ...issue(domain, 'early', 7), createdAt: '2025-01-01T00:00:00.000Z' }
    const first = issue(catalog, 'z-first', 4)
    const second = issue(catalog, 'a-second', 8)
    const sibling = issue(cart, 'sibling', 5)
    await seed([domain, catalog, cart, other], [early, second, first, sibling])
    const preview = await previewMigration(url, 'domain')
    expect(preview).toMatchObject({
      source: catalog,
      issueCount: 2,
      siblings: [{ path: '/cart', issueCount: 1 }],
      targets: [{ path: null, issueCount: 2, existingIssues: 1 }],
    })
    expect(await listIssues(catalog.id)).toHaveLength(2)

    const result = await migrateSessions(url, await request('domain'))
    expect(result).toMatchObject({ status: 'migrated', sessionIds: [domain.id] })
    expect(await getSession(catalog.id)).toBeUndefined()
    expect(await getSession(cart.id)).toEqual(cart)
    expect(await getSession(other.id)).toEqual(other)
    expect(await numbers(domain.id)).toEqual([
      ['early', 1, 7],
      ['z-first', 2, 4],
      ['a-second', 3, 8],
    ])
    expect(await getSession(domain.id)).toMatchObject({ nextNumber: 4, title: domain.title })
    await expectImages(domain.id, first)
    await expectImages(domain.id, early)
    await expectImages(cart.id, sibling)
  })

  it('moves siblings by default when selected and creates a single new domain target', async () => {
    const catalog = page('/catalog')
    const cart = page('/cart')
    await seed([catalog, cart], [issue(cart, 'cart', 2), issue(catalog, 'catalog', 1)])
    const result = await migrateSessions(url, await request('domain', true))
    const [target] = await listSessions()
    expect(result).toMatchObject({
      status: 'migrated',
      sessionIds: [target.id],
      notice: { sourceKeys: [catalog.key, cart.key], targetKeys: [origin] },
    })
    expect(target).toMatchObject({ origin, scope: 'domain', key: origin, nextNumber: 3 })
    expect(await listSessions()).toHaveLength(1)
    expect(await numbers(target.id)).toEqual([
      ['cart', 1, 2],
      ['catalog', 2, 1],
    ])
  })

  it('splits by normalized pagePath, reuses existing sessions, and remembers painted numbers across moves', async () => {
    const cart = page('/cart')
    const first = issue(domain, 'catalog', 3)
    const second = issue(domain, 'cart-with-slash', 4, '/cart/')
    const existing = issue(cart, 'existing', 3)
    await seed([cart, domain], [first, second, existing])

    expect(await previewMigration(url, 'page')).toMatchObject({
      source: domain,
      issueCount: 2,
      targets: [
        { path: '/cart', issueCount: 1, existingIssues: 1 },
        { path: '/catalog', issueCount: 1, existingIssues: null },
      ],
    })
    expect(await migrateSessions(url, await request('page'))).toMatchObject({ status: 'migrated' })
    expect(await getSession(domain.id)).toBeUndefined()
    const catalog = await getSessionByKey('page', `${origin}/catalog`)
    if (!catalog) throw new Error('No catalog session')
    expect(catalog).toMatchObject({ nextNumber: 2, path: '/catalog' })
    expect(await getSession(cart.id)).toMatchObject({ nextNumber: 3, path: '/cart' })
    expect(await numbers(cart.id)).toEqual([
      ['existing', 1, 3],
      ['cart-with-slash', 2, 4],
    ])
    await expectImages(catalog.id, first)
    await expectImages(cart.id, second)

    await migrateSessions(url, await request('domain', true))
    const merged = await getSessionByKey('domain', origin)
    if (!merged) throw new Error('No merged session')
    expect((await listIssues(merged.id)).find(({ id }) => id === second.id)?.shots.number).toBe(4)
    await expectImages(merged.id, first)
    await expectImages(merged.id, second)
  })

  it('returns a fresh preview if the confirmed records changed and a replay cannot move twice', async () => {
    const catalog = page('/catalog')
    const first = issue(catalog, 'first', 1)
    await seed([catalog], [first])
    const initial = await request('domain')
    await putIssue(issue(catalog, 'second', 2))
    expect(await migrateSessions(url, initial)).toMatchObject({
      status: 'stale',
      preview: { issueCount: 2 },
    })
    expect(await listSessions()).toEqual([catalog])
    const fresh = await request('domain')
    expect(await migrateSessions(url, fresh)).toMatchObject({ status: 'migrated' })
    expect(await migrateSessions(url, fresh)).toEqual({ status: 'stale', preview: null })
    expect(await listSessions()).toHaveLength(1)
  })

  it('rolls back the first destination when writing the second fails', async () => {
    const cart = page('/cart')
    const first = issue(domain, 'cart', 2, '/cart')
    const second = issue(domain, 'catalog', 4)
    const existing = issue(cart, 'existing', 5)
    await seed([domain, cart], [first, second, existing])
    const input = await request('page')
    const nativeAdd = IDBObjectStore.prototype.add
    const put = vi.spyOn(IDBObjectStore.prototype, 'put')
    const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['add']>
    ) {
      if (this.name === 'sessions' && args[0].path === '/catalog') {
        throw new DOMException('Simulated transaction failure', 'QuotaExceededError')
      }
      return nativeAdd.apply(this, args)
    })

    await expect(migrateSessions(url, input)).rejects.toThrow('Simulated transaction failure')
    expect(
      put.mock.calls.some(([record]) => record.sessionId === cart.id && record.id === first.id),
    ).toBe(true)
    put.mockRestore()
    add.mockRestore()
    expect(await getSession(domain.id)).toEqual(domain)
    expect(await getSession(cart.id)).toEqual(cart)
    expect(await getSessionByKey('page', `${origin}/catalog`)).toBeUndefined()
    expect(await listIssues(domain.id)).toEqual([first, second])
    expect(await listIssues(cart.id)).toEqual([existing])
    await expectImages(domain.id, first)
    await expectImages(domain.id, second)
    await expectImages(cart.id, existing)
  })

  it('blocks an old save from recreating a source session after the transaction', async () => {
    const catalog = page('/catalog')
    const original = issue(catalog, 'original', 1)
    await seed([catalog], [original])
    const input = await request('domain')
    const moving = migrateSessions(url, input)
    const image = new Blob(['image'], { type: 'image/webp' })
    const saving = createIssue(
      {
        operationId: 'stale-save',
        scope: 'page',
        expectedSessionId: catalog.id,
        expectedNumber: 1,
        draft: original,
        crop: 'unused',
        viewport: 'unused',
      },
      image,
      image,
    )
    await Promise.all([
      expect(moving).resolves.toMatchObject({ status: 'migrated' }),
      expect(saving).rejects.toThrow('Review session changed'),
    ])
    expect(await getSession(catalog.id)).toBeUndefined()
    expect(await getSessionByKey('page', catalog.key)).toBeUndefined()
    expect(await getBlob('stale-save')).toBeUndefined()
  })

  it('splits an empty domain without creating empty page sessions', async () => {
    await putSession(domain)
    expect(await migrateSessions(url, await request('page'))).toMatchObject({
      status: 'migrated',
      sessionIds: [],
    })
    expect(await listSessions()).toEqual([])
  })
})
