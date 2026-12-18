// ─── message_resources 稳定资源键 ───────────────────────────────────
//
// 四类资源统一用 resource_key 做主键的一部分；part 只是 IMAP FETCH 定位，
// 不能当身份（改名/重新解析结构后可能变化）。SQLite worker 自包含，不能
// 直接 import 本模块，内部保留一份同算法实现；修改时需两边同步。

import { createHash } from 'node:crypto'
import type { AttachmentMeta } from '../shared/types'

function normalizeContentIdKey(value: string | undefined): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return ''
  let decoded = trimmed
  try {
    decoded = decodeURIComponent(trimmed)
  } catch {
    decoded = trimmed
  }
  return decoded.trim().replace(/^<|>$/g, '').trim().toLowerCase()
}

function normalizeResourceContentType(value: string | undefined): string {
  return (value ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

function normalizeResourceDisposition(value: string | undefined): string {
  const normalized = (value ?? '').trim().toLowerCase()
  return normalized || 'attachment'
}

function attachmentHash(attachment: AttachmentMeta): string {
  const payload = `${normalizeResourceDisposition(
    attachment.disposition,
  )}\u0000${normalizeResourceContentType(
    attachment.contentType,
  )}\u0000${Math.trunc(attachment.size || 0)}`
  return createHash('sha256').update(payload).digest('hex')
}

/** 单条附件/内嵌图的基础键（未加重复序号）。 */
export function attachmentBaseResourceKey(
  attachment: Pick<
    AttachmentMeta,
    'contentId' | 'disposition' | 'contentType' | 'size' | 'isInline'
  >,
): string {
  const cid = normalizeContentIdKey(attachment.contentId)
  if (attachment.isInline) {
    return cid
      ? `inline:${cid}`
      : `inline:sha256:${attachmentHash(attachment as AttachmentMeta)}`
  }
  return cid
    ? `attachment:cid:${cid}`
    : `attachment:sha256:${attachmentHash(attachment as AttachmentMeta)}`
}

/** 按同封内出现顺序生成资源键；重复键依次追加 #2、#3。 */
export function attachmentResourceKeys(
  attachments: AttachmentMeta[],
): string[] {
  const used = new Map<string, number>()
  return attachments.map((attachment) => {
    const base = attachmentBaseResourceKey(attachment)
    const count = (used.get(base) ?? 0) + 1
    used.set(base, count)
    return count === 1 ? base : `${base}#${count}`
  })
}

export function inlineResourceKey(contentId: string): string {
  return `inline:${normalizeContentIdKey(contentId)}`
}

export function remoteResourceKey(url: string): string {
  return `remote:${createHash('sha256').update(url).digest('hex')}`
}

export function largeResourceKey(itemId: string): string {
  return `large:${itemId}`
}
