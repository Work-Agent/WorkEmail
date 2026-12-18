// ─── 页面共享类型 ───────────────────────────────────────────────────
//
// 主界面与详情页共用；与 Page API 返回值保持一致。
// 页面不接触凭证、正文缓存路径或附件字节。

import type {
  AccountTestResult,
  BodyCacheAccountUsage,
  BodyCacheClearResult,
  BodyCacheStats,
  BodySyncPlan,
  BodySyncProgress,
  BodySyncScope,
  ConnectionTestResult,
  EmailAddress,
  EmailInlineImageSkipped,
  FetchLargeAttachmentsResult,
  FetchedLargeAttachment,
  LargeAttachment,
  MailHeader,
  PendingInlineImage,
  RemoteImage,
} from '../../shared/types'

export type {
  AccountTestResult,
  BodyCacheAccountUsage,
  BodyCacheClearResult,
  BodyCacheStats,
  BodySyncPlan,
  BodySyncProgress,
  BodySyncScope,
  ConnectionTestResult,
  FetchLargeAttachmentsResult,
  FetchedLargeAttachment,
  LargeAttachment,
}

export { isSmtpEnabled } from '../../shared/types'

export interface AccountInfo {
  id: string
  label: string
  email: string
  displayName?: string
  imap: MailAccountEndpoint
  smtp?: MailAccountEndpoint & {
    /** 是否启用发信；缺省 true。关闭后配置仍保留，只是不能发信。 */
    enabled?: boolean
  }
  enabled: boolean
  /** intervalMinutes 为 0 表示永不轮询；idle 缺省为开启。 */
  sync?: { intervalMinutes?: number; idle?: boolean }
  hasPassword: boolean
  hasSmtpPassword: boolean
}

export interface MailAccountEndpoint {
  host: string
  port: number
  secure: boolean
  starttls: boolean
  login: string
}

export interface FolderInfo {
  accountId: string
  name: string
  delimiter?: string
  /** RFC 6154 SPECIAL-USE 标志，如 `\Sent`、`\Drafts`；服务器未提供时为空。 */
  specialUse?: string
  uidValidity: number
  uidNext: number
  highestModseq?: number
  lastSyncAt?: number
  totalCount: number
  unreadCount: number
}

export interface MailState {
  accounts: AccountInfo[]
  folders: Record<string, FolderInfo[]>
  syncing: string[]
  syncIntervalMs: number
  /** 进行中的手动正文同步；页面重开时恢复进度。 */
  bodySync: BodySyncProgress[]
  /** 最近一次正文进度事件序号；用于丢弃过期的 state 快照。 */
  bodySyncSeq: number
}

export interface MailSummary {
  ref: string
  accountId: string
  folder: string
  uid: number
  subject: string
  from: EmailAddress
  /** 收件人；已发送/草稿列表用它代替发件人展示。 */
  to: EmailAddress[]
  date: number
  unread: boolean
  flagged: boolean
  hasAttachment: boolean
  snippet?: string
}

export interface MailPage {
  items: MailSummary[]
  nextCursor?: { date: number; uid: number }
  total?: number
}

/** mail.sync 的单账号结果；refs 只含账号/文件夹/UID。 */
export interface SyncOutcome {
  accountId: string
  folder: string
  added: number
  total: number
  rebuilt: boolean
  error?: string
  refs: Array<{ accountId: string; folder: string; uid: number }>
}

export interface AttachmentMeta {
  part: string
  filename: string
  contentType: string
  size: number
  isInline: boolean
  contentId?: string
}

/** 助手发起的回复请求；正文由详情页填入回复浮窗。 */
export interface ReplyRequestView {
  id: string
  ref: string
  mode: 'reply' | 'replyAll'
  bodyText?: string
  bodyHtml?: string
}

export interface MailMessageMeta {
  ref: string
  accountId: string
  folder: string
  uid: number
  messageId: string
  inReplyTo?: string
  references: string[]
  subject: string
  from: EmailAddress[]
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  date: number
  flags: string[]
  unread: boolean
  flagged: boolean
  hasAttachment: boolean
  attachments: AttachmentMeta[]
}

/** mail.body 的返回值；与详情页 EmailDetailData 同形，去掉 readOnly。 */
export interface MailBodyView {
  ref: string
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
  /** 正文先返回时尚未拉取的内嵌图；详情页会继续逐张加载。 */
  inlineImagesPending?: PendingInlineImage[]
  inlineImagesOmitted: boolean
  attachments: AttachmentMeta[]
  remoteImages: RemoteImage[]
  /** 正文剥离出来的超大附件；旧返回值可能没有这个字段。 */
  largeAttachments?: LargeAttachment[]
  truncated: boolean
}

export interface ContactRow {
  id: string
  accountId?: string
  name?: string
  email: string
  org?: string
  note?: string
  lastUsedAt?: number
  useCount: number
  createdAt: number
  updatedAt: number
}

export interface DraftAttachment {
  /** 逻辑层文件 token；页面不持有绝对路径。 */
  token: string
  name?: string
  size?: number
}

export interface DraftRow {
  id: string
  accountId: string
  inReplyTo?: string
  references: string[]
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  subject: string
  bodyText?: string
  bodyHtml?: string
  attachments: DraftAttachment[]
  updatedAt: number
}

export interface MailSendResult {
  sent: true
  messageId?: string
  appended: boolean
  folder?: string
  warning?: string
  /** 已发送副本仍在后台保存；页面按成功处理。 */
  copyPending?: boolean
}

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward'

export interface ComposeAttachment {
  /** 宿主导入的 in: token 或插件临时区的 tmp: token。 */
  token: string
  name: string
  size: number
  /** 转发来源；M5 使用，token 为原附件导出的临时文件。 */
  source?: { accountId: string; folder: string; uid: number; part: string }
}

/** 发送时由页面写入临时文件的内嵌图片。 */
export interface ComposeInlineImage {
  token: string
  name: string
  cid: string
  contentType?: string
}

export interface ComposeState {
  mode: ComposeMode
  accountId: string
  to: string
  cc: string
  bcc: string
  subject: string
  /** 编辑器初始 HTML；运行时以编辑器为准。 */
  body: string
  attachments: ComposeAttachment[]
  /** 引用内图片：cid → data URL，仅本端渲染/发送使用，不写入正文。 */
  quoteImages: Record<string, string>
  inReplyTo?: string
  references: string[]
  draftId?: string
  /** 从云端草稿箱打开时的来源邮件引用；发送或再次存云端后清理旧副本。 */
  remoteDraftRef?: string
  /** 每次 open 递增，用于重挂载 ComposePanel 与编辑器。 */
  sessionKey: number
}

export interface SecretsStatus {
  available: boolean
  backend?: string
  reason?: string
}
