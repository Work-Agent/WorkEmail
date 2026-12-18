// ─── 插件内共享 DTO（逻辑层 / 页面共用，纯数据） ────────────────────

export interface EmailAddress {
  name?: string
  addr: string
}

export interface AttachmentMeta {
  /** MIME part id，如 "2"、"3.1"。 */
  part: string
  filename: string
  contentType: string
  /** BODYSTRUCTURE 报告的大小（编码后）。 */
  size: number
  /** transfer-encoding；内嵌图片按 part 取回后需要它解码。 */
  encoding?: string
  disposition: 'attachment' | 'inline'
  contentId?: string
  /** inline 图片不计入 hasAttachment。 */
  isInline: boolean
}

export interface BodyPartRef {
  part: string
  type: 'text/plain' | 'text/html'
  charset: string
  encoding: string
  size: number
}

export interface MessageSummary {
  uid: number
  uidValidity: number
  messageId: string
  inReplyTo?: string
  references?: string[]
  subject: string
  from: EmailAddress[]
  to: EmailAddress[]
  cc: EmailAddress[]
  /** epoch ms */
  date: number
  size: number
  flags: string[]
  hasAttachment: boolean
  attachments: AttachmentMeta[]
  bodyParts: BodyPartRef[]
  /** 根节点是非 multipart 叶子：正文 FETCH 用 TEXT。 */
  singlePart?: boolean
  bodyCached: boolean
  bodyBytes: number
  /** ENVELOPE/size/BODYSTRUCTURE 归一化后的 hash，不读正文/附件。 */
  contentHash: string
  modseq?: number
  snippet?: string
  updatedAt: number
}

export interface EmailInlineImage {
  /** 去掉 <> 的 Content-ID。 */
  contentId: string
  contentType: string
  /** 解码后字节数。 */
  size: number
  alt?: string
  dataUrl: string
}

/**
 * 正文先返回时已选出、尚未拉取的内嵌图片。
 * 详情页据此逐张加载，缓存据此在下次打开时继续加载。
 */
export interface PendingInlineImage {
  contentId: string
  /** MIME part id，如 "2"、"3.1"。 */
  part: string
  contentType: string
  /** transfer-encoding；取回原始 part 后按它解码。 */
  encoding: string
  /** BODYSTRUCTURE 报告大小（编码后）。 */
  reportedSize: number
  alt?: string
}

/** 用户点击正文占位后按需加载的单张内嵌图。 */
export interface LoadedInlineImage {
  contentId: string
  contentType: string
  /** 解码后字节数。 */
  size: number
  dataUrl: string
  /** 是否已写回正文缓存；失败时仍可显示，但重开邮件需要重新加载。 */
  cached: boolean
}

/** 远程图片缓存读取结果；dataUrl 由缓存目录里的原始字节重建。 */
export interface CachedRemoteImage {
  url: string
  contentType: string
  /** 图片原始字节数。 */
  size: number
  dataUrl: string
  fetchedAt: number
}

/** 写入远程图片缓存所需的最小字段；与安全下载器结果兼容。 */
export interface RemoteImageCacheInput {
  url: string
  contentType: string
  size: number
  dataUrl: string
}

export type InlineImageSkipReason =
  /** 单张超过上限。 */
  | 'over_budget'
  /** 本封内嵌图总量超出预算；单张并不大。 */
  | 'over_total'
  | 'unsafe_type'
  | 'pixel_bomb'
  | 'missing'
  | 'fetch_failed'

export interface EmailInlineImageSkipped {
  contentId: string
  /** 仅 over_budget / over_total 条目提供；供预览/保存与点击加载。 */
  part?: string
  contentType: string
  /** 报告大小；实际取回超限时取实际字节与报告值的较大者。 */
  size: number
  alt?: string
  reason: InlineImageSkipReason
}

/** 正文缓存与 transport payload 的正文部分。 */
export interface EmailBody {
  text: string
  html?: string
  inlineImages?: EmailInlineImage[]
  inlineImagesPending?: PendingInlineImage[]
  inlineImagesSkipped?: EmailInlineImageSkipped[]
  textTruncated: boolean
  htmlTruncated: boolean
  htmlOmitted?: 'too_large' | 'offline'
  inlineImagesOmitted?: boolean
}

export interface MailHeader {
  messageId: string
  inReplyTo?: string
  references?: string[]
  subject: string
  from: EmailAddress[]
  to: EmailAddress[]
  cc: EmailAddress[]
  /** epoch ms */
  date: number
}

/** transport 交给 codec 的 payload（application/vnd.workstudio.email-body+json）。 */
export interface EmailBodyPayload {
  schema: 1
  accountId: string
  folder: string
  uid: number
  uidValidity: number
  header: MailHeader
  body: EmailBody
  /** 读取时的 IMAP flags（详情页据此显示已读/星标状态）。 */
  flags?: string[]
  /** 仅元数据，无普通附件字节。 */
  attachments: AttachmentMeta[]
}

/** codec decoded.doc 的投影；不含 dataUrl / base64。 */
export interface EmailDoc {
  ref: string
  header: MailHeader
  /** 读取时的 IMAP flags；详情页动作按钮的初始状态。 */
  flags: string[]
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
  inlineImagesOmitted: boolean
  attachments: AttachmentMeta[]
  remoteImages: RemoteImage[]
  truncated: boolean
}

export interface RemoteImage {
  /** 原始 http(s) 地址；不预加载。 */
  src: string
  alt?: string
}

/**
 * 正文里的超大附件条目（目前只识别阿里企业邮的 __aliyun__bigattach 块）。
 *
 * 文件存在服务商网盘，不在 IMAP 附件结构里。阿里企业邮的下载页
 * 会把真实文件流地址放进页面脚本，插件按该地址流式下载；链接带
 * 有效期，失效时只能由用户在网页端重新获取。
 */
export interface LargeAttachment {
  filename: string
  /** 正文原文里的展示大小，如 "7KB"；解析不到时缺省。 */
  sizeLabel?: string
  /** 服务商下载页面地址。 */
  url: string
}

/** 超大附件下载结果；ref 是落盘后的 file:// 地址，可直接交给 read。 */
export interface FetchedLargeAttachment {
  /** 在正文超大附件列表中的序号，从 0 开始。 */
  index: number
  name: string
  size: number
  contentType: string
  ref: string
}

export interface FetchLargeAttachmentsResult {
  attachments: FetchedLargeAttachment[]
}

export interface MailAccount {
  id: string
  label: string
  email: string
  displayName?: string
  imap: {
    host: string
    port: number
    secure: boolean
    starttls: boolean
    login: string
  }
  smtp?: {
    host: string
    port: number
    secure: boolean
    starttls: boolean
    login: string
    /**
     * 是否启用发信；缺省 true（兼容旧配置）。
     * 关闭后配置与密码仍保留，只是不能发信。
     */
    enabled?: boolean
  }
  enabled: boolean
  sync?: {
    /** 自动轮询间隔（分钟）；NEVER_POLL 表示不轮询，缺省 10。 */
    intervalMinutes?: number
    /** 是否保持 INBOX IDLE 实时监听；缺省 true。 */
    idle?: boolean
  }
}

/** 账号是否启用了 SMTP 发信；旧配置没有 enabled 字段时视为启用。 */
export function isSmtpEnabled(
  account: Pick<MailAccount, 'smtp'>,
): account is Pick<MailAccount, 'smtp'> & {
  smtp: NonNullable<MailAccount['smtp']>
} {
  return Boolean(account.smtp) && account.smtp?.enabled !== false
}

/** 连接测试单项（IMAP 或 SMTP）的结果。 */
export interface ConnectionTestResult {
  status: 'ok' | 'failed' | 'skipped'
  /** 失败时的原始错误信息；skipped 时为跳过测试的原因。 */
  message?: string
  /** 可能是哪里配错了，以及对应的排查建议。 */
  hints?: string[]
}

/** 账号连接测试结果：IMAP 与 SMTP 分别给出结论。 */
export interface AccountTestResult {
  ok: boolean
  imap: ConnectionTestResult
  smtp: ConnectionTestResult
}

/** 自动轮询间隔可选值（分钟）；账号设置下拉与逻辑层校验共用。 */
export const POLL_INTERVAL_MINUTES = [5, 10, 30, 60] as const

/** intervalMinutes 取该值表示永不轮询；IDLE 与手动同步不受影响。 */
export const NEVER_POLL = 0

/** 旧配置没有 intervalMinutes 时的默认轮询间隔（分钟）。 */
export const DEFAULT_POLL_INTERVAL_MINUTES = 10

/** 附件下载目录在插件设置里的键；空串表示使用默认目录。 */
export const ATTACHMENT_DIR_KEY = 'attachmentDir'

/** 未设置附件下载目录时，当前工作区根目录下的默认目录名。 */
export const DEFAULT_ATTACHMENT_DIR = 'emailAttachment'

export type PollIntervalMinutes =
  | (typeof POLL_INTERVAL_MINUTES)[number]
  | typeof NEVER_POLL

/** 正文缓存文件 bodies/<uid>.json；schema 2 修正 cid 属性提取。 */
export interface CachedBody {
  /** 运行时 schema；磁盘 body.json 为 3（内嵌图拆到独立 .bin，read 时补回）。 */
  schema: 3
  uidValidity: number
  text: string
  html?: string
  inlineImages?: EmailInlineImage[]
  /** 正文已先缓存、但图片尚未拉完；存在时完整读取需要先补齐。 */
  inlineImagesPending?: PendingInlineImage[]
  inlineImagesSkipped?: EmailInlineImageSkipped[]
  textTruncated: boolean
  htmlTruncated: boolean
  /** HTML 被省略的原因；缓存命中时仍需让页面显示降级提示。 */
  htmlOmitted?: 'too_large' | 'offline'
  inlineImagesOmitted?: boolean
  fetchedAt: number
}

/** 文件夹索引 index.json。 */
export interface FolderIndex {
  version: 1
  uidValidity: number
  uidNext: number
  lastSyncAt: number
  messages: MessageSummary[]
}

/** 手动同步正文的范围：当前文件夹最近 50/200 封或全部本地邮件。 */
export type BodySyncScope = 'recent50' | 'recent200' | 'all'

/** 各范围的待同步计数（只统计尚未缓存正文的邮件）。 */
export interface BodySyncPlan {
  recent50: number
  recent200: number
  all: number
}

/** 正文缓存按账号的占用；只含大小与封数，不含路径。 */
export interface BodyCacheAccountUsage {
  accountId: string
  label: string
  bytes: number
  files: number
}

/** 正文缓存统计：账号明细 + 全量总计。 */
export interface BodyCacheStats {
  totalBytes: number
  totalFiles: number
  accounts: BodyCacheAccountUsage[]
}

/** 清理正文缓存的结果。 */
export interface BodyCacheClearResult {
  removedBytes: number
  removedFiles: number
  /** 重置为未缓存的消息数；下次正文同步会重新下载它们。 */
  clearedMessages: number
}

/** 手动正文同步的进度事件与状态快照。 */
export interface BodySyncProgress {
  type: 'running' | 'cancelling' | 'done' | 'cancelled' | 'error'
  taskId: number
  /** 递增序号；页面用它合并 mail.state 快照与实时事件。 */
  seq: number
  accountId: string
  folder: string
  scope: BodySyncScope
  done: number
  total: number
  failed: number
  error?: string
}
