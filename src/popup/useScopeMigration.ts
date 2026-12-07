import { useRef, useState } from 'react'
import { type RequestOf, type ResponseOf, sendToBackground } from '@/shared/messaging'
import type { SessionScope } from '@/shared/model'
import { isRestrictedUrl } from '@/shared/sessionKey'
import { useSettingsStore } from '@/store/settings'
import { resolvePopupTab } from './tab'

type PreviewRequest = RequestOf<'session/migrate/preview'>
type Preview = NonNullable<ResponseOf<'session/migrate/preview'>>

export type ScopeMigrationError =
  | 'failed'
  | 'stale'
  | 'exportFailed'
  | 'settingFailed'
  | 'movedSettingFailed'

export function useScopeMigration(onMigrated: () => void) {
  const [dialog, setDialog] = useState<{ request: PreviewRequest; preview: Preview } | null>(null)
  const [includeSiblings, setIncludeSiblings] = useState(true)
  const [pendingScope, setPendingScope] = useState<SessionScope | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ScopeMigrationError | null>(null)
  const inFlight = useRef(false)

  const saveScope = async (scope: SessionScope) => {
    const { saved } = await sendToBackground('session/scope/set', { scope })
    if (!saved) setError('settingFailed')
    return saved
  }

  const run = async (
    action: () => Promise<void>,
    failure: 'failed' | 'exportFailed' = 'failed',
  ) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch {
      setError(failure)
    } finally {
      inFlight.current = false
      setBusy(false)
      setPendingScope(null)
    }
  }

  return {
    busy,
    error,
    includeSiblings,
    setIncludeSiblings,
    dialog,
    scope: dialog?.request.toScope ?? pendingScope,
    change: (toScope: SessionScope) => {
      if (inFlight.current || dialog) return
      setPendingScope(toScope)
      void run(async () => {
        await useSettingsStore.getState().commit()
        const tab = await resolvePopupTab()
        if (tab?.id === undefined || !tab.url || isRestrictedUrl(tab.url)) {
          await saveScope(toScope)
          return
        }
        const request = { tabId: tab.id, tabUrl: tab.url, toScope }
        const preview = await sendToBackground('session/migrate/preview', request)
        if (!preview) {
          await saveScope(toScope)
          return
        }
        setIncludeSiblings(true)
        setDialog({ request, preview })
      })
    },
    close: () => {
      if (inFlight.current) return
      setDialog(null)
      setError(null)
    },
    keep: () => {
      if (dialog)
        void run(async () => {
          if (await saveScope(dialog.request.toScope)) setDialog(null)
        })
    },
    migrate: () => {
      if (dialog?.preview.status !== 'ready') return
      const { request, preview } = dialog
      void run(async () => {
        const result = await sendToBackground(
          'session/migrate',
          {
            ...request,
            includeSiblings,
            token: includeSiblings ? preview.tokenWithSiblings : preview.token,
          },
          { timeoutMs: 30_000 },
        )
        if (result.status === 'stale') {
          setDialog(result.preview ? { request, preview: result.preview } : null)
          setError('stale')
          return
        }
        setDialog(null)
        onMigrated()
        if (!result.settingsSaved) setError('movedSettingFailed')
      })
    },
    exportFirst: (sessionId: string) => {
      void run(async () => {
        await sendToBackground('report/open', { sessionId })
      }, 'exportFailed')
    },
  }
}
