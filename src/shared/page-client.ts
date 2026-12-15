// ─── 页面侧宿主桥 ───────────────────────────────────────────────────
//
// 页面只经 window.workStudio 调命令：本插件命令走 email/email/<动作>，
// 宿主基础能力（另存为、外链、打开列表项）走公开的 allowlist。
// 文件只拿宿主签发的不透明 token，页面永远看不到绝对路径。

import type {
  CallResult,
  FileToken,
  WorkStudioBridge,
} from '@work-studio/sdk'
import type { EmailAddress } from './types'

export function workStudioBridge(): WorkStudioBridge | null {
  return typeof window === 'undefined' ? null : (window.workStudio ?? null)
}

function bridgeOrThrow(): WorkStudioBridge {
  const bridge = workStudioBridge()
  if (!bridge) throw new Error('宿主桥接不可用')
  return bridge
}

/** 宿主统一返回信封；失败转成带 message 的异常。 */
export function unwrapCall<T>(result: CallResult<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.data
}

/** 页面 → 本插件逻辑层；动作名即 page-api 的键（mail.state 等）。 */
export async function pluginCall<T = unknown>(
  action: string,
  input?: unknown,
): Promise<T> {
  return unwrapCall(
    await bridgeOrThrow().command<T>('email', 'email', action, input),
  )
}

/** 页面 → 宿主公开命令；只能调用插件视图 allowlist 里的地址。 */
export async function hostCommand<T = unknown>(
  domain: string,
  resource: string,
  action: string,
  input?: unknown,
): Promise<T> {
  return unwrapCall(
    await bridgeOrThrow().command<T>(domain, resource, action, input),
  )
}

/**
 * 更新当前标签的标题；只改标签文字，不改变地址与页面状态。
 * 独立浏览器预览时宿主没有注入工作区，静默跳过。
 */
export async function setTabTitle(title: string): Promise<void> {
  const workspaceId = workStudioBridge()?.workspaceId
  if (!workspaceId) return
  await hostCommand('shell', `${workspaceId}/views`, 'title', { title })
}

/**
 * 请求宿主关闭当前页面标签；独立浏览器预览时没有工作区，静默跳过。
 * 宿主按页面来源锁定当前视图，页面无需知道自己的视图 id。
 */
export async function closeCurrentTab(): Promise<void> {
  const workspaceId = workStudioBridge()?.workspaceId
  if (!workspaceId) return
  await hostCommand('shell', `${workspaceId}/views`, 'closeSelf')
}

/** 用户拖放 / 选择的 File → 宿主导入 token。 */
export function fileTokenOf(file: File): Promise<FileToken> {
  return bridgeOrThrow().fileToken(file)
}

export function formatAddresses(addresses: EmailAddress[]): string {
  if (addresses.length === 0) return '(无)'
  return addresses
    .map((address) =>
      address.name ? `${address.name} <${address.addr}>` : address.addr,
    )
    .join('，')
}

export function formatDate(value: number): string {
  if (!value) return '(未知)'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '(未知)'
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}
