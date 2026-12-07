import i18next from 'i18next'
import enCommon from '@/i18n/resources/en/common.json'
import enReport from '@/i18n/resources/en/report.json'
import ruCommon from '@/i18n/resources/ru/common.json'
import ruReport from '@/i18n/resources/ru/report.json'
import type { ReportLang } from '@/shared/model'

export const reportResources = {
  en: { common: enCommon, report: enReport },
  ru: { common: ruCommon, report: ruReport },
} as const

export async function createReportI18n(language: ReportLang) {
  const instance = i18next.createInstance()
  await instance.init({
    resources: reportResources,
    lng: language,
    fallbackLng: 'en',
    defaultNS: 'report',
    interpolation: { escapeValue: false },
    returnNull: false,
  })
  return instance.getFixedT(language, ['report', 'common'])
}
