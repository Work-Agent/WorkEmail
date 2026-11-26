// ─── 页面主题 ───────────────────────────────────────────────────────
//
// 插件页不加载宿主样式表；只按宿主外观资源切 light/dark。
// 订阅 shell/appearance 拿首帧快照，之后跟随 patch 更新。

import type { DomainUpdate } from '@work-studio/sdk'
import { workStudioBridge } from './page-client'

export type Theme = 'light' | 'dark'

interface AppearanceData {
  // 宿主外观资源的当前字段是 theme；effectiveTheme 仅用于兼容旧载荷。
  theme?: string
  effectiveTheme?: string
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = theme
}

function themeOf(data: unknown): Theme | null {
  if (!data || typeof data !== 'object') return null
  const appearance = data as AppearanceData
  const value = appearance.theme ?? appearance.effectiveTheme
  return value === 'dark' || value === 'light' ? value : null
}

export async function initTheme(
  onChange?: (theme: Theme) => void,
): Promise<Theme> {
  let theme: Theme = window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
  const bridge = workStudioBridge()
  if (bridge) {
    bridge.onUpdate((update: DomainUpdate) => {
      if (update.domain !== 'shell' || update.resource !== 'appearance') return
      const next = themeOf(update.data)
      if (!next || next === theme) return
      theme = next
      applyTheme(next)
      onChange?.(next)
    })
    try {
      const snapshot = await bridge.subscribe('shell', 'appearance')
      const next = themeOf(snapshot)
      if (next) theme = next
    } catch {
      // 宿主未就绪时按系统主题兜底。
    }
  }
  applyTheme(theme)
  onChange?.(theme)
  return theme
}
