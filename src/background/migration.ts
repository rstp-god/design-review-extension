import type { IDBPTransaction } from 'idb'
import type { RequestOf, ResponseOf } from '@/shared/messaging'
import type { Issue, ReviewSession, SessionScope } from '@/shared/model'
import { normalizePath, sessionKey } from '@/shared/sessionKey'
import { type DesignReviewDB, getDb } from './db'

type MigrationTransaction = IDBPTransaction<
  DesignReviewDB,
  ['sessions', 'issues'],
  'readonly' | 'readwrite'
>

interface SessionRecords {
  session: ReviewSession
  issues: Issue[]
}

interface Destination {
  key: string
  path: string | null
  existing: SessionRecords | null
  incoming: Issue[]
}

interface MigrationPlan {
  current: SessionRecords
  siblings: SessionRecords[]
  destinations: Destination[]
}

type Preview = ResponseOf<'session/migrate/preview'>
type MigrationNotice = RequestOf<'review/migrated'>

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareIssues(a: Issue, b: Issue): number {
  return (
    compareText(a.createdAt, b.createdAt) ||
    compareText(a.sessionId, b.sessionId) ||
    a.number - b.number ||
    compareText(a.id, b.id)
  )
}

async function makePlan(
  tx: MigrationTransaction,
  url: URL,
  toScope: SessionScope,
): Promise<MigrationPlan | null> {
  const sessions = tx.objectStore('sessions')
  const index = tx.objectStore('issues').index('by-session')
  const read = async (session: ReviewSession): Promise<SessionRecords> => ({
    session,
    issues: await index.getAll(session.id),
  })
  const fromScope = toScope === 'domain' ? 'page' : 'domain'
  const source = await sessions.index('by-scope-key').get([fromScope, sessionKey(url, fromScope)])
  if (!source) return null
  const current = await read(source)
  if (toScope === 'domain') {
    const siblings = (await sessions.index('by-origin').getAll(url.origin))
      .filter((session) => session.scope === 'page' && session.id !== source.id)
      .sort((a, b) => compareText(a.key, b.key))
    const target = await sessions.index('by-scope-key').get([toScope, url.origin])
    return {
      current,
      siblings: await Promise.all(siblings.map(read)),
      destinations: [
        {
          key: url.origin,
          path: null,
          existing: target ? await read(target) : null,
          incoming: current.issues,
        },
      ],
    }
  }

  const groups = new Map<string, Issue[]>()
  for (const issue of current.issues) {
    const path = normalizePath(issue.pagePath)
    const group = groups.get(path) ?? []
    group.push(issue)
    groups.set(path, group)
  }
  const destinations = await Promise.all(
    [...groups]
      .sort(([a], [b]) => compareText(a, b))
      .map(async ([path, incoming]) => {
        const key = `${url.origin}${path}`
        const target = await sessions.index('by-scope-key').get([toScope, key])
        return {
          key,
          path,
          existing: target ? await read(target) : null,
          incoming,
        }
      }),
  )
  return { current, siblings: [], destinations }
}

function token(plan: MigrationPlan, includeSiblings: boolean): string {
  const snapshot = ({ session, issues }: SessionRecords) => [
    session.id,
    session.key,
    session.nextNumber,
    issues.map(({ id, number }) => [id, number]),
  ]
  return JSON.stringify([
    snapshot(plan.current),
    ...(includeSiblings ? plan.siblings.map(snapshot) : []),
    plan.destinations.map(({ key, existing }) => [key, existing && snapshot(existing)]),
  ])
}

function previewOf(plan: MigrationPlan | null): Preview {
  if (!plan) return null
  return {
    status: 'ready',
    source: plan.current.session,
    issueCount: plan.current.issues.length,
    siblings: plan.siblings.map(({ session, issues }) => ({
      path: session.path ?? normalizePath(session.key.slice(session.origin.length)),
      issueCount: issues.length,
    })),
    targets: plan.destinations.map(({ path, existing, incoming }) => ({
      path,
      issueCount: incoming.length,
      existingIssues: existing?.issues.length ?? null,
    })),
    token: token(plan, false),
    tokenWithSiblings: token(plan, true),
  }
}

export async function previewMigration(url: URL, toScope: SessionScope): Promise<Preview> {
  const tx = (await getDb()).transaction(['sessions', 'issues'])
  const [plan] = await Promise.all([makePlan(tx, url, toScope), tx.done])
  return previewOf(plan)
}

export async function migrateSessions(
  url: URL,
  { toScope, includeSiblings, token: expected }: RequestOf<'session/migrate'>,
): Promise<
  | { status: 'stale'; preview: Preview }
  | { status: 'migrated'; sessionIds: string[]; notice: MigrationNotice }
> {
  const tx = (await getDb()).transaction(['sessions', 'issues'], 'readwrite')
  const sessions = tx.objectStore('sessions')
  const issues = tx.objectStore('issues')
  try {
    const plan = await makePlan(tx, url, toScope)
    if (!plan || token(plan, includeSiblings) !== expected) {
      await tx.done
      return { status: 'stale', preview: previewOf(plan) }
    }
    const selectedSiblings = includeSiblings ? plan.siblings : []
    const sources = [plan.current, ...selectedSiblings]
    const now = new Date().toISOString()
    const sessionIds: string[] = []
    for (const { key, path, existing, incoming } of plan.destinations) {
      const combined = [
        ...(existing?.issues ?? []),
        ...incoming,
        ...selectedSiblings.flatMap((source) => source.issues),
      ].sort(compareIssues)
      const session = existing?.session ?? {
        id: crypto.randomUUID(),
        scope: toScope,
        origin: url.origin,
        key,
        ...(path === null ? {} : { path }),
        title: path === null ? url.host : combined[0]?.pageTitle || path,
        createdAt: now,
      }
      // Free the target's unique [sessionId, number] slots before reusing them. Issue IDs
      // and the WebP records are retained, and this intermediate state stays inside the transaction.
      await Promise.all((existing?.issues ?? []).map((issue) => issues.delete(issue.id)))
      const target = { ...session, updatedAt: now, nextNumber: combined.length + 1 }
      await Promise.all([
        existing ? sessions.put(target) : sessions.add(target),
        ...combined.map((issue, index) => {
          const number = index + 1
          const { number: originalNumber = issue.number, ...shots } = issue.shots
          return issues.put({
            ...issue,
            sessionId: session.id,
            number,
            shots: originalNumber === number ? shots : { ...shots, number: originalNumber },
          })
        }),
      ])
      sessionIds.push(session.id)
    }
    await Promise.all(sources.map(({ session }) => sessions.delete(session.id)))
    await tx.done
    return {
      status: 'migrated',
      sessionIds,
      notice: {
        origin: url.origin,
        toScope,
        sourceKeys: sources.map(({ session }) => session.key),
        targetKeys: plan.destinations.map(({ key }) => key),
      },
    }
  } catch (error) {
    try {
      tx.abort()
    } catch {
      // A failed request may already have aborted the transaction.
    }
    await tx.done.catch(() => {})
    throw error
  }
}
