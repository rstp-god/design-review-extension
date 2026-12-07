import * as z from 'zod/mini'
import { resolveLanguage } from '@/i18n/resolveLanguage'
import { getArea, setArea } from '@/services/chrome/storage'
import { SETTINGS_KEY } from '@/shared/constants'
import { defaultSettings, type SessionScope, type Settings } from '@/shared/model'
import { settingsSchema } from '@/shared/schemas'

/**
 * Envelope every synced store keeps in `chrome.storage`: `rev` orders concurrent writers,
 * `originId` lets a context ignore its own change events (see store/withChromeSync.ts).
 */
export const envelopeMetaSchema = z.object({
  originId: z.string(),
  rev: z.number(),
  ts: z.number(),
})

export function makeEnvelopeSchema<State extends z.ZodMiniType>(state: State) {
  return z.object({ meta: envelopeMetaSchema, state })
}

export const settingsEnvelopeSchema = makeEnvelopeSchema(settingsSchema)
export type SettingsEnvelope = z.infer<typeof settingsEnvelopeSchema>

/**
 * One-shot read for contexts without a store (the service worker). Missing or unreadable
 * envelope → defaults; a partially invalid one → per-field defaults (settingsSchema).
 */
export async function readSettings(uiLanguage = 'en'): Promise<Settings> {
  const raw = await getArea<unknown>('sync', SETTINGS_KEY)
  const parsed = settingsEnvelopeSchema.safeParse(raw)
  return parsed.success ? parsed.data.state : defaultSettings(resolveLanguage(uiLanguage))
}

let scopeWrite = Promise.resolve(true)

/** Scope decisions can outlive the popup. Merge against the latest sync envelope in background. */
export function saveSessionScope(sessionScope: SessionScope, uiLanguage: string): Promise<boolean> {
  scopeWrite = scopeWrite
    .then(async () => {
      const current = settingsEnvelopeSchema.safeParse(await getArea<unknown>('sync', SETTINGS_KEY))
      const state = current.success
        ? current.data.state
        : defaultSettings(resolveLanguage(uiLanguage))
      if (state.sessionScope === sessionScope) return true
      return setArea('sync', SETTINGS_KEY, {
        meta: {
          originId: crypto.randomUUID(),
          rev: (current.success ? current.data.meta.rev : 0) + 1,
          ts: Date.now(),
        },
        state: { ...state, sessionScope },
      } satisfies SettingsEnvelope)
    })
    .catch(() => false)
  return scopeWrite
}
