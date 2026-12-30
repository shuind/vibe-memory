import settingsEn from '@shuind/vibe-memory/locale/en.json' with { type: 'json' }
import settingsZh from '@shuind/vibe-memory/locale/zh-CN.json' with { type: 'json' }

export const en = settingsEn
export const zh: typeof en = settingsZh
export type LocaleKey = keyof typeof en
export type Translate = (key: LocaleKey) => string
export type TranslateFormat = (key: LocaleKey, vars: Record<string, string | number>) => string

export function formatter(t: Translate): TranslateFormat {
  return (key, vars) => t(key).replace(/\{(\w+)\}/g, (match, name: string) => name in vars ? String(vars[name]) : match)
}
