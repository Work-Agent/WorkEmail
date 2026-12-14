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
  ): Promise<void>

  listLargeAttachmentSaves(ref: MailRef): Promise<LargeAttachmentSaveRow[]>
  setLargeAttachmentSaved(input: {
    ref: MailRef
    itemId: string
    filename: string
    size: number
    savedPath: string
  }): Promise<void>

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
