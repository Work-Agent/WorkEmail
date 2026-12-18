// ─── 写信/回复/转发的纯函数 ─────────────────────────────────────────
//
// 与 React 解耦，便于单测；页面侧的地址解析只服务编辑体验，真正的
// header 校验由逻辑层在 mail.send 重新执行。

import type { EmailAddress } from '../../../shared/types'
import type {
  ComposeAttachment,
  ComposeInlineImage,
  ComposeMode,
  ComposeState,
  DraftRow,
  MailBodyView,
  MailMessageMeta,
} from '../types'
import { isEditorEmpty } from './editor/editor-state'

/** 草稿里的单个引用 HTML 上限；超过时不写属性，改用 sourceRef 重取。 */
export const QUOTE_HTML_LIMIT = 1_500_000

let quoteSeq = 0

function nextQuoteId(): string {
  quoteSeq += 1
  return `quote-${quoteSeq}`
}

export function replySubject(subject: string): string {
  const text = subject.trim() || '(无主题)'
  return /^re:/i.test(text) ? text : `Re: ${text}`
}

export function forwardSubject(subject: string): string {
  const text = subject.trim() || '(无主题)'
  return /^fwd?:/i.test(text) ? text : `Fwd: ${text}`
}

/**
 * 回复/转发用元数据构建收件人，用 mail.body 的清洗结果构建引用块。
 * body 缺省时仍保留引用头，正文为空。
 */
export function composeFromMessage(
  meta: MailMessageMeta,
  mode: ComposeMode,
  account: { id: string; email: string },
  body?: MailBodyView,
): ComposeState {
  const self = account.email.toLowerCase()
  // 单封回复：回复原发件人；发件人是自己时沿用“回复给自己”的行为。
  const fromOthers = uniqueAddresses(
    meta.from.filter((address) => address.addr.toLowerCase() !== self),
  )
  // 全部回复：原发件人 + 原收件人进收件人，原抄送人进抄送。
  const replyAllTo = uniqueAddresses([...meta.from, ...meta.to])
  const replyAllOthers = replyAllTo.filter(
    (address) => address.addr.toLowerCase() !== self,
  )
  const to =
    mode === 'replyAll'
      ? // 自己给自己发的邮件过滤后会为空；退回原始地址，避免收件人空着。
        replyAllOthers.length > 0
        ? replyAllOthers
        : replyAllTo
      : fromOthers.length > 0
        ? fromOthers
        : uniqueAddresses(meta.from)
  const cc =
    mode === 'replyAll'
      ? uniqueAddresses(
          meta.cc,
          new Set([self, ...to.map((address) => address.addr.toLowerCase())]),
        )
      : []
  const references = [...meta.references]
  if (meta.messageId && !references.includes(meta.messageId)) {
    references.push(meta.messageId)
  }

  const quote = quoteOf(meta, mode, body)

  return {
    mode,
    accountId: account.id,
    to: mode === 'forward' ? '' : serializeAddressList(to),
    cc: cc.length > 0 ? serializeAddressList(cc) : '',
    bcc: '',
    subject:
      mode === 'forward' ? forwardSubject(meta.subject) : replySubject(meta.subject),
    // 引用块是 atom node：原文只进 data-quote-html，不进入编辑器 schema。
    body: quote.body,
    attachments: [],
    quoteImages: quote.quoteImages,
    ...(mode === 'forward' ? {} : { inReplyTo: meta.messageId }),
    references: mode === 'forward' ? [] : references,
    sessionKey: 0,
  }
}

export interface ReplyInitialContent {
  text?: string
  html?: string
}

/**
 * 把助手生成的回复正文放到引用块之前，保留原邮件的引用块。
 * 同时提供 HTML 与纯文本时以 HTML 为准；没有正文时保持原样。
 */
export function prependReplyContent(
  compose: ComposeState,
  content?: ReplyInitialContent,
): ComposeState {
  const html =
    content?.html && content.html.trim()
      ? content.html
      : content?.text && content.text.trim()
        ? textToHtml(content.text)
        : ''
  if (!html) return compose
  // composeFromMessage 预留了一个空段落作为输入位置，直接替换它；
  // 其余情况在引用块前追加，避免正文落进引用块内部。
  const body = /^<p><\/p>/.test(compose.body)
    ? html + compose.body.replace(/^<p><\/p>/, '')
    : html + compose.body
  return { ...compose, body }
}

/** 引用头固定用纯文本；换行在 NodeView / 发送序列化时转成 <br>。 */
export function quoteHeaderOf(
  meta: MailMessageMeta,
  mode: ComposeMode,
): string {
  const lines = [
    mode === 'forward'
      ? '---------- 转发的邮件 ----------'
      : '---------- 原始邮件 ----------',
    `发件人：${formatAddressList(meta.from)}`,
  ]
  if (meta.to.length > 0) {
    lines.push(`收件人：${formatAddressList(meta.to)}`)
  }
  if (meta.cc.length > 0) {
    lines.push(`抄送：${formatAddressList(meta.cc)}`)
  }
  lines.push(`时间：${formatDateTime(meta.date)}`)
  lines.push(`主题：${meta.subject || '(无主题)'}`)
  return lines.join('\n')
}

interface QuoteBuildResult {
  body: string
  quoteImages: Record<string, string>
}

function quoteOf(
  meta: MailMessageMeta,
  mode: ComposeMode,
  body?: MailBodyView,
): QuoteBuildResult {
  const header = quoteHeaderOf(meta, mode)
  let html = ''
  let htmlOmitted = false
  let quoteImages: Record<string, string> = {}

  if (body?.html) {
    if (body.html.length <= QUOTE_HTML_LIMIT) {
      const normalized = normalizeQuoteHtml(body.html)
      html = normalized.html
      quoteImages = normalized.images
    } else {
      // 不把超大 HTML 写进草稿；发送/恢复时按 sourceRef 重新拉取。
      htmlOmitted = true
    }
  } else if (body?.text) {
    // 纯文本邮件没有 HTML 正文，按段落转义后作为引用内容。
    html = textToHtml(body.text)
    htmlOmitted = body.htmlOmitted !== undefined
  } else if (body?.htmlOmitted) {
    htmlOmitted = true
  }

  const attributes = [
    'data-email-quote=""',
    `data-quote-id="${escapeHtml(nextQuoteId())}"`,
    `data-quote-source="${escapeHtml(meta.ref)}"`,
    `data-quote-header="${escapeHtml(header)}"`,
    ...(html ? [`data-quote-html="${escapeHtml(html)}"`] : []),
    'data-quote-collapsed="true"',
    'data-quote-edited="false"',
    `data-quote-html-omitted="${htmlOmitted ? 'true' : 'false'}"`,
  ].join(' ')

  return {
    // 前后各留一个空段落：引用块是 atom，Gapcursor 之外还要有可输入位置。
    body: `<p></p><div ${attributes}></div><p></p>`,
    quoteImages,
  }
}

/**
 * 引用 HTML 归一化：
 * - data URL 内嵌图还原为 cid:，映射暂存在 quoteImages，不写进节点；
 * - 保留 data-remote-src 占位，发送时再还原远程 src。
 * Node 单测没有 DOM，此时原样返回（页面运行一定有 DOMParser）。
 */
export function normalizeQuoteHtml(html: string): {
  html: string
  images: Record<string, string>
} {
  if (typeof DOMParser === 'undefined') {
    return { html, images: {} }
  }
  // 用容器解析 fragment：不依赖 body/documentElement，浏览器与测试 DOM 一致。
  const doc = new DOMParser().parseFromString('<div></div>', 'text/html')
  const container = doc.createElement('div')
  container.innerHTML = html
  const images: Record<string, string> = {}
  for (const image of container.querySelectorAll('img')) {
    const src = image.getAttribute('src') ?? ''
    const contentId = image.getAttribute('data-inline-cid') ?? ''
    if (contentId && /^data:image\//i.test(src)) {
      images[contentId] = src
      image.setAttribute('src', `cid:${contentId}`)
      image.removeAttribute('data-inline-cid')
      image.removeAttribute('data-inline-state')
    }
  }
  return { html: container.innerHTML, images }
}

export function draftToCompose(draft: DraftRow): ComposeState {
  return {
    mode: 'new',
    accountId: draft.accountId,
    to: serializeAddressList(draft.to),
    cc: serializeAddressList(draft.cc),
    bcc: serializeAddressList(draft.bcc),
    subject: draft.subject,
    // 新草稿一律保存 bodyHtml；旧草稿只有 bodyText，先转义再包段落。
    body:
      draft.bodyHtml !== undefined && draft.bodyHtml !== ''
        ? draft.bodyHtml
        : textToHtml(draft.bodyText ?? ''),
    attachments: draft.attachments.map((item) => ({
      token: item.token,
      name: item.name || '附件',
      size: item.size ?? 0,
    })),
    quoteImages: {},
    ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}),
    references: draft.references,
    draftId: draft.id,
    sessionKey: 0,
  }
}

/**
 * 云端草稿：用服务器元数据与已清洗正文恢复写信内容。
 * 正文里的内嵌图已由 markInlineCids 换成 data URL，可直接交给编辑器；
 * attachments 由调用方从原邮件导出为临时 token。
 */
export function remoteDraftToCompose(
  meta: MailMessageMeta,
  body: MailBodyView,
  accountId: string,
  attachments: ComposeAttachment[] = [],
): ComposeState {
  return {
    mode: 'new',
    accountId,
    to: serializeAddressList(meta.to),
    cc: serializeAddressList(meta.cc),
    bcc: serializeAddressList(meta.bcc),
    subject: meta.subject,
    // 与本地草稿一致：优先 HTML；纯文本邮件先转义再包段落。
    body: body.html ?? (body.text ? textToHtml(body.text) : ''),
    attachments,
    quoteImages: {},
    ...(meta.inReplyTo ? { inReplyTo: meta.inReplyTo } : {}),
    references: meta.references,
    // 发送成功或再次存云端时据此清理服务器上的旧副本。
    remoteDraftRef: meta.ref,
    sessionKey: 0,
  }
}

/**
 * 打开草稿时补齐引用块：
 * - htmlOmitted 的引用按 sourceRef 重新拉取正文并写回属性；
 * - 所有引用统一从源正文重建 cid → data URL 映射，供 NodeView 展示。
 * 拉取失败只影响引用图片展示，不阻塞打开草稿。
 */
export async function hydrateDraftQuotes(
  compose: ComposeState,
  fetchBody: (ref: string) => Promise<MailBodyView>,
): Promise<ComposeState> {
  if (typeof DOMParser === 'undefined') return compose
  if (!compose.body.includes('data-email-quote')) return compose
  const doc = new DOMParser().parseFromString('<div></div>', 'text/html')
  const container = doc.createElement('div')
  container.innerHTML = compose.body
  const nodes = Array.from(
    container.querySelectorAll('[data-email-quote]'),
  )
  if (nodes.length === 0) return compose

  const loaded = new Map<string, Promise<MailBodyView | null>>()
  const quoteImages = { ...compose.quoteImages }
  let bodyChanged = false

  function load(source: string): Promise<MailBodyView | null> {
    let pending = loaded.get(source)
    if (!pending) {
      pending = fetchBody(source).catch(() => null)
      loaded.set(source, pending)
    }
    return pending
  }

  for (const node of nodes) {
    const source = node.getAttribute('data-quote-source') ?? ''
    if (!source) continue
    const body = await load(source)
    if (!body) continue
    const html = body.html ?? (body.text ? textToHtml(body.text) : '')
    if (!html) continue
    const normalized = normalizeQuoteHtml(html)
    Object.assign(quoteImages, normalized.images)

    // 用户编辑过的引用保留编辑结果；只有省略原文的引用需要回填。
    const omitted = node.getAttribute('data-quote-html-omitted') === 'true'
    if (omitted && html.length <= QUOTE_HTML_LIMIT) {
      node.setAttribute('data-quote-html', normalized.html)
      node.setAttribute('data-quote-html-omitted', 'false')
      bodyChanged = true
    }
  }

  return {
    ...compose,
    ...(bodyChanged ? { body: container.innerHTML } : {}),
    quoteImages,
  }
}

export function composeToDraftInput(
  compose: ComposeState,
  latestHtml?: string,
): Record<string, unknown> {
  // 正文永远是 HTML；纯文本摘要由逻辑层生成。
  return {
    accountId: compose.accountId,
    to: parseAddressText(compose.to),
    cc: parseAddressText(compose.cc),
    bcc: parseAddressText(compose.bcc),
    subject: compose.subject,
    bodyHtml: latestHtml ?? compose.body,
    attachments: compose.attachments.map((item) => ({
      token: item.token,
      name: item.name,
      size: item.size,
    })),
    ...(compose.inReplyTo ? { inReplyTo: compose.inReplyTo } : {}),
    ...(compose.references.length > 0
      ? { references: compose.references }
      : {}),
  }
}

export function composeToSendInput(
  compose: ComposeState,
  latestHtml?: string,
  inlineImages: ComposeInlineImage[] = [],
): Record<string, unknown> {
  return {
    accountId: compose.accountId,
    to: parseAddressText(compose.to),
    cc: parseAddressText(compose.cc),
    bcc: parseAddressText(compose.bcc),
    subject: compose.subject,
    html: latestHtml ?? compose.body,
    attachments: compose.attachments.map((item) => ({
      token: item.token,
      name: item.name,
    })),
    ...(inlineImages.length > 0 ? { inlineImages } : {}),
    ...(compose.inReplyTo ? { inReplyTo: compose.inReplyTo } : {}),
    ...(compose.references.length > 0
      ? { references: compose.references }
      : {}),
    saveCopy: true,
    // SMTP 成功后立即结束转圈；已发送副本与同步在后台完成。
    deferCopy: true,
  }
}

/**
 * 页面侧宽松校验：只判断地址结构，最终 header 合法性仍由逻辑层把关。
 * 用于回车把输入内容收成联系人卡片前的提示。
 */
export function isValidEmailAddress(addr: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr.trim())
}

/** 页面侧宽松解析；只按换行分隔，姓名里的逗号/分号原样保留。 */
export function parseAddressText(text: string): EmailAddress[] {
  const result: EmailAddress[] = []
  for (const item of text.split(/\r?\n/)) {
    const value = item.trim()
    if (!value) continue
    const match = /^(.*?)<([^<>]+)>\s*$/.exec(value)
    if (match) {
      const name = match[1]!.trim().replace(/^"|"$/g, '')
      result.push({
        ...(name ? { name } : {}),
        addr: match[2]!.trim(),
      })
    } else {
      result.push({ addr: value })
    }
  }
  return result
}

function formatAddressEntry(address: EmailAddress): string {
  return address.name ? `${address.name} <${address.addr}>` : address.addr
}

/** 写信地址输入框的内部格式：一行一个地址，避免姓名里的逗号被误拆。 */
export function serializeAddressList(addresses: EmailAddress[]): string {
  return addresses.map(formatAddressEntry).join('\n')
}

/** 只读展示用（引用头、草稿列表）：多个地址用逗号分隔。 */
export function formatAddressList(addresses: EmailAddress[]): string {
  return addresses.map(formatAddressEntry).join(', ')
}

/** 按地址去重（忽略大小写）；exclude 中的地址不会出现在结果里。 */
function uniqueAddresses(
  addresses: EmailAddress[],
  exclude: Set<string> = new Set(),
): EmailAddress[] {
  const seen = new Set(exclude)
  const result: EmailAddress[] = []
  for (const address of addresses) {
    const key = address.addr.trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(address)
  }
  return result
}

export function formatDateTime(value: number): string {
  if (!value) return '(未知)'
  return new Date(value).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function fileNameOf(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() || '附件'
}

/** 纯文本 → 简单 HTML；所有内容先转义，避免把用户输入当标签。 */
export function textToHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map(
      (paragraph) =>
        `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`,
    )
    .join('')
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
