// ─── 邮件存储接口（P1：SQLite 主存储） ──────────────────────────────
//
// 逻辑层唯一数据入口：账号镜像、文件夹状态、envelope 行、附件元数据、
// 检索与计数。正文缓存文件由 BodyCache 管理，DB 只记 body_cached/body_bytes。
//
// 与架构 §5.5 的方法表相比只增不改：补了同步读取路径（getFolder/
// listFolders/listMessages）、事务写入口 applyFolderSync 与账号/文件夹清理。

import type {
  AttachmentMeta,
  BodyPartRef,
  EmailAddress,
  MailAccount,
  MessageSummary,
} from '../../shared/types'

export interface MailRef {
  accountId: string
  folder: string
  uid: number
}

/** 列表游标：按 (date DESC, uid DESC) 翻页。 */
export interface Cursor {
  date: number
  uid: number
}

export interface Page<T> {
  items: T[]
  nextCursor?: Cursor
  /** 可选总数；P1 不默认计算，避免每次翻页多一次 COUNT。 */
  total?: number
}

export interface MailQuery {
  accountIds?: string[]
  folders?: string[]
  /** 跨主题/正文/附件文件名（FTS5）。 */
  text?: string
  /** 发件人姓名与地址；与 text 是 AND 关系。 */
  from?: string
  subject?: string
  /** epoch ms */
  since?: number
  before?: number
  unreadOnly?: boolean
  hasAttachments?: boolean
  limit?: number
  cursor?: Cursor
}

/** 列表投影：只含摘要，不含正文全文、附件内容与本地路径。 */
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

export interface FolderState {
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

/**
 * messages 表的一行（含该行附件的聚合）。
 * 与 P0 MessageSummary 保持结构兼容：`from` 仍是地址数组；列表投影
 * `MailSummary` 才收敛为单地址。详情/同步链路不用两套模型。
 */
export interface MessageRow extends Omit<MessageSummary, 'from'> {
  from: EmailAddress[]
  accountId: string
  folder: string
  /** flags 的冗余投影，列表与计数直接用。 */
  unread: boolean
  /** 服务器 INTERNALDATE；date 缺失时的兜底。 */
  internalDate?: number
  /** 正文首次拉取后写入的纯文本；单封截断。 */
  bodyText?: string
  bcc?: EmailAddress[]
  deletedAt?: number
  /** 非 inline 附件数量；hasAttachment 的冗余统计。 */
  attachmentCount?: number
}

export interface AttachmentRow extends AttachmentMeta {
  savedPath?: string
  savedAt?: number
}

/** 统一资源类型：普通附件、正文内嵌图、远程图、超大附件。 */
export type MessageResourceKind = 'attachment' | 'inline' | 'remote' | 'large'
/** 本地缓存状态：none 未缓存、cached 已落盘、failed 尝试失败。 */
export type ResourceCacheState = 'none' | 'cached' | 'failed'

/**
 * message_resources 表的一行。resource_key 是稳定身份，part 只用于
 * IMAP FETCH 定位；缓存/保存路径等瞬态字段随同步与加载更新。
 */
export interface MessageResourceRow {
  accountId: string
  folder: string
  uid: number
  resourceKey: string
  kind: MessageResourceKind
  part?: string
  filename?: string
  contentType?: string
  size?: number
  contentId?: string
  disposition?: string
  encoding?: string
  url?: string
  itemId?: string
  cachePath?: string
  cacheState: ResourceCacheState
  uidValidity?: number
  fetchedAt?: number
  lastError?: string
  savedPath?: string
  savedAt?: number
  /** 保存/发送时落盘文件字节的 SHA-256（小写十六进制）。 */
  contentSha256?: string
  createdAt: number
  updatedAt: number
}

/**
 * 资源局部更新输入：未提供的字段（undefined）保持原值，null 显式清空。
 * 同步/迁移写入元数据时不会覆盖已有的保存路径与缓存状态。
 */
export interface MessageResourceInput {
  resourceKey: string
  kind: MessageResourceKind
  part?: string | null
  filename?: string | null
  contentType?: string | null
  size?: number | null
  contentId?: string | null
  disposition?: string | null
  encoding?: string | null
  url?: string | null
  itemId?: string | null
  cachePath?: string | null
  cacheState?: ResourceCacheState
  uidValidity?: number | null
  fetchedAt?: number | null
  lastError?: string | null
  savedPath?: string | null
  savedAt?: number | null
  contentSha256?: string | null
}

/**
 * 超大附件保存记录：正文里的条目没有 MIME part，用下载页 URL 的
 * item_id 作为稳定身份；记录随所属邮件级联清理。
 */
export interface LargeAttachmentSaveRow {
  accountId: string
  folder: string
  uid: number
  itemId: string
  filename: string
  size: number
  savedPath: string
  savedAt: number
}

/** 同步一批消息：同一事务内完成 folder 状态、消息、附件与计数更新。 */
export interface FolderSyncBatch {
  accountId: string
  folder: string
  uidValidity: number
  uidNext: number
  lastSyncAt: number
  highestModseq?: number
  messages: MessageRow[]
  /** 服务器已不存在的 UID（P1 批次 5 启用；批次 2 传空数组）。 */
  removedUids: number[]
}

export interface StoreStats {
  accounts: number
  folders: number
  messages: number
  unread: number
  attachments: number
  bodyBytes: number
  databaseBytes: number
  bodyCacheBytes: number
}

export interface MailStore {
  init(): Promise<void>
  close(): Promise<void>

  /** 启动时把 settings.accounts 镜像进 DB；权威仍是 settings.json。 */
  syncAccounts(accounts: MailAccount[]): Promise<void>

  upsertFolder(state: FolderState): Promise<void>
  getFolder(accountId: string, folder: string): Promise<FolderState | null>
  listFolders(accountId: string): Promise<FolderState[]>

  /**
   * 用服务器 STATUS 校准文件夹计数（全量未读/总数）。
   * 只改计数，不动同步游标与本地消息；本地增删后计数会漂移，
   * 下次同步或刷新文件夹时由服务器值纠正。
   */
  setFolderCounts(
    accountId: string,
    folder: string,
    counts: { totalCount: number; unreadCount: number },
  ): Promise<void>

  /**
   * 同步唯一写入口：folder 状态 + 消息批 + 附件元数据 + removedUids
   * 清理 + total/unread 计数在同一个事务内完成。
   */
  applyFolderSync(batch: FolderSyncBatch): Promise<void>

  /** 单行结构更新（transport 重新取 BODYSTRUCTURE 后落库）。 */
  upsertMessages(rows: MessageRow[]): Promise<void>

  updateFlags(ref: MailRef, flags: string[], modseq?: number): Promise<void>
  /**
   * 按服务器复查得到的未读 UID 集合批量校准文件夹已读状态：
   * 集合内的有效行置未读、其余有效行置已读；只改 \Seen 位并保留其他
   * flags。不改文件夹计数（未读数以服务器 SEARCH 结果为准，由调用方
   * 写入）。返回实际改动的行数。
   */
  syncReadState(
    accountId: string,
    folder: string,
    unreadUids: number[],
  ): Promise<number>
  getMessage(ref: MailRef): Promise<MessageRow | null>
  /** 删除失败后仍保留 deleted_at 的行；重试删除需要读取。 */
  getDeletedMessage(ref: MailRef): Promise<MessageRow | null>
  /** 同步需要现有行做 contentHash 比较与正文缓存保留。 */
  listMessages(accountId: string, folder: string): Promise<MessageRow[]>
  /** 历史回填按 UID 批量查现有行；只插入本地不存在的 UID。 */
  listMessagesByUids(
    accountId: string,
    folder: string,
    uids: number[],
  ): Promise<MessageRow[]>
  /** 历史回填进度：本地有效行的最小 UID；没有行时返回 null。 */
  minUid(accountId: string, folder: string): Promise<number | null>
  /** 旧缓存正文回填：已缓存但 body_text 为空的行。 */
  listMessagesMissingBodyText(limit: number): Promise<MessageRow[]>
  /**
   * 手动同步正文的候选 UID：先取最近 limit 封（按 date DESC, uid DESC），
   * 再在窗口内过滤未缓存。limit 省略表示全部本地有效邮件。
   */
  listUidsNeedingBody(
    accountId: string,
    folder: string,
    limit?: number,
  ): Promise<number[]>
  /** 三档范围的待同步计数；与 listUidsNeedingBody 使用同一窗口语义。 */
  bodySyncPlan(
    accountId: string,
    folder: string,
  ): Promise<{ recent50: number; recent200: number; all: number }>
  /** 软删行仍要核对服务器状态，确认消失后才能硬删清理。 */
  listDeletedRefs(accountId: string, folder: string): Promise<MailRef[]>

  listFolder(
    accountId: string,
    folder: string,
    cursor?: Cursor,
    limit?: number,
  ): Promise<Page<MailSummary>>
  search(query: MailQuery): Promise<Page<MailSummary>>

  removeMessages(refs: MailRef[], mode: 'soft' | 'expunge'): Promise<void>
  /** UIDVALIDITY 变化：清空该文件夹的消息与正文缓存后以新值重建。 */
  resetFolder(
    accountId: string,
    folder: string,
    uidValidity: number,
  ): Promise<void>
  removeAccount(accountId: string): Promise<void>

  setBodyCache(ref: MailRef, cached: boolean, bytes: number): Promise<void>
  /**
   * 核对正文缓存标记与磁盘文件：标记为已缓存但文件缺失的邮件重置为
   * 未缓存，让「正文同步」重新收录被手动删除的缓存。返回重置的封数。
   * accountId/folder 省略表示覆盖全部范围。
   */
  reconcileBodyCache(accountId?: string, folder?: string): Promise<number>
  /**
   * 正文缓存被手动清理后，把对应消息的缓存标记重置为未缓存，
   * 让「正文同步」重新统计到它们；返回受影响的消息数。
   */
  resetBodyCacheFlags(accountId?: string): Promise<number>
  setBodyText(ref: MailRef, text: string): Promise<void>

  upsertAttachments(ref: MailRef, items: AttachmentRow[]): Promise<void>
  listAttachments(ref: MailRef): Promise<AttachmentRow[]>
  setAttachmentSaved(
    ref: MailRef,
    part: string,
    savedPath: string,
    contentSha256?: string,
  ): Promise<void>

  /** 统一资源查询；可按 kind 过滤（附件元数据、缓存路径、保存记录共用）。 */
  listResources(
    ref: MailRef,
    kind?: MessageResourceKind,
  ): Promise<MessageResourceRow[]>
  /** 统一资源局部 upsert；只更新本次提供的字段，不降级已有缓存/保存状态。 */
  upsertResources(
    ref: MailRef,
    items: MessageResourceInput[],
  ): Promise<void>
  /** 按用户保存路径跨邮件反查资源；按 saved_at 倒序，最新保存在前。 */
  listResourcesBySavedPath(savedPath: string): Promise<MessageResourceRow[]>
  /** 按内容 SHA-256 跨邮件反查资源；按 saved_at 倒序，最新保存在前。 */
  listResourcesByContentHash(contentSha256: string): Promise<MessageResourceRow[]>

  listLargeAttachmentSaves(ref: MailRef): Promise<LargeAttachmentSaveRow[]>
  setLargeAttachmentSaved(input: {
    ref: MailRef
    itemId: string
    filename: string
    size: number
    savedPath: string
    contentSha256?: string
  }): Promise<void>
  /**
   * 邮件移动到新位置（folder/uid 由服务端重排）：迁移 messages 行、
   * message_resources 行（含缓存路径与 uid_validity）和 FTS，保留保存路径、
   * 内容哈希与缓存状态；清除软删标记。
   */
  migrateMessage(fromRef: MailRef, toRef: MailRef, uidValidity: number): Promise<void>

  stats(): Promise<StoreStats>
}

export const DEFAULT_QUERY_LIMIT = 20
export const MAX_QUERY_LIMIT = 500

/** 分页上限：AI 默认 20，UI 可放宽，统一封顶 500。 */
export function clampLimit(
  value: number | undefined,
  fallback = DEFAULT_QUERY_LIMIT,
): number {
  const parsed =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.trunc(value)
      : fallback
  if (parsed <= 0) return fallback
  return Math.min(parsed, MAX_QUERY_LIMIT)
}

/** snippet：压空白后截断（与 P0 一致，200 字）。 */
export function snippetOf(text: string, limit = 200): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact
}
