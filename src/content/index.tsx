import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { resolveLanguage } from '@/i18n/resolveLanguage'
import { getUILanguage } from '@/services/chrome/i18n'
import { onRuntimeMessage, requireChrome } from '@/services/chrome/runtime'
import { createMessageListener, sendToBackground } from '@/shared/messaging'
import { sessionKey } from '@/shared/sessionKey'
import overlayCss from '@/styles/overlay.css?inline'
import { createOverlayHost, findOverlayHost } from './host'
import { App } from './overlay/App'
import { useOverlayStore } from './store/overlay'

/**
 * Content script entry, built to `content.js` (vite.content.config.ts) and injected on demand by
 * the background. Everything we add to the page lives in one shadow root; `dispose()` removes
 * it all — DOM, React, listeners — so leaving the review leaves nothing behind.
 *
 * The background injects only when no script answered `review/status`, so a host that is
 * already in the document belongs to a dead instance (the extension was reloaded or updated
 * while a review was open). It is replaced, never kept: keeping it would leave a toolbar nobody
 * controls and block every later start until the page reloads.
 */
function mount(): void {
  const host = createOverlayHost(overlayCss)
  const language = resolveLanguage(getUILanguage())
  const root = createRoot(host.app)
  let disposed = false

  const dispose = () => {
    if (disposed) return
    disposed = true
    unsubscribe()
    root.unmount()
    host.destroy()
    useOverlayStore.setState({ session: null, reviewScope: null, migrationVersion: 0 })
  }

  const unsubscribe = onRuntimeMessage(
    createMessageListener({
      'review/open': ({ scope, session }) => {
        useOverlayStore.setState({ reviewScope: scope, session })
        return { ok: true }
      },
      'review/migrated': async ({ origin, toScope, sourceKeys, targetKeys }, sender) => {
        const ok = { ok: true } as const
        if (
          sender.id !== requireChrome('runtime').runtime.id ||
          sender.tab ||
          origin !== location.origin
        )
          return ok
        const { reviewScope, migrationVersion } = useOverlayStore.getState()
        if (!reviewScope) return ok
        const keys = reviewScope === toScope ? targetKeys : sourceKeys
        if (!keys.includes(sessionKey(location.href, reviewScope))) return ok

        const key = sessionKey(location.href, toScope)
        const version = migrationVersion + 1
        useOverlayStore.setState({ session: null, reviewScope: toScope, migrationVersion: version })
        const session = await sendToBackground('session/get', { scope: toScope, key }).catch(() => {
          useOverlayStore.getState().showToast('issue.failed')
          return null
        })
        const state = useOverlayStore.getState()
        if (
          !disposed &&
          state.reviewScope === toScope &&
          state.migrationVersion === version &&
          sessionKey(location.href, toScope) === key
        )
          state.setSession(session)
        return ok
      },
      'review/status': () => ({ active: !disposed }),
      'review/close': () => {
        dispose()
        return { ok: true }
      },
    }),
  )

  root.render(
    <StrictMode>
      <App host={host} language={language} onExit={dispose} />
    </StrictMode>,
  )
}

findOverlayHost()?.remove()
mount()
