// ─── 正文内嵌图片选择 ───────────────────────────────────────────────
//
// 只处理 HTML 实际引用的 cid: 图片；类型、单图与总量设预算，不限制张数。
// 这里只产出“要请求哪些 part”的清单与跳过原因，字节拉取在 transport。

import type {
  AttachmentMeta,
  EmailInlineImageSkipped,
  PendingInlineImage,
} from '../../shared/types'

/** 单张自动加载上限。 */
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024
/** 单封邮件自动加载总量上限；超出部分转为可点击占位。 */
export const MAX_INLINE_TOTAL_BYTES = 20 * 1024 * 1024
export const MAX_ALT_LENGTH = 200

export const INLINE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/x-ms-bmp',
])

/**
 * 声明为未知二进制的类型：不据此准入，也不据此拒绝。
 * 取回字节后由 magic bytes 决定真实格式，仍受位图白名单与像素上限约束。
 */
export const UNKNOWN_IMAGE_TYPES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/binary',
  'application/x-binary',
])

export function isUnknownImageType(value: string): boolean {
  return UNKNOWN_IMAGE_TYPES.has(normalizeImageType(value))
}

export interface InlineCandidate {
  contentId: string
  part: string
  contentType: string
  /** transfer-encoding；取回原始 part 后按它解码。 */
  encoding: string
  reportedSize: number
  alt?: string
}

export interface InlineSelection {
  candidates: InlineCandidate[]
  skipped: EmailInlineImageSkipped[]
}

interface CidReference {
  contentId: string
  alt?: string
}

/** 从 HTML 按出现顺序收集 cid 引用（同一 cid 只保留首次出现的 alt）。 */
export function extractCidReferences(html: string): CidReference[] {
  const references = new Map<string, CidReference>()
  const imgPattern = /<img\b[^>]*>/gi
  for (const match of html.matchAll(imgPattern)) {
    const tag = match[0]
    const src = attributeOf(tag, 'src')
    if (!src) continue
    const value = decodeEntities(src.trim())
    const cidMatch = /^cid:/i.exec(value)
    if (!cidMatch) continue
    const contentId = normalizeContentId(value.slice(cidMatch[0].length))
    if (!contentId) continue
    const alt = cleanAlt(attributeOf(tag, 'alt'))
    const existing = references.get(contentId)
    if (existing) {
      if (!existing.alt && alt) existing.alt = alt
      continue
    }
    references.set(contentId, {
      contentId,
      ...(alt ? { alt } : {}),
    })
  }
  return [...references.values()]
}

/** 选择结果 → 待加载条目；正文先返回、图片随后分批拉取时使用。 */
export function pendingInlineImageOf(
  candidate: InlineCandidate,
): PendingInlineImage {
  return {
    contentId: candidate.contentId,
    part: candidate.part,
    contentType: candidate.contentType,
    encoding: candidate.encoding,
    reportedSize: candidate.reportedSize,
    ...(candidate.alt ? { alt: candidate.alt } : {}),
  }
}

/** 待加载条目 → 拉取候选；完整读取时补齐中间态缓存使用。 */
export function inlineCandidateOf(
  pending: PendingInlineImage,
): InlineCandidate {
  return {
    contentId: pending.contentId,
    part: pending.part,
    contentType: pending.contentType,
    encoding: pending.encoding,
    reportedSize: pending.reportedSize,
    ...(pending.alt ? { alt: pending.alt } : {}),
  }
}

export function selectInlineImages(
  html: string | undefined,
  attachments: AttachmentMeta[],
): InlineSelection {
  if (!html) return { candidates: [], skipped: [] }
  const references = extractCidReferences(html)
  if (references.length === 0) return { candidates: [], skipped: [] }

  const inline = new Map<string, AttachmentMeta>()
  const inlineLower = new Map<string, AttachmentMeta>()
  for (const attachment of attachments) {
    if (!attachment.isInline || !attachment.contentId) continue
    inline.set(attachment.contentId, attachment)
    inlineLower.set(attachment.contentId.toLowerCase(), attachment)
  }

  const candidates: InlineCandidate[] = []
  const skipped: EmailInlineImageSkipped[] = []
  let totalBytes = 0

  for (const reference of references) {
    const attachment =
      inline.get(reference.contentId) ??
      inlineLower.get(reference.contentId.toLowerCase())
    if (!attachment) {
      skipped.push({
        contentId: reference.contentId,
        contentType: '',
        size: 0,
        ...(reference.alt ? { alt: reference.alt } : {}),
        reason: 'missing',
      })
      continue
    }
    const contentType = normalizeImageType(attachment.contentType)
    if (
      !INLINE_IMAGE_TYPES.has(contentType) &&
      !isUnknownImageType(contentType)
    ) {
      skipped.push({
        contentId: reference.contentId,
        contentType: attachment.contentType,
        size: attachment.size,
        ...(reference.alt ? { alt: reference.alt } : {}),
        reason: 'unsafe_type',
      })
      continue
    }
    if (attachment.size > MAX_INLINE_IMAGE_BYTES) {
      skipped.push({
        contentId: reference.contentId,
        part: attachment.part,
        contentType,
        size: attachment.size,
        ...(reference.alt ? { alt: reference.alt } : {}),
        reason: 'over_budget',
      })
      continue
    }
    if (totalBytes + attachment.size > MAX_INLINE_TOTAL_BYTES) {
      // 单张不大但整封总量超了；与单张超限分开提示，避免"几百 K 也叫超大"。
      skipped.push({
        contentId: reference.contentId,
        part: attachment.part,
        contentType,
        size: attachment.size,
        ...(reference.alt ? { alt: reference.alt } : {}),
        reason: 'over_total',
      })
      continue
    }
    totalBytes += attachment.size
    candidates.push({
      contentId: reference.contentId,
      part: attachment.part,
      contentType,
      encoding: attachment.encoding ?? '7bit',
      reportedSize: attachment.size,
      ...(reference.alt ? { alt: reference.alt } : {}),
    })
  }
  return { candidates, skipped }
}

/** 规范化 Content-ID：URL 解码后去尖括号、去空白。 */
export function normalizeContentId(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  let decoded = trimmed
  try {
    decoded = decodeURIComponent(trimmed)
  } catch {
    decoded = trimmed
  }
  return decoded.trim().replace(/^<|>$/g, '').trim()
}

export function normalizeImageType(value: string): string {
  const type = value.split(';')[0]?.trim().toLowerCase() ?? ''
  return type
}

/** 内嵌图落盘的扩展名；仅用于生成文件名，实际类型已由 checkImage 校验。 */
export const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
}

/** 内嵌图文件名：去掉路径分隔符与控制字符，缺扩展名时补上。 */
export function inlineImageName(
  value: unknown,
  extension: string,
): string {
  const text = typeof value === 'string' && value.trim() ? value.trim() : ''
  const cleaned = text
    .replace(/[\\/\u0000-\u001f\u007f]/g, '')
    .slice(0, 120)
  if (!cleaned) return `image.${extension}`
  return /\.[A-Za-z0-9]{1,8}$/.test(cleaned)
    ? cleaned
    : `${cleaned}.${extension}`
}

/** 从单个标签源码里取属性值；属性名必须以空白或标签开头。 */
export function attributeOf(tag: string, name: string): string | undefined {
  // 属性名必须以空白开头：否则 `data-alimail-uploaded-src="true"` 会被
  // `\bsrc=` 当成 src，真正带 cid 的图片就被漏掉。
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  )
  const match = pattern.exec(tag)
  if (!match) return undefined
  return match[1] ?? match[2] ?? match[3] ?? undefined
}

/** alt 去控制字符并截断；不改变普通空格。 */
export function cleanAlt(value: string | undefined): string | undefined {
  if (!value) return undefined
  const cleaned = decodeEntities(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
  if (!cleaned) return undefined
  return cleaned.length > MAX_ALT_LENGTH
    ? cleaned.slice(0, MAX_ALT_LENGTH)
    : cleaned
}

export function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      safeCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      safeCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
}

function safeCodePoint(value: number): string {
  if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) return ''
  try {
    return String.fromCodePoint(value)
  } catch {
    return ''
  }
}
