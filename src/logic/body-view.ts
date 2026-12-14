// ─── 正文视图构建 ───────────────────────────────────────────────────
//
// 详情页 codec 与写信页 mail.body 共用同一套清洗参数，避免两处漂移。
// 输出只含清洗后的 HTML 与元数据，不含原始字节。

import { htmlToText } from 'html-to-text'
import type {
  AttachmentMeta,
  EmailBodyPayload,
  EmailInlineImageSkipped,
  LargeAttachment,
  MailHeader,
  PendingInlineImage,
  RemoteImage,
} from '../shared/types'
import { sanitizeEmailHtml } from './mime/sanitize'

export interface EmailBodyView {
  header: MailHeader
  text: string
  html?: string
  htmlOmitted?: 'too_large' | 'offline'
  inlineImages: Array<{
    contentId: string
    contentType: string
    size: number
    alt?: string
  }>
  inlineImagesSkipped: EmailInlineImageSkipped[]
  /** 正文先返回时尚未拉取的内嵌图；详情页据此继续逐张加载。 */
  inlineImagesPending: PendingInlineImage[]
  inlineImagesOmitted: boolean
  attachments: AttachmentMeta[]
  remoteImages: RemoteImage[]
  /** 从正文剥离的超大附件；没有时为空数组。 */
  largeAttachments: LargeAttachment[]
  truncated: boolean
}

export interface BodyViewOptions {
  /** 写信引用需要知道哪些图片来自 cid，用于归一化为 cid: 占位。 */
  markInlineCids?: boolean
}

export function bodyViewOf(
  payload: EmailBodyPayload,
  options: BodyViewOptions = {},
): EmailBodyView {
  const body = payload.body
  const pending = body.inlineImagesPending ?? []
  const sanitized = body.html
    ? sanitizeEmailHtml(body.html, {
        inlineImages: body.inlineImages ?? [],
        inlineImagesSkipped: body.inlineImagesSkipped ?? [],
        ...(pending.length > 0 ? { inlineImagesPending: pending } : {}),
        markInlineCids: options.markInlineCids === true,
        // 详情页/写信视图用结构化列表展示超大附件，正文里不再保留
        // 服务商原始块（文件类型图标会被误当成远程图片）。
        stripLargeAttachments: true,
      })
    : null
  const html = sanitized?.html || undefined
  const text = body.text.trim() || (html ? textOfHtml(html) : '')
  const skipped = sanitizeSkipped(body.inlineImagesSkipped ?? [])

  return {
    header: payload.header ?? emptyHeader(),
    text,
    ...(html ? { html } : {}),
    ...(body.htmlOmitted ? { htmlOmitted: body.htmlOmitted } : {}),
    inlineImages: (body.inlineImages ?? []).map((image) => ({
      contentId: image.contentId,
      contentType: image.contentType,
      size: image.size,
      ...(image.alt ? { alt: image.alt } : {}),
    })),
    inlineImagesSkipped: skipped,
    inlineImagesPending: pending,
    inlineImagesOmitted:
      skipped.length > 0 ||
      pending.length > 0 ||
      sanitized?.inlineImagesOmitted === true,
    attachments: Array.isArray(payload.attachments)
      ? payload.attachments
      : [],
    remoteImages: sanitized?.remoteImages ?? [],
    largeAttachments: sanitized?.largeAttachments ?? [],
    truncated: body.textTruncated === true || body.htmlTruncated === true,
  }
}

/** part 只随可点击加载的 over_budget / over_total 条目保留。 */
function sanitizeSkipped(
  items: EmailInlineImageSkipped[],
): EmailInlineImageSkipped[] {
  return items.map((item) => {
    if (
      (item.reason !== 'over_budget' && item.reason !== 'over_total') ||
      !item.part
    ) {
      const { part: _part, ...rest } = item
      return rest
    }
    return item
  })
}

/** 阅读视图的纯文本：不展开链接地址，图片跳过。 */
export const HTML_TO_TEXT_OPTIONS = {
  wordwrap: false as const,
  selectors: [
    { selector: 'a', options: { ignoreHref: true } },
    { selector: 'img', format: 'skip' as const },
  ],
}

/**
 * 清洗后的 HTML → 纯文本。详情页、sidecar、正文入库共用同一套选项，
 * 避免搜索索引与界面看到两份不同的正文。
 */
export function textOfHtml(html: string): string {
  return htmlToText(html, HTML_TO_TEXT_OPTIONS).trim()
}

export function emptyHeader(): MailHeader {
  return {
    messageId: '',
    subject: '',
    from: [],
    to: [],
    cc: [],
    date: 0,
  }
}
