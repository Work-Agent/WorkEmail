// ─── 发送前处理正文图片 ─────────────────────────────────────────────
//
// 编辑期图片用 data URL；发送前写入插件临时区，并把 src 换成 cid。
// 引用内图片用 quoteImages 里的 data URL 重新落盘，草稿里只保留 cid。
// 页面只持有 tmp: token，写入与解析都在逻辑层完成。

import { mailApi } from '../api'
import type {
  ComposeAttachment,
  ComposeInlineImage,
  MailMessageMeta,
} from '../types'

export interface PreparedOutgoing {
  html: string
  inlineImages: ComposeInlineImage[]
  tempTokens: string[]
}

/** 临时图片存储；单测可替换成内存实现。 */
export interface OutgoingImageStore {
  write(input: {
    dataUrl: string
    name?: string
  }): Promise<{ token: string; name: string; contentType?: string }>
  clear(tokens: string[]): Promise<unknown>
}

export async function prepareOutgoingHtml(
  html: string,
  quoteImages: Record<string, string> = {},
  store: OutgoingImageStore = mailApi.tempImage,
): Promise<PreparedOutgoing> {
  if (!/<img\b/i.test(html)) {
    return { html, inlineImages: [], tempTokens: [] }
  }
  const doc = new DOMParser().parseFromString('<div></div>', 'text/html')
  const container = doc.createElement('div')
  container.innerHTML = html

  const inlineImages: ComposeInlineImage[] = []
  const tempTokens: string[] = []
  // 同一张图（同一 data URL 或同一 cid）只写一次，正文里复用同一个 cid。
  const written = new Map<string, string>()

  try {
    for (const image of Array.from(container.querySelectorAll('img'))) {
      const src = image.getAttribute('src') ?? ''
      let dataUrl = ''
      let cacheKey = ''
      if (/^data:image\//i.test(src)) {
        dataUrl = src
        cacheKey = src
      } else if (/^cid:/i.test(src)) {
        const sourceCid = src.slice(4)
        dataUrl =
          quoteImages[sourceCid] ?? quoteImages[sourceCid.toLowerCase()] ?? ''
        if (!dataUrl) continue
        cacheKey = `cid:${sourceCid}`
      } else {
        continue
      }

      let cid = written.get(cacheKey)
      if (!cid) {
        const stored = await store.write({
          dataUrl,
          name: image.getAttribute('alt') || 'image',
        })
        cid = `i-${randomId()}@workstudio`
        written.set(cacheKey, cid)
        inlineImages.push({
          token: stored.token,
          name: stored.name,
          cid,
          contentType: stored.contentType,
        })
        tempTokens.push(stored.token)
      }
      image.setAttribute('src', `cid:${cid}`)
    }
  } catch (error) {
    // 中途失败时立即清掉已写入的临时文件，避免残留。
    if (tempTokens.length > 0) {
      await store.clear(tempTokens).catch(() => undefined)
    }
    throw error
  }

  return { html: container.innerHTML, inlineImages, tempTokens }
}

export interface AttachmentExportStore {
  export(input: {
    ref: string
    part: string
  }): Promise<{
    token: string
    name: string
    size: number
    contentType: string
  }>
}

export interface ForwardExportResult {
  attachments: ComposeAttachment[]
  tempTokens: string[]
  /** 导出失败的附件数量；不影响其余附件。 */
  failed: number
}

/**
 * 转发时把原邮件的普通附件导出到临时目录。
 * 内嵌图片已经随引用正文发送，不再作为附件重复导出。
 */
export async function exportForwardAttachments(
  meta: MailMessageMeta,
  store: AttachmentExportStore = mailApi.attachment,
): Promise<ForwardExportResult> {
  const attachments: ComposeAttachment[] = []
  const tempTokens: string[] = []
  let failed = 0
  for (const item of meta.attachments) {
    if (item.isInline) continue
    try {
      const exported = await store.export({
        ref: meta.ref,
        part: item.part,
      })
      attachments.push({
        token: exported.token,
        name: exported.name,
        size: exported.size,
        source: {
          accountId: meta.accountId,
          folder: meta.folder,
          uid: meta.uid,
          part: item.part,
        },
      })
      tempTokens.push(exported.token)
    } catch {
      failed += 1
    }
  }
  return { attachments, tempTokens, failed }
}

function randomId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
