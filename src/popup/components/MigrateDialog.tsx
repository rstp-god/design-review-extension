import { MigrationTestId } from '@tests/constants/testIds'
import { TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ResponseOf } from '@/shared/messaging'
import { Button, Checkbox, Dialog } from '@/ui'
import type { ScopeMigrationError } from '../useScopeMigration'

type Preview = NonNullable<ResponseOf<'session/migrate/preview'>>

interface Props {
  preview: Preview
  includeSiblings: boolean
  busy: boolean
  onIncludeSiblings: (include: boolean) => void
  onClose: () => void
  onMigrate: () => void
  onKeep: () => void
  onExport: (sessionId: string) => void
  error: ScopeMigrationError | null
}

export function MigrateDialog({
  preview,
  includeSiblings,
  busy,
  onIncludeSiblings,
  onClose,
  onMigrate,
  onKeep,
  onExport,
  error,
}: Props) {
  const { t } = useTranslation('settings', { keyPrefix: 'migration' })
  const { t: tCommon } = useTranslation('common')
  const ready = preview.status === 'ready' ? preview : null
  const toDomain = ready?.source.scope === 'page'
  const extraIssues = ready?.siblings.reduce((total, sibling) => total + sibling.issueCount, 0) ?? 0

  return (
    <Dialog
      open
      className="migration-dialog"
      onClose={onClose}
      title={t(ready ? (toDomain ? 'toDomain' : 'toPage') : 'fileTitle')}
      description={
        ready
          ? toDomain
            ? t('fromPage', {
                path: ready.source.path ?? '/',
                issues: tCommon('issues', { count: ready.issueCount }),
              })
            : t('fromDomain', {
                host: ready.source.title,
                issues: tCommon('issues', { count: ready.issueCount }),
                pages: tCommon('pages', { count: ready.targets.length }),
              })
          : t('fileText')
      }
      actions={
        <>
          <Button size="sm" data-testid={MigrationTestId.Keep} disabled={busy} onClick={onKeep}>
            {t('onlyNew')}
          </Button>
          {ready && (
            <Button
              size="sm"
              variant="primary"
              data-testid={MigrationTestId.Confirm}
              disabled={busy}
              onClick={onMigrate}
            >
              {busy
                ? t('working')
                : toDomain
                  ? t('moveCount', {
                      count: ready.issueCount + (includeSiblings ? extraIssues : 0),
                    })
                  : t('move')}
            </Button>
          )}
        </>
      }
    >
      {ready && (
        <>
          {toDomain && ready.siblings.length > 0 && (
            <div className="flex flex-col gap-3 rounded-lg border border-border bg-bg p-5">
              <Checkbox
                data-testid={MigrationTestId.Siblings}
                checked={includeSiblings}
                disabled={busy}
                onChange={(event) => onIncludeSiblings(event.target.checked)}
                label={t('include', {
                  sessions: tCommon('sessions', { count: ready.siblings.length }),
                  issues: tCommon('issues', { count: extraIssues }),
                })}
              />
              <ul className="m-0 max-h-32 list-none overflow-y-auto p-0 pl-10 font-mono text-sm text-fg-muted">
                {ready.siblings.map(({ path, issueCount }) => (
                  <li key={path} className="flex justify-between gap-3">
                    <span className="break-all">{path}</span>
                    <span>{issueCount}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {toDomain && ready.targets[0]?.existingIssues != null && (
            <p className="m-0 text-sm text-fg-secondary">
              {t('domainExists', {
                issues: tCommon('issues', { count: ready.targets[0].existingIssues }),
              })}
            </p>
          )}
          {!toDomain && ready.targets.length > 0 && (
            <ul className="m-0 max-h-44 list-none divide-y divide-border overflow-y-auto rounded-lg border border-border bg-bg p-0 text-sm">
              {ready.targets.map(({ path, issueCount, existingIssues }) => (
                <li
                  key={path}
                  className="grid grid-cols-[minmax(0,1fr)_auto_minmax(112px,auto)] items-start gap-4 px-5 py-3"
                >
                  <span className="font-mono break-all">{path}</span>
                  <span>{issueCount}</span>
                  <span className={existingIssues === null ? 'text-fg-muted' : 'text-accent-text'}>
                    {existingIssues === null
                      ? t('newSession')
                      : t('existingSession', { count: existingIssues })}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex gap-3 rounded-lg border border-major/40 bg-major/10 p-4 text-sm">
            <TriangleAlert size={16} aria-hidden="true" className="mt-1 shrink-0 text-major" />
            <p className="m-0">
              {t('renumber')}{' '}
              <button
                type="button"
                data-testid={MigrationTestId.Export}
                className="cursor-pointer text-accent-text underline-offset-2 hover:underline disabled:opacity-50"
                onClick={() => onExport(ready.source.id)}
                disabled={busy || ready.issueCount === 0}
              >
                {t('exportFirst')}
              </button>
            </p>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="m-0 text-sm text-danger">
          {t(error)}
        </p>
      )}
    </Dialog>
  )
}
