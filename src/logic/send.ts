// ─── 发信 ───────────────────────────────────────────────────────────
//
// 页面只传收件人/主题/正文/附件绝对路径；地址、header 与附件路径全部在
// 逻辑层重新校验。MIME 只构建一次：先得到 raw 字节用于 IMAP 副本，再把
// 同一份 raw 交给 SMTP，保证“已发送”副本与实际投递内容一致。
//
// SMTP 成功即视为已发送：IMAP append 或副本同步失败只返回 warning，
// 绝不返回发送失败，避免页面重试造成重复投递。Bcc 只进入 SMTP envelope，
// 不写入 raw header。

import { lstat } from 'node:fs/promises'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import { htmlToText } from 'html-to-text'
import { createTransport, type SendMailOptions } from 'nodemailer'
import { isSmtpEnabled, type EmailAddress, type MailAccount } from '../shared/types'
import {
  MAX_BODY_HTML_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_IMAGE_TOTAL_BYTES,
} from '../shared/limits'
import { sha256RegularFile } from './content-hash'
import { INLINE_IMAGE_TYPES } from './mime/inline-image'
import { inlineResourceKey } from './resource-keys'
import type { ImapConnection } from './sync/connection'
import type {
  MailRef,
  MailStore,
  MessageResourceInput,
  MessageResourceRow,
} from './store/store'

/** 单个字段最多收件人数；页面与逻辑层同时受限。 */
export const MAX_SEND_RECIPIENTS = 100
export const MAX_SEND_ATTACHMENTS = 20
export const MAX_SEND_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const MAX_SEND_TOTAL_ATTACHMENT_BYTES = 40 * 1024 * 1024
export const MAX_SEND_BODY_BYTES = MAX_BODY_HTML_BYTES
export const MAX_SEND_SUBJECT_LENGTH = 998
export const MAX_SEND_NAME_LENGTH = 200
/** 正文内嵌图与普通附件分开限额。 */
export { MAX_INLINE_IMAGE_BYTES }
export const MAX_INLINE_TOTAL_BYTES = MAX_INLINE_IMAGE_TOTAL_BYTES
const MAX_CONTENT_ID_LENGTH = 200

const SMTP_CONNECTION_TIMEOUT_MS = 20_000
const SMTP_GREETING_TIMEOUT_MS = 15_000
const SMTP_SOCKET_TIMEOUT_MS = 120_000
const MAX_REFERENCES = 50
const MAX_FILENAME_LENGTH = 200

/** 外发纯文本：保留链接地址；图片不输出占位，避免 alt 文案干扰阅读。 */
const OUTGOING_TEXT_OPTIONS = {
  wordwrap: false as const,
  selectors: [
    { selector: 'a', options: { ignoreHref: false } },
    { selector: 'img', format: 'skip' as const },
  ],
}

/** 常见“已发送”文件夹名（小写比较）；special-use 缺失时兜底。 */
const SENT_FOLDER_NAMES = new Set([
  'sent',
  'sent items',
  'sent messages',
  'sent mail',
  '已发送',
  '已发送邮件',
  '已发送箱',
  '寄件备份',
  '寄件備份',
])

export interface SendDeps {
  /** 插件数据目录；其中的数据库/日志/正文缓存永远不允许作为附件发出。 */
  dataDir: string
  /** 发送成功后把外发附件/内嵌图内容哈希记入已发送副本的资源行。 */
  store?: MailStore
  connection(accountId: string): Promise<ImapConnection | null>
  sync(accountId: string, folder: string): Promise<unknown>
  log(message: string): void
  /** 测试注入点；默认使用 nodemailer SMTP transport。 */
  deliver?: SendDeliver
}

export interface SmtpDelivery {
  smtp: NonNullable<MailAccount['smtp']>
  password: string
  account: MailAccount
  raw: Buffer
  envelope: { from: string; to: string[] }
}

export type SendDeliver = (
  delivery: SmtpDelivery,
) => Promise<string | undefined>

export interface MailSendInput {
  accountId: string
  to?: unknown
  cc?: unknown
  bcc?: unknown
  subject?: unknown
  text?: unknown
  html?: unknown
  attachments?: unknown
  /** 正文内嵌图：页面已写好的临时文件 + 正文中的 cid。 */
  inlineImages?: unknown
  inReplyTo?: unknown
  references?: unknown
  /** 默认 true；false 时不尝试保存已发送副本。 */
  saveCopy?: unknown
  /**
   * true 时 SMTP 成功后立即返回，已发送副本与 Sent 同步在后台完成。
   * 页面发送用它避免 IMAP 上传/同步拖住“发送成功”提示。
   */
  deferCopy?: unknown
  /** 设置覆盖；为空时按 special-use 或名称探测。 */
  sentFolder?: unknown
}

export interface MailSendResult {
  sent: true
  messageId?: string
  appended: boolean
  folder?: string
  /** 已投递但副本保存失败等非致命提示。 */
  warning?: string
  /** 副本仍在后台保存；页面不必提示失败。 */
  copyPending?: boolean
}

interface ResolvedAttachment {
  path: string
  name: string
  size: number
  /** 外发文件内容的 SHA-256；计算失败时省略。 */
  contentSha256?: string
}

interface ResolvedInlineImage extends ResolvedAttachment {
  contentType: string
  cid: string
}

interface NormalizedSend {
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  subject: string
  text: string
  html?: string
  attachments: ResolvedAttachment[]
  inlineImages: ResolvedInlineImage[]
  inReplyTo?: string
  references: string[]
  saveCopy: boolean
  deferCopy: boolean
  sentFolder?: string
}

/** 发送一封邮件；抛错即 SMTP 未接受，页面可安全保留草稿。 */
export async function sendMail(
  deps: SendDeps,
  account: MailAccount,
  password: string,
  input: MailSendInput,
): Promise<MailSendResult> {
  if (!isSmtpEnabled(account)) {
    throw new Error('该账号未启用 SMTP 发信，请先在设置中启用')
  }
  if (!password) throw new Error('请先填写 SMTP 密码')
  const smtp = account.smtp
  const normalized = await normalizeSend(deps, input)
  if (
    normalized.to.length === 0 &&
    normalized.cc.length === 0 &&
    normalized.bcc.length === 0
  ) {
    throw new Error('请至少填写一个收件人')
  }

  const options = buildMailOptions(account, normalized)
  const raw = await buildRaw(options)
  const envelope = envelopeOf(account, normalized)
  const messageId = await (deps.deliver ?? deliverSmtp)(
    {
      smtp,
      password,
      account,
      raw,
      envelope,
    },
  )

  if (!normalized.saveCopy) {
    return { sent: true, messageId, appended: false }
  }
  if (normalized.deferCopy) {
    // 页面已经拿到“发送成功”；IMAP 上传副本与 Sent 同步在后台完成。
    // 失败只记日志，不阻塞下一次发送，也不影响 SMTP 已投递的事实。
    void appendSentCopy(deps, account, normalized, raw, messageId)
      .then((copy) => {
        if (copy.warning) deps.log(`已发送副本：${copy.warning}`)
      })
      .catch((error: unknown) => {
        deps.log(`保存已发送副本失败：${describeError(error)}`)
      })
    return { sent: true, messageId, appended: false, copyPending: true }
  }
  const copy = await appendSentCopy(
    deps,
    account,
    normalized,
    raw,
    messageId,
  )
  return {
    sent: true,
    messageId,
    ...copy,
  }
}

/** 选择已发送文件夹；导出给测试与后续设置项复用。 */
export function pickSentFolder(
  entries: Array<{ path: string; name?: string; specialUse?: string }>,
  override?: string,
): string | null {
  if (override) return override
  const bySpecialUse = entries.find(
    (entry) => entry.specialUse === '\\Sent',
  )
  if (bySpecialUse) return bySpecialUse.path
  const byName = entries.find((entry) =>
    SENT_FOLDER_NAMES.has((entry.name ?? '').toLowerCase()),
  )
  return byName?.path ?? null
}

// ─── 云端草稿 ────────────────────────────────────────────────────────

/** 常见“草稿”文件夹名（小写比较）；special-use 缺失时兜底。 */
const DRAFT_FOLDER_NAMES = new Set([
  'drafts',
  'draft',
  '草稿',
  '草稿箱',
  '草稿夹',
  '草稿夾',
])

export interface DraftRemoteResult {
  folder: string
  /** 服务器支持 UIDPLUS 时返回新草稿的 UID。 */
  uid?: number
}

/**
 * 把当前内容直接写入服务器的草稿箱（IMAP APPEND + \Draft）。
 * 与本地草稿相互独立：本地草稿仍由 drafts.save 维护，这里只负责云端副本。
 * 每次调用都会追加一封新草稿，不覆盖服务器上的旧版本。
 */
export async function saveDraftToRemote(
  deps: SendDeps,
  account: MailAccount,
  input: MailSendInput,
): Promise<DraftRemoteResult> {
  const normalized = await normalizeSend(deps, input)
  const options = buildMailOptions(account, normalized)
  // 草稿不会投递，密送地址要保留在消息头里，恢复草稿时才能继续编辑；
  // 发信路径的 buildMailOptions 仍刻意不写 Bcc（见上方注释）。
  if (normalized.bcc.length > 0) options.bcc = normalized.bcc.map(toAddress)
  const raw = await buildRaw(options)

  let connection: ImapConnection | null
  try {
    connection = await deps.connection(account.id)
  } catch (error) {
    deps.log(`保存云端草稿取 IMAP 连接失败：${describeError(error)}`)
    connection = null
  }
  if (!connection) {
    throw new Error('IMAP 连接不可用，无法保存到云端草稿箱')
  }

  let folder: string | null = null
  try {
    folder = await resolveDraftsFolder(connection)
  } catch (error) {
    deps.log(`探测草稿文件夹失败：${describeError(error)}`)
    throw new Error(`未找到草稿文件夹：${describeError(error)}`)
  }
  if (!folder) {
    throw new Error('服务器上没有草稿文件夹，无法保存到云端草稿箱')
  }

  const result = await connection.run((client) =>
    client.append(folder, raw, ['\\Draft', '\\Seen']),
  )
  if (result === false) throw new Error('服务器拒绝保存草稿')

  // 草稿已写入服务器；同步失败不影响结果，下次刷新文件夹仍能看到。
  try {
    await deps.sync(account.id, folder)
  } catch (error) {
    deps.log(`草稿文件夹同步失败：${describeError(error)}`)
  }

  const uid =
    typeof result === 'object' && result !== null &&
    typeof result.uid === 'number'
      ? result.uid
      : undefined
  return { folder, ...(uid !== undefined ? { uid } : {}) }
}

/** 选择草稿文件夹；导出给测试与后续设置项复用。 */
export function pickDraftsFolder(
  entries: Array<{ path: string; name?: string; specialUse?: string }>,
): string | null {
  const bySpecialUse = entries.find(
    (entry) => entry.specialUse === '\\Drafts',
  )
  if (bySpecialUse) return bySpecialUse.path
  const byName = entries.find((entry) =>
    DRAFT_FOLDER_NAMES.has((entry.name ?? '').toLowerCase()),
  )
  return byName?.path ?? null
}

async function resolveDraftsFolder(
  connection: ImapConnection,
): Promise<string | null> {
  const entries = await connection.run((client) => client.list())
  return pickDraftsFolder(entries)
}

// ─── 校验与规范化 ────────────────────────────────────────────────────

async function normalizeSend(
  deps: SendDeps,
  input: MailSendInput,
): Promise<NormalizedSend> {
  const raw = input as unknown as Record<string, unknown>
  const to = addressesOf(raw['to'], '收件人')
  const cc = addressesOf(raw['cc'], '抄送')
  const bcc = addressesOf(raw['bcc'], '密送')
  const subject = subjectOf(raw['subject'])
  const rawText = bodyOf(raw['text'], '纯文本正文')
  const html = bodyOf(raw['html'], 'HTML 正文')
  // 页面只传 HTML 时生成纯文本备选部分：链接保留地址，图片不输出占位。
  const text =
    rawText?.trim()
      ? rawText
      : html
        ? htmlToText(html, OUTGOING_TEXT_OPTIONS).trim()
        : ''
  const attachments = await attachmentsOf(deps.dataDir, raw['attachments'])
  const inlineImages = await inlineImagesOf(
    deps.dataDir,
    raw['inlineImages'],
  )
  const inReplyTo = messageIdOf(raw['inReplyTo'], 'In-Reply-To')
  const references = referencesOf(raw['references'])
  const sentFolder = optionalText(raw['sentFolder'])
  if (sentFolder && /[\r\n\u0000]/.test(sentFolder)) {
    throw new Error('已发送文件夹名称不合法')
  }

  return {
    to,
    cc,
    bcc,
    subject,
    text,
    ...(html === undefined ? {} : { html }),
    attachments,
    inlineImages,
    ...(inReplyTo ? { inReplyTo } : {}),
    references,
    saveCopy: raw['saveCopy'] !== false,
    deferCopy: raw['deferCopy'] === true,
    ...(sentFolder ? { sentFolder } : {}),
  }
}

function addressesOf(value: unknown, field: string): EmailAddress[] {
  if (value === undefined || value === null || value === '') return []
  const items: unknown[] =
    typeof value === 'string'
      ? value.split(/[,;]/).map((item) => item.trim()).filter(Boolean)
      : Array.isArray(value)
        ? value
        : (() => {
            throw new Error(`${field}格式不正确`)
          })()
  const result: EmailAddress[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const address = addressOf(item, field)
    if (!address) continue
    const key = address.addr.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(address)
  }
  if (result.length > MAX_SEND_RECIPIENTS) {
    throw new Error(`${field}最多 ${MAX_SEND_RECIPIENTS} 个`)
  }
  return result
}

function addressOf(value: unknown, field: string): EmailAddress | null {
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    const match = /^(.*?)<([^<>]+)>\s*$/.exec(text)
    if (match) {
      const name = nameOf(match[1])
      return {
        ...(name ? { name } : {}),
        addr: assertAddress(match[2]!, field),
      }
    }
    return { addr: assertAddress(text, field) }
  }
  if (!value || typeof value !== 'object') {
    throw new Error(`${field}格式不正确`)
  }
  const raw = value as Record<string, unknown>
  const addr = raw['addr'] ?? raw['address']
  if (typeof addr !== 'string' || !addr.trim()) {
    throw new Error(`${field}缺少邮箱地址`)
  }
  const name = nameOf(raw['name'])
  return {
    ...(name ? { name } : {}),
    addr: assertAddress(addr, field),
  }
}

function assertAddress(value: string, field: string): string {
  const addr = value.trim()
  if (!addr || addr.length > 320) {
    throw new Error(`${field}地址长度不合法`)
  }
  // 控制字符、空白与地址列表分隔符都不允许出现在单个地址中。
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f<>()\[\],;:"\\]/.test(addr)) {
    throw new Error(`${field}地址包含非法字符`)
  }
  if (
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(
      addr,
    )
  ) {
    throw new Error(`${field}地址格式不正确：${addr}`)
  }
  return addr
}

function nameOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  // eslint-disable-next-line no-control-regex
  const name = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>]/g, '')
    .trim()
  if (!name) return undefined
  return name.slice(0, MAX_SEND_NAME_LENGTH)
}

function subjectOf(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('主题格式不正确')
  if (/[\r\n]/.test(value)) throw new Error('主题不能包含换行')
  if (value.length > MAX_SEND_SUBJECT_LENGTH) {
    throw new Error(`主题最多 ${MAX_SEND_SUBJECT_LENGTH} 个字符`)
  }
  return value.trim()
}

function bodyOf(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${field}格式不正确`)
  if (Buffer.byteLength(value, 'utf8') > MAX_SEND_BODY_BYTES) {
    throw new Error(`${field}超过 ${MAX_SEND_BODY_BYTES / 1024 / 1024} MB`)
  }
  return value
}

function messageIdOf(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new Error(`${field}格式不正确`)
  const text = value.trim()
  if (!/^<[^<>\r\n]+>$/.test(text) || text.length > MAX_SEND_SUBJECT_LENGTH) {
    throw new Error(`${field}格式不正确`)
  }
  return text
}

function referencesOf(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return []
  const items = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.trim().split(/\s+/)
      : (() => {
          throw new Error('References 格式不正确')
        })()
  if (items.length > MAX_REFERENCES) {
    throw new Error(`References 最多 ${MAX_REFERENCES} 项`)
  }
  const result: string[] = []
  for (const item of items) {
    const id = messageIdOf(item, 'References')
    if (id) result.push(id)
  }
  return result
}

async function attachmentsOf(
  dataDir: string,
  value: unknown,
): Promise<ResolvedAttachment[]> {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('附件参数不正确')
  if (value.length > MAX_SEND_ATTACHMENTS) {
    throw new Error(`附件最多 ${MAX_SEND_ATTACHMENTS} 个`)
  }
  const result: ResolvedAttachment[] = []
  let total = 0
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      throw new Error('附件参数不正确')
    }
    const raw = item as Record<string, unknown>
    const path = typeof raw['path'] === 'string' ? raw['path'].trim() : ''
    if (!path || !isAbsolute(path) || path.includes('\u0000')) {
      throw new Error('附件路径必须是绝对路径')
    }
    const absolute = resolve(path)
    if (inside(dataDir, absolute)) {
      throw new Error('不能发送插件数据目录内的文件')
    }
    const info = await lstat(absolute).catch(() => null)
    // lstat 不跟随符号链接：链接本身不是普通文件，直接拒绝。
    if (!info || info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`附件不是普通文件：${basename(absolute)}`)
    }
    if (info.size > MAX_SEND_ATTACHMENT_BYTES) {
      throw new Error(
        `附件「${basename(absolute)}」超过 ${MAX_SEND_ATTACHMENT_BYTES / 1024 / 1024} MB`,
      )
    }
    total += info.size
    if (total > MAX_SEND_TOTAL_ATTACHMENT_BYTES) {
      throw new Error(
        `附件总大小超过 ${MAX_SEND_TOTAL_ATTACHMENT_BYTES / 1024 / 1024} MB`,
      )
    }
    const contentSha256 = await sha256RegularFile(absolute)
    result.push({
      path: absolute,
      name: safeFilename(raw['name'], absolute),
      size: info.size,
      ...(contentSha256 ? { contentSha256 } : {}),
    })
  }
  return result
}

async function inlineImagesOf(
  dataDir: string,
  value: unknown,
): Promise<ResolvedInlineImage[]> {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('内嵌图片参数不正确')
  const result: ResolvedInlineImage[] = []
  const seen = new Set<string>()
  let total = 0
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      throw new Error('内嵌图片参数不正确')
    }
    const raw = item as Record<string, unknown>
    const path = typeof raw['path'] === 'string' ? raw['path'].trim() : ''
    if (!path || !isAbsolute(path) || path.includes('\u0000')) {
      throw new Error('内嵌图片路径必须是绝对路径')
    }
    const absolute = resolve(path)
    if (inside(dataDir, absolute)) {
      throw new Error('不能发送插件数据目录内的文件')
    }
    const cid = typeof raw['cid'] === 'string' ? raw['cid'].trim() : ''
    if (
      !cid ||
      cid.length > MAX_CONTENT_ID_LENGTH ||
      !/^[A-Za-z0-9._@-]+$/.test(cid)
    ) {
      throw new Error('内嵌图片 Content-ID 格式不正确')
    }
    if (seen.has(cid)) throw new Error('内嵌图片 Content-ID 重复')
    seen.add(cid)
    const contentType =
      typeof raw['contentType'] === 'string'
        ? raw['contentType'].trim().toLowerCase()
        : ''
    if (contentType && !INLINE_IMAGE_TYPES.has(contentType)) {
      throw new Error('内嵌图片类型不受支持')
    }
    const info = await lstat(absolute).catch(() => null)
    if (!info || info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`内嵌图片不是普通文件：${basename(absolute)}`)
    }
    if (info.size > MAX_INLINE_IMAGE_BYTES) {
      throw new Error(
        `内嵌图片「${basename(absolute)}」超过 ${MAX_INLINE_IMAGE_BYTES / 1024 / 1024} MB`,
      )
    }
    total += info.size
    if (total > MAX_INLINE_TOTAL_BYTES) {
      throw new Error(
        `内嵌图片总大小超过 ${MAX_INLINE_TOTAL_BYTES / 1024 / 1024} MB`,
      )
    }
    const contentSha256 = await sha256RegularFile(absolute)
    result.push({
      path: absolute,
      name: safeFilename(raw['name'], absolute),
      size: info.size,
      contentType,
      cid,
      ...(contentSha256 ? { contentSha256 } : {}),
    })
  }
  return result
}

function safeFilename(value: unknown, path: string): string {
  const candidate =
    typeof value === 'string' && value.trim() ? value.trim() : basename(path)
  const cleaned = basename(candidate)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\]/g, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment'
  if (cleaned.length <= MAX_FILENAME_LENGTH) return cleaned
  // 超长时保留扩展名，避免接收端无法识别类型。
  const dot = cleaned.lastIndexOf('.')
  if (dot > 0 && cleaned.length - dot <= 16) {
    const ext = cleaned.slice(dot)
    return cleaned.slice(0, MAX_FILENAME_LENGTH - ext.length) + ext
  }
  return cleaned.slice(0, MAX_FILENAME_LENGTH)
}

function inside(root: string, file: string): boolean {
  const base = resolve(root)
  const target = resolve(file)
  return target === base || target.startsWith(base + sep)
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

// ─── MIME 构建与投递 ─────────────────────────────────────────────────

function buildMailOptions(
  account: MailAccount,
  send: NormalizedSend,
): SendMailOptions {
  const from = {
    name: account.displayName || account.label || account.email,
    address: account.email,
  }
  const options: SendMailOptions = {
    from,
    to: send.to.map(toAddress),
    text: send.text,
  }
  if (send.cc.length > 0) options.cc = send.cc.map(toAddress)
  // Bcc 不写入消息头：stream transport 生成的 raw 会保留 Bcc，直接投递
  // 会泄露密送地址。密送收件人只放进单独的 SMTP envelope（envelopeOf）。
  if (send.subject) options.subject = send.subject
  if (send.html !== undefined) options.html = send.html
  if (send.attachments.length > 0 || send.inlineImages.length > 0) {
    options.attachments = [
      ...send.attachments.map((item) => ({
        filename: item.name,
        path: item.path,
      })),
      ...send.inlineImages.map((item) => ({
        filename: item.name,
        path: item.path,
        cid: item.cid,
        contentDisposition: 'inline' as const,
        ...(item.contentType ? { contentType: item.contentType } : {}),
      })),
    ]
  }
  if (send.inReplyTo) options.inReplyTo = send.inReplyTo
  if (send.references.length > 0) options.references = send.references
  return options
}

function toAddress(address: EmailAddress): { name?: string; address: string } {
  return {
    ...(address.name ? { name: address.name } : {}),
    address: address.addr,
  }
}

/** 用 stream transport 生成唯一一份 raw 消息；附件会被读取一次。 */
async function buildRaw(options: SendMailOptions): Promise<Buffer> {
  const builder = createTransport({ streamTransport: true, buffer: true })
  try {
    const built = await builder.sendMail(options)
    const message = built.message
    if (Buffer.isBuffer(message)) {
      if (message.length === 0) throw new Error('生成的邮件内容为空')
      return message
    }
    const chunks: Buffer[] = []
    for await (const chunk of message) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const raw = Buffer.concat(chunks)
    if (raw.length === 0) throw new Error('生成的邮件内容为空')
    return raw
  } finally {
    builder.close()
  }
}

function envelopeOf(
  account: MailAccount,
  send: NormalizedSend,
): { from: string; to: string[] } {
  const seen = new Set<string>()
  const to: string[] = []
  for (const address of [...send.to, ...send.cc, ...send.bcc]) {
    const key = address.addr.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    to.push(address.addr)
  }
  return { from: account.email, to }
}

/**
 * 创建 SMTP transporter；发信与账号“测试连接”共用同一组连接、TLS 与
 * 超时配置，保证测试通过后实际发信走的是同样的链路。
 */
export function createSmtpTransport(
  smtp: NonNullable<MailAccount['smtp']>,
  password: string,
) {
  return createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    // 非隐式 TLS 时必须 STARTTLS；不接受明文投递。
    requireTLS: !smtp.secure,
    auth: { user: smtp.login, pass: password },
    tls: { minVersion: 'TLSv1.2' },
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    disableUrlAccess: true,
  })
}

type SmtpDiagnosticError = Error & {
  code?: string
  responseCode?: number
  timeoutType?: string
}

/** 给 SMTP 错误补上目标服务器，并保留错误码供页面给出排查建议。 */
function smtpFailure(
  error: unknown,
  smtp: NonNullable<MailAccount['smtp']>,
  password: string,
): SmtpDiagnosticError {
  const source =
    error instanceof Error ? error : new Error(String(error ?? '未知错误'))
  let message = source.message || '未知错误'
  // 服务端偶尔会把登录名/密码片段带回错误文本，日志与页面都不能出现密码。
  if (password && password.length >= 4) {
    message = message.split(password).join('***')
  }
  const wrapped = new Error(
    `连接 SMTP 服务器 ${smtp.host}:${smtp.port} 失败：${message}`,
  ) as SmtpDiagnosticError
  const raw = error as Record<string, unknown> | null
  if (raw && typeof raw === 'object') {
    if (typeof raw['code'] === 'string') wrapped.code = raw['code']
    if (typeof raw['responseCode'] === 'number') {
      wrapped.responseCode = raw['responseCode']
    }
    if (typeof raw['timeoutType'] === 'string') {
      wrapped.timeoutType = raw['timeoutType']
    }
  }
  return wrapped
}

async function deliverSmtp(
  delivery: SmtpDelivery,
): Promise<string | undefined> {
  const { smtp, account, raw, envelope } = delivery
  const transport = createSmtpTransport(smtp, delivery.password)
  try {
    const info = await transport.sendMail({
      envelope: { from: envelope.from || account.email, to: envelope.to },
      raw,
    })
    const messageId = (info as { messageId?: unknown }).messageId
    return typeof messageId === 'string' && messageId ? messageId : undefined
  } catch (error) {
    throw smtpFailure(error, smtp, delivery.password)
  } finally {
    transport.close()
  }
}

async function appendSentCopy(
  deps: SendDeps,
  account: MailAccount,
  normalized: NormalizedSend,
  raw: Buffer,
  messageId: string | undefined,
): Promise<Omit<MailSendResult, 'sent' | 'messageId'>> {
  let connection: ImapConnection | null
  try {
    connection = await deps.connection(account.id)
  } catch (error) {
    deps.log(`发信后取 IMAP 连接失败：${describeError(error)}`)
    connection = null
  }
  if (!connection) {
    return { appended: false, warning: 'IMAP 连接不可用，未保存已发送副本' }
  }

  let folder: string | null = null
  try {
    folder = await resolveSentFolder(connection, normalized.sentFolder)
  } catch (error) {
    deps.log(`探测已发送文件夹失败：${describeError(error)}`)
    return {
      appended: false,
      warning: `未找到已发送文件夹，未保存副本：${describeError(error)}`,
    }
  }
  if (!folder) {
    return { appended: false, warning: '未找到已发送文件夹，未保存副本' }
  }

  let appendedUid: number | undefined
  try {
    const result = await connection.run((client) =>
      client.append(folder, raw, ['\\Seen']),
    )
    if (result === false) {
      return { appended: false, warning: '服务器拒绝保存已发送副本' }
    }
    if (result && typeof result === 'object') {
      const uid = (result as { uid?: unknown }).uid
      if (typeof uid === 'number' && Number.isInteger(uid) && uid > 0) {
        appendedUid = uid
      }
    }
  } catch (error) {
    deps.log(`保存已发送副本失败：${describeError(error)}`)
    return {
      appended: false,
      folder,
      warning: `已发送副本保存失败：${describeError(error)}`,
    }
  }

  // 副本已写入服务器；同步失败不影响发送结果，下次轮询会补上。
  try {
    await deps.sync(account.id, folder)
  } catch (error) {
    deps.log(`已发送副本同步失败：${describeError(error)}`)
  }
  // 同步后目标资源行才存在；记录失败只记日志，不影响发送结果。
  try {
    await recordSentResourceHashes(
      deps,
      account.id,
      folder,
      appendedUid,
      messageId,
      normalized,
    )
  } catch (error) {
    deps.log(`已发送资源内容哈希记录失败：${describeError(error)}`)
  }
  return { appended: true, folder }
}

/** 去掉 Message-ID 两侧的尖括号并统一大小写，便于跨 header 匹配。 */
function normalizeMessageIdForMatch(
  value: string | undefined,
): string | undefined {
  const trimmed = (value ?? '').trim().replace(/^<+|>+$/g, '').trim()
  return trimmed ? trimmed.toLowerCase() : undefined
}

/**
 * 把外发附件/内嵌图的内容 SHA-256 写入已发送副本对应的 message_resources
 * 行（不写 saved_path）。优先用 APPEND 返回的 UID，其次按 Message-ID 定位；
 * 匹配不到时跳过并记录日志。
 */
async function recordSentResourceHashes(
  deps: SendDeps,
  accountId: string,
  folder: string,
  appendedUid: number | undefined,
  messageId: string | undefined,
  normalized: NormalizedSend,
): Promise<void> {
  const store = deps.store
  if (!store) return
  const hasHashes =
    normalized.attachments.some((item) => item.contentSha256) ||
    normalized.inlineImages.some((item) => item.contentSha256)
  if (!hasHashes) return

  const targetRef = await findSentMessageRef(
    store,
    accountId,
    folder,
    appendedUid,
    messageId,
  )
  if (!targetRef) {
    deps.log(
      `已发送副本已同步但未找到对应邮件，跳过资源内容哈希记录：${folder}` +
        (appendedUid ? ` UID ${appendedUid}` : ''),
    )
    return
  }
  const rows = await store.listResources(targetRef)
  const updates = matchSentResourceHashes(rows, normalized)
  if (updates.length === 0) return
  await store.upsertResources(targetRef, updates)
}

async function findSentMessageRef(
  store: MailStore,
  accountId: string,
  folder: string,
  appendedUid: number | undefined,
  messageId: string | undefined,
): Promise<MailRef | null> {
  if (appendedUid !== undefined) {
    const ref: MailRef = { accountId, folder, uid: appendedUid }
    if (await store.getMessage(ref)) return ref
  }
  const wanted = normalizeMessageIdForMatch(messageId)
  if (!wanted) return null
  const rows = await store.listMessages(accountId, folder)
  const matched = rows
    .filter(
      (row) => normalizeMessageIdForMatch(row.messageId) === wanted,
    )
    .sort((a, b) => b.date - a.date || b.uid - a.uid)[0]
  return matched
    ? { accountId: matched.accountId, folder: matched.folder, uid: matched.uid }
    : null
}

function matchSentResourceHashes(
  rows: MessageResourceRow[],
  normalized: NormalizedSend,
): MessageResourceInput[] {
  const updates: MessageResourceInput[] = []
  const used = new Set<string>()
  // 内嵌图按 cid 生成的稳定键匹配；大小写/尖括号差异由 inlineResourceKey 归一。
  for (const image of normalized.inlineImages) {
    if (!image.contentSha256) continue
    const key = inlineResourceKey(image.cid)
    const row = rows.find(
      (candidate) =>
        candidate.kind === 'inline' &&
        !used.has(candidate.resourceKey) &&
        (candidate.resourceKey === key ||
          (candidate.contentId !== undefined &&
            inlineResourceKey(candidate.contentId) === key)),
    )
    if (!row) continue
    used.add(row.resourceKey)
    updates.push({
      resourceKey: row.resourceKey,
      kind: row.kind,
      contentSha256: image.contentSha256,
    })
  }
  // 普通附件优先按名称+大小匹配，其次名称，最后按顺序兜底。
  const attachmentRows = rows.filter(
    (row) => row.kind === 'attachment' && !used.has(row.resourceKey),
  )
  const pick = (
    predicate: (row: MessageResourceRow) => boolean,
  ): MessageResourceRow | undefined => {
    const found = attachmentRows.find(
      (row) => !used.has(row.resourceKey) && predicate(row),
    )
    if (found) used.add(found.resourceKey)
    return found
  }
  for (const attachment of normalized.attachments) {
    const row =
      pick(
        (candidate) =>
          candidate.filename === attachment.name &&
          candidate.size === attachment.size,
      ) ??
      pick((candidate) => candidate.filename === attachment.name) ??
      pick(() => true)
    if (!row || !attachment.contentSha256) continue
    updates.push({
      resourceKey: row.resourceKey,
      kind: row.kind,
      contentSha256: attachment.contentSha256,
    })
  }
  return updates
}

async function resolveSentFolder(
  connection: ImapConnection,
  override: string | undefined,
): Promise<string | null> {
  if (override) return override
  const entries = await connection.run((client) => client.list())
  return pickSentFolder(entries)
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}
