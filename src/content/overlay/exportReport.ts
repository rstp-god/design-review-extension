import { useOverlayStore } from '@/content/store/overlay'
import { type ReportFormat, sendToBackground } from '@/shared/messaging'

export function exportReport(sessionId: string | undefined, format: ReportFormat): void {
  if (!sessionId) return
  void sendToBackground('report/open', { sessionId, format }).catch(() => {
    useOverlayStore.getState().showToast('export.failed')
  })
}
