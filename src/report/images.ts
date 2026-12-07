import { sendToBackground } from '@/shared/messaging'
import type { Issue } from '@/shared/model'
import type { ReportImages } from './model'

async function decodeWebp(data: string): Promise<HTMLImageElement> {
  const image = new Image()
  image.src = data
  await image.decode()
  return image
}

async function usableImage(data: string | null): Promise<string | null> {
  if (!data) return null
  try {
    await decodeWebp(data)
    return data
  } catch {
    return null
  }
}

export async function loadImages(sessionId: string, issues: Issue[]) {
  const result = new Map<string, ReportImages>()
  // Two images per response keep the message size bounded by one issue, even for large sessions.
  for (const { id, shots } of issues) {
    const data = await sendToBackground('report/images', {
      sessionId,
      issueId: id,
      originalShots: shots,
    })
    const [crop, viewport] = await Promise.all([usableImage(data.crop), usableImage(data.viewport)])
    result.set(id, { crop, viewport })
  }
  return result
}

export async function pdfImage(data: string | null): Promise<string | null> {
  if (!data) return null
  try {
    const image = await decodeWebp(data)
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 1500 / Math.max(image.naturalWidth, image.naturalHeight))
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const jpeg = canvas.toDataURL('image/jpeg', 0.92)
    return jpeg.startsWith('data:image/jpeg;base64,') ? jpeg : null
  } catch {
    return null
  }
}
