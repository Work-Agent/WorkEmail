// ─── 邮件 Page API（页面 → 逻辑层） ─────────────────────────────────
//
// 页面入参一律视为不可信：ref 必须解析成 email:// 并命中本地已同步行；
// accountId 必须命中引擎账号；密码只进不出。所有返回值为纯数据，不含
// 凭证、数据库路径或附件字节。

import type { PluginPageOpenInput } from '@work-studio/sdk'
import { randomBytes, randomUUID } from 'node:crypto'
import type { ImapFlow } from 'imapflow'
import { createWriteStream } from 'node:fs'
import {
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type {
  AccountTestResult,
  AttachmentMeta,
  BodyCacheClearResult,
  BodyCacheStats,
  BodySyncScope,
  EmailAddress,
  EmailBodyPayload,
  EmailInlineImageSkipped,
  LoadedInlineImage,
  MailAccount,
} from '../shared/types'
import { ATTACHMENT_DIR_KEY, isSmtpEnabled } from '../shared/types'
import {
  isTrashFolder,
  isTrashFolderName,
} from '../shared/folders'
import {
  MAX_BODY_HTML_BYTES,
  MAX_INLINE_IMAGE_BYTES,
} from '../shared/limits'
import {
  accountDirName,
  remoteImageCacheRelativePath,
  type BodyCacheLike,
} from './store/body-cache'
import { inlineResourceKey, remoteResourceKey } from './resource-keys'
import type {
  FolderState,
  MailQuery,
  MailRef,
  MailStore,
  MessageResourceInput,
} from './store/store'
import {
  ACCOUNTS_KEY,
  imapSecretKey,
  normalizeSyncConfig,
  smtpSecretKey,
} from './accounts'
import type { AccountSyncOutcome, MailEngine, MailState } from './engine'
import { parseEmailRef, messageRef } from './ref'
import { decodePartBytes } from './mime/body-decode'
import { checkImage } from './mime/image-check'
import {
  IMAGE_EXTENSIONS,
  INLINE_IMAGE_TYPES,
  inlineImageName,
  normalizeContentId,
  normalizeImageType,
} from './mime/inline-image'
import { bodyViewOf } from './body-view'
import { sha256Hex, sha256RegularFile } from './content-hash'
import {
  loadRemoteImage,
  MAX_REMOTE_URL_LENGTH,
  type RemoteImageLoaded,
} from './remote-image'
import { ImapConnection } from './sync/connection'
import { testAccountConnections } from './account-test'
import type {
  ContactInput,
  ContactRow,
  ContactsStore,
  DraftAttachment,
  DraftInput,
  DraftRow,
  DraftsStore,
} from './store/local-store'
import {
  saveDraftToRemote,
  sendMail,
  type DraftRemoteResult,
  type MailSendResult,
  type SendDeliver,
} from './send'
import type { EmailFiles } from './files'

/**
 * 命令静态描述：键是动作名，宿主的命令键是 `<域>.<动作>`。
 * 入参由本文件内部校验，ArgSpec 无法表达数组/对象，所以统一为空。
 */
export const EMAIL_COMMANDS = {
  'mail.state': { summary: '读取账号与同步状态' },
  'mail.list': { summary: '按账号与文件夹列出邮件摘要' },
  'mail.search': { summary: '搜索邮件' },
  'mail.message': { summary: '读取单封元数据' },
  'mail.body': { summary: '读取单封正文视图' },
  'mail.body.fast': { summary: '读取单封正文视图（不等待内嵌图）' },
  'mail.folders': { summary: '从服务器枚举文件夹' },
  'mail.sync': { summary: '同步邮件标题' },
  'mail.loadMore': { summary: '从服务器加载更早的邮件' },
  'mail.bodies.plan': { summary: '统计待同步正文数量' },
  'mail.bodies.sync': { summary: '启动正文同步' },
  'mail.bodies.cancel': { summary: '取消正文同步' },
  'mail.cache.stats': { summary: '统计正文与图片缓存占用' },
  'mail.cache.clear': { summary: '清理正文缓存' },
  'mail.attachmentDir.get': { summary: '读取附件下载目录设置' },
  'mail.attachmentDir.save': { summary: '保存附件下载目录设置' },
  'mail.markRead': { summary: '标记已读/未读' },
  'mail.markAllRead': { summary: '全部标为已读' },
  'mail.markFlagged': { summary: '给邮件加星标或取消星标' },
  'mail.move': { summary: '移动邮件' },
  'mail.delete': { summary: '删除邮件' },
  'mail.attachment.saveTo': { summary: '另存附件' },
  'mail.attachment.saveLargeTo': { summary: '另存超大附件' },
  'mail.attachment.export': { summary: '导出附件到插件临时区' },
  'mail.attachment.preview': { summary: '预览位图附件' },
  'mail.inlineImage.saveTo': { summary: '另存正文内嵌图片' },
  'mail.inlineImages.load': { summary: '按需加载超出预算的内嵌图片' },
  'mail.remoteImage.saveTo': { summary: '另存已加载的远程图片' },
  'mail.tempImage.write': { summary: '写入写信内嵌图片' },
  'mail.tempImage.clear': { summary: '清理写信临时图片' },
  'mail.send': { summary: '发送邮件' },
  'mail.remoteImages.load': { summary: '按需加载远程图片（缓存优先）' },
  'mail.account.save': { summary: '保存邮件账号' },
  'mail.account.remove': { summary: '删除邮件账号' },
  'mail.account.test': { summary: '测试邮件账号连接' },
  'mail.secrets.status': { summary: '读取密钥服务状态' },
  'contacts.list': { summary: '列出联系人' },
  'contacts.search': {
    summary:
      '搜索联系人（只读）：按姓名或邮箱查找邮箱地址；第 4 个位置参数固定传 email://，搜索词用 --text 传，可选 --account 限定账号、--limit 限制数量（默认 20，最多 50）',
  },
  'contacts.save': { summary: '保存联系人' },
  'contacts.delete': { summary: '删除联系人' },
  'contacts.touch': { summary: '更新联系人最近使用时间' },
  'drafts.save': { summary: '保存草稿' },
  // 助手专用：命令行只能传字符串，这里把扁平字段转成草稿输入。
  // 只落本地库、不发送；页面写信仍走 drafts.save。
  'drafts.compose': {
    summary:
      '保存本地邮件草稿（不发送）；account 必填，to/cc/bcc 多个地址用换行分隔（可写实际换行或 \\n，支持 称呼 <地址>，姓名中的逗号不会拆分）；body 为纯文本（text 同义），html 为富文本（支持格式与插图，见技能说明）；inlineImages 为正文图片（file:// 地址，逗号分隔，正文用 <img src="inline:1"> 占位）；attachments 为普通附件（工作区文件，最多 20 个）',
  },
  // 助手回复：不落草稿，打开原邮件详情页并预填带引用的回复浮窗。
  'drafts.reply': {
    summary:
      '在指定邮件详情页打开带引用的回复窗口并预填回复正文（不发送、不保存草稿）；第 4 个位置参数为原邮件引用；mode 为 reply（默认）或 replyAll；body 为纯文本回复（text 同义），html 为富文本回复（同时传时按 html 显示）',
  },
  'drafts.replyRequest': { summary: '取出详情页待处理的助手回复请求' },
  'drafts.saveRemote': { summary: '保存草稿到服务器草稿箱' },
  'drafts.list': { summary: '列出草稿' },
  'drafts.get': { summary: '读取草稿' },
  'drafts.delete': { summary: '删除本地草稿' },
} as const

export type EmailAction = keyof typeof EMAIL_COMMANDS

/** 页面动作实现表；键与 EMAIL_COMMANDS 一一对应。 */
export type EmailPageApi = Record<
  EmailAction,
  (input: unknown) => unknown | Promise<unknown>
>

const MAX_BATCH_REFS = 500
/** 全部标已读的单批 UID 数：控制单条 STORE 命令行长度。 */
const MARK_ALL_READ_BATCH = 500
const MAX_SEARCH_TEXT = 500
/** 预览图硬上限：超过只允许保存，不返回 data URL。 */
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024
const REMOTE_CONCURRENCY = 4
/** 助手回复请求只在内存暂存，等待详情页取走；过期自动丢弃。 */
const REPLY_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/
const REPLY_REQUEST_TTL_MS = 5 * 60_000
const MAX_PENDING_REPLIES = 20

/** `mail:changed` 事件的触发原因；不含邮件内容。 */
export type EmailListChangeReason =
  | 'account-save'
  | 'account-remove'
  | 'folders'
  | 'messages'
  | 'sync'

export interface EmailListChangedEvent {
  reason: EmailListChangeReason
  accountId?: string
}

export interface EmailPageApiDeps {
  engine: MailEngine
  store: MailStore
  /** 联系人与草稿；生产环境为 LocalStore，与主存储共用同一个 worker。 */
  local: ContactsStore & DraftsStore
  /** 正文入口：与详情页共用缓存与按需拉取，不额外暴露 store/连接。 */
  body: {
    payload(ref: string): Promise<EmailBodyPayload>
    /** 正文先返回、内嵌图列入 pending，供详情页逐张加载。 */
    payloadFast(ref: string): Promise<EmailBodyPayload>
    /** 用户点击正文占位后加载单张内嵌图，并写回正文缓存。 */
    loadInlineImage(
      ref: string,
      contentId: string,
    ): Promise<LoadedInlineImage>
  }
  /** 移动/永久删除后清理源邮件正文缓存；缓存统计与手动清理也走这里。 */
  bodyCache: Pick<
    BodyCacheLike,
    | 'move'
    | 'removeMany'
    | 'usage'
    | 'removeAccount'
    | 'clearAll'
    | 'readRemoteImage'
    | 'writeRemoteImage'
  >
  /** 插件数据目录；禁止把附件保存到这里。 */
  dataDir: string
  /** 插件临时目录；写信临时文件与旧草稿附件的复制件都落在这里。 */
  tempDir: string
  /** 页面文件 token 与临时路径的互转。 */
  files: EmailFiles
  /** 超大附件下载：与助手 attachment.fetchLarge 共用 transport。 */
  largeAttachment: {
    saveTo(
      ref: string,
      index: number,
      destination: string,
    ): Promise<{ name: string; size: number }>
  }
  settings: {
    get<T>(key: string, fallback: T): Promise<T>
    set(key: string, value: unknown): Promise<void>
  }
  secrets: {
    get(key: string): Promise<string | null>
    set(key: string, value: string | null): Promise<void>
    status(): { available: boolean; backend?: string; reason?: string }
  }
  log(message: string): void
  /**
   * 账号、文件夹或同步结果可能变化时通知页面与宿主侧栏。
   * 只用于触发重算，事件负载不含邮件内容与凭证。
   */
  notifyListChanged?: (event: EmailListChangedEvent) => void
  /**
   * 本地草稿增删后通知页面刷新草稿计数与草稿列表。
   * 详情页与主界面是两个页面，只能靠事件同步。
   * 助手写完草稿时带 `openDraftId`，主界面若已打开会载入该草稿供确认发送。
   */
  notifyDraftsChanged?: (event?: { openDraftId?: string }) => void
  /**
   * 打开插件自己的页面（宿主 SDK `scope.pages.open`）。
   * 助手写完草稿时把邮箱主界面拉到前台，query 带上草稿 id；
   * 页面已打开时事件通道已负责载入，这里只负责激活标签。
   */
  openSelfPage?: (input: PluginPageOpenInput) => Promise<void>
  /**
   * 助手发起回复时通知详情页：详情页已打开时宿主只激活标签，
   * 不会重新加载或更新 URL，只能通过事件让页面取回复请求并弹出浮窗。
   * 事件只含请求 id 与邮件引用，不含回复正文。
   */
  notifyReplyRequested?: (event: { requestId: string; ref: string }) => void
  /** 测试注入 SMTP 投递；生产环境不传，走 nodemailer。 */
  deliver?: SendDeliver
}

export interface AccountSaveResult {
  id: string
  passwordSaved: boolean
  smtpPasswordSaved: boolean
}

/** 主界面可见的单封元数据；不含正文、内部 part 结构或本地路径。 */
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
  attachments: Array<{
    part: string
    filename: string
    contentType: string
    size: number
    isInline: boolean
    contentId?: string
  }>
}

/** 页面可见的草稿附件：只有 token、名称与大小。 */
export interface DraftAttachmentView {
  token: string
  name?: string
  size?: number
}

export interface DraftView extends Omit<DraftRow, 'attachments'> {
  attachments: DraftAttachmentView[]
}

export type ReplyRequestMode = 'reply' | 'replyAll'

/** 详情页取走的助手回复请求；正文由页面填入回复浮窗。 */
export interface ReplyRequestView {
  id: string
  ref: string
  mode: ReplyRequestMode
  bodyText?: string
  bodyHtml?: string
}

/** drafts.reply 的返回值；只确认页面已打开，不包含正文。 */
export interface ReplyOpenResult {
  ref: string
  mode: ReplyRequestMode
  opened: true
}

interface MessageTarget {
  ref: MailRef
  flags: string[]
}

/**
 * 账号配置是 settings 里的单个数组，保存/删除都是读-改-写。多个窗口同时
 * 操作时后写者会覆盖前者的新增/修改，因此串行执行；失败不阻塞后续写入。
 */
let accountWriteQueue: Promise<unknown> = Promise.resolve()

function withAccountWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = accountWriteQueue.then(task, task)
  accountWriteQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export function createEmailPageApi(
  deps: EmailPageApiDeps,
): EmailPageApi {
  // 助手回复请求只存在内存中：详情页取走后立即删除，避免重复弹窗。
  const pendingReplies = new Map<string, PendingReply>()
  // 异常退出可能留下写信临时图片；启动时清理超过 24 小时的文件。
  void cleanupTempImages(deps.tempDir).catch((error: unknown) => {
    deps.log(`清理写信临时图片失败：${describeError(error)}`)
  })
  return {
    'mail.state': async (): Promise<MailState> => {
      await deps.engine.ready()
      return deps.engine.state()
    },

    'mail.secrets.status': async () => deps.secrets.status(),

    'mail.list': async (input) => {
      const raw = objectOf(input)
      const accountId = requireAccount(deps.engine, raw['accountId'])
      const folder = folderOf(raw['folder'], 'INBOX')
      return deps.store.listFolder(
        accountId,
        folder,
        cursorOf(raw['cursor']),
        optionalLimit(raw['limit']),
      )
    },

    'mail.search': async (input) => {
      const raw = objectOf(input)
      return deps.store.search(searchQueryOf(deps.engine, raw))
    },

    /** 单封元数据（不含正文/附件内容）；主界面回复、转发与详情入口使用。 */
    'mail.message': async (input): Promise<MailMessageMeta> => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      if (!deps.engine.account(ref.accountId)) {
        throw new Error('邮件账号不存在')
      }
      const row = await deps.store.getMessage(ref)
      if (!row) throw new Error('邮件不存在或尚未同步')
      return {
        ref: messageRef(row.accountId, row.folder, row.uid),
        accountId: row.accountId,
        folder: row.folder,
        uid: row.uid,
        messageId: row.messageId,
        ...(row.inReplyTo ? { inReplyTo: row.inReplyTo } : {}),
        references: row.references ?? [],
        subject: row.subject,
        from: row.from,
        to: row.to,
        cc: row.cc,
        bcc: row.bcc ?? [],
        date: row.date,
        flags: row.flags,
        unread: row.unread,
        flagged: row.flags.includes('\\Flagged'),
        hasAttachment: row.hasAttachment,
        attachments: row.attachments.map((item) => ({
          part: item.part,
          filename: item.filename,
          contentType: item.contentType,
          size: item.size,
          isInline: item.isInline,
          ...(item.contentId ? { contentId: item.contentId } : {}),
        })),
      }
    },

    /**
     * 单封正文视图：与详情页 presenter 同形，供主页面回复/转发使用。
     * markInlineCids 只影响 HTML 中是否额外保留 data-inline-cid。
     */
    'mail.body': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      if (!deps.engine.account(ref.accountId)) {
        throw new Error('邮件账号不存在')
      }
      const row = await deps.store.getMessage(ref)
      if (!row) throw new Error('邮件不存在或尚未同步')
      deps.log(`页面请求完整正文：UID ${row.uid}`)
      const payload = await readPayload(deps, ref)
      const view = bodyViewOf(payload, {
        markInlineCids: raw['markInlineCids'] === true,
      })
      return {
        ref: messageRef(row.accountId, row.folder, row.uid),
        ...view,
      }
    },

    /**
     * 详情页首屏：正文先返回，内嵌图片以 pending 占位，由页面逐张加载。
     * 资源读取与写信引用仍走 mail.body，保证拿到完整图片。
     */
    'mail.body.fast': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      if (!deps.engine.account(ref.accountId)) {
        throw new Error('邮件账号不存在')
      }
      const row = await deps.store.getMessage(ref)
      if (!row) throw new Error('邮件不存在或尚未同步')
      deps.log(`页面请求首屏正文：UID ${row.uid}`)
      const payload = await readPayload(deps, ref, true)
      const view = bodyViewOf(payload, {
        markInlineCids: raw['markInlineCids'] === true,
      })
      return {
        ref: messageRef(row.accountId, row.folder, row.uid),
        ...view,
      }
    },

    /** 从服务器枚举文件夹（含未读数）；本地消息按需再同步。 */
    'mail.folders': async (input): Promise<FolderState[]> => {
      const raw = objectOf(input)
      const accountId = requireAccount(deps.engine, raw['accountId'])
      const connection = await deps.engine.connection(accountId)
      if (!connection) throw new Error('邮件账号不可用')
      const entries = await connection.run((client) =>
        client.list({
          statusQuery: {
            messages: true,
            unseen: true,
            uidValidity: true,
            uidNext: true,
          },
        }),
      )
      for (const entry of entries) {
        if (entry.flags.has('\\Noselect')) continue
        const status = entry.status
        const uidValidity = status?.uidValidity
          ? Number(status.uidValidity)
          : 0
        if (!uidValidity) continue
        const existing = await deps.store.getFolder(accountId, entry.path)
        // STATUS 的 UIDNEXT 是服务器当前值，不是已同步位置；已有文件夹
        // 必须保留本地游标，否则新邮件会被下一次增量同步跳过。
        let uidNext = 0
        if (existing && existing.uidValidity === uidValidity) {
          uidNext = existing.uidNext
        } else if (existing) {
          // 服务器已重建邮箱：本地 UID 全部失效，清空后等下次同步。
          await deps.store.resetFolder(accountId, entry.path, uidValidity)
        }
        await deps.store.upsertFolder({
          accountId,
          name: entry.path,
          delimiter: entry.delimiter,
          // RFC 6154 / XLIST 的标准标志；imapflow 在服务器未宣告扩展时
          // 还会按已知的本地化文件夹名推断（specialUseSource = 'name'）。
          ...(entry.specialUse ? { specialUse: entry.specialUse } : {}),
          uidValidity,
          uidNext,
          ...(status?.highestModseq
            ? { highestModseq: Number(status.highestModseq) }
            : {}),
          totalCount: status?.messages ?? 0,
          unreadCount: status?.unseen ?? 0,
        })
      }
      const folders = await deps.store.listFolders(accountId)
      // 文件夹计数已更新；通知宿主侧栏重算 badge 与节点状态。
      deps.notifyListChanged?.({ reason: 'folders', accountId })
      return folders
    },

    'mail.sync': async (input): Promise<AccountSyncOutcome[]> => {
      const raw = objectOf(input)
      const accountId = optionalString(raw['accountId'])
      const folder = folderOf(raw['folder'], 'INBOX')
      const outcomes = await deps.engine.sync(accountId ?? undefined, folder)
      // 新增邮件已通过 mail:new 通知；这里再通知一次，覆盖“没有新增但
      // 文件夹计数/状态变化”的情况（例如手动同步后侧栏计数未刷新）。
      deps.notifyListChanged?.({
        reason: 'sync',
        ...(accountId ? { accountId } : {}),
      })
      return outcomes
    },

    /** 本地分页耗尽后，按需从服务器向前补一批历史邮件。 */
    'mail.loadMore': async (input) => {
      const raw = objectOf(input)
      const accountId = requireAccount(deps.engine, raw['accountId'])
      const folder = folderOf(raw['folder'], 'INBOX')
      return deps.engine.loadMoreHistory(accountId, folder)
    },

    /** 手动正文同步的待同步计数；范围语义与 sync 一致。 */
    'mail.bodies.plan': async (input) => {
      const raw = objectOf(input)
      const accountId = requireAccount(deps.engine, raw['accountId'])
      const folder = folderOf(raw['folder'], 'INBOX')
      // 统计前核对缓存文件：手动删除的缓存不核对会被误算作已同步，
      // 界面上的同步按钮也会一直不可点。核对失败沿用现有标记。
      try {
        await deps.store.reconcileBodyCache(accountId, folder)
      } catch (error) {
        deps.log(`正文缓存核对失败：${describeError(error)}`)
      }
      return deps.store.bodySyncPlan(accountId, folder)
    },

    /** 启动后台正文同步；total 为 0 表示范围内都已缓存。 */
    'mail.bodies.sync': async (input) => {
      const raw = objectOf(input)
      const accountId = requireAccount(deps.engine, raw['accountId'])
      const folder = folderOf(raw['folder'], 'INBOX')
      const scope = bodyScopeOf(raw['scope'])
      return deps.engine.syncBodies(accountId, folder, scope)
    },

    'mail.bodies.cancel': async (input) => {
      const raw = objectOf(input)
      const accountId = requireAccount(deps.engine, raw['accountId'])
      return deps.engine.cancelBodySync(accountId)
    },

    /** 正文缓存的按账号占用；设置页据此展示大小并提供清理入口。 */
    'mail.cache.stats': async (): Promise<BodyCacheStats> => {
      await deps.engine.ready()
      const usage = await deps.bodyCache.usage()
      const byDir = new Map(usage.map((item) => [item.dir, item]))
      let totalBytes = 0
      let totalFiles = 0
      for (const item of usage) {
        totalBytes += item.bytes
        totalFiles += item.files
      }
      const accounts = deps.engine.accountsList().map((account) => {
        const item = byDir.get(accountDirName(account.id))
        return {
          accountId: account.id,
          label: account.label || account.email,
          bytes: item?.bytes ?? 0,
          files: item?.files ?? 0,
        }
      })
      return { totalBytes, totalFiles, accounts }
    },

    /**
     * 清理正文缓存。先删缓存文件再重置 DB 标记：删除失败时标记仍然
     * 有效，用户可以直接重试；重置后「正文同步」会重新把它们算作待同步。
     */
    'mail.cache.clear': async (input): Promise<BodyCacheClearResult> => {
      const raw = objectOf(input)
      const accountId = optionalString(raw['accountId'])
      const targetIds = accountId
        ? [requireAccount(deps.engine, accountId)]
        : deps.engine.accountsList().map((account) => account.id)
      const busy = targetIds.find((id) => deps.engine.bodySyncingOf(id))
      if (busy) {
        const account = deps.engine.account(busy)
        throw new Error(
          `账号「${account?.label || busy}」正在同步正文，请先停止同步后再清理`,
        )
      }
      await deps.engine.ready()
      const usage = await deps.bodyCache.usage()
      const scoped = accountId
        ? usage.filter((item) => item.dir === accountDirName(accountId))
        : usage
      const removedBytes = scoped.reduce((sum, item) => sum + item.bytes, 0)
      const removedFiles = scoped.reduce((sum, item) => sum + item.files, 0)
      if (accountId) {
        await deps.bodyCache.removeAccount(accountId)
      } else {
        await deps.bodyCache.clearAll()
      }
      const clearedMessages = await deps.store.resetBodyCacheFlags(
        accountId ?? undefined,
      )
      return { removedBytes, removedFiles, clearedMessages }
    },

    /** 附件下载目录：空串表示默认（当前工作区 emailAttachment）。 */
    'mail.attachmentDir.get': async () => ({
      dir: await deps.settings.get<string>(ATTACHMENT_DIR_KEY, ''),
    }),

    'mail.attachmentDir.save': async (input) => {
      const raw = objectOf(input)
      const value = optionalString(raw['dir']) ?? ''
      let dir = ''
      if (value) {
        if (!isAbsolute(value)) {
          throw new Error('附件下载目录必须是绝对路径')
        }
        dir = resolve(value)
        const root = resolve(deps.dataDir)
        if (dir === root || dir.startsWith(root + sep)) {
          throw new Error('不能使用插件数据目录作为附件下载目录')
        }
      }
      await deps.settings.set(ATTACHMENT_DIR_KEY, dir)
      return { dir }
    },

    'mail.markRead': async (input) => {
      const raw = objectOf(input)
      const read = raw['read'] !== false
      const targets = await loadTargets(deps, raw['refs'])
      await setFlag(deps, targets, '\\Seen', read ? 'add' : 'remove')
      notifyMessagesChanged(deps, targets)
      return { updated: targets.length }
    },

    /**
     * 将整个文件夹的未读邮件标为已读：
     * 1. 重新 SELECT 刷新选中邮箱视图，SEARCH UNSEEN 取未读 UID；
     * 2. 分批 UID STORE +FLAGS (\Seen)，单批失败不中断，连续执行全部批次；
     * 3. 全部批次结束后复查一次 SEARCH UNSEEN；
     * 4. 读取服务器文件夹未读数（LIST-STATUS，与「刷新文件夹」同一接口）：
     *    SEARCH 看不到未读但服务器仍报未读（其他客户端刚改未读、服务器索引
     *    尚未同步）且本次没有标成任何邮件时，保留服务器计数，不误清零；
     * 5. 用复查后的未读集合校准本地已读状态（UIDVALIDITY 一致时）；
     * 6. 写入文件夹未读数并通知列表。
     * 搜索/复查失败时抛出错误，不改本地数据库。
     */
    'mail.markAllRead': async (input) => {
      const raw = objectOf(input)
      const accountId = requireAccount(deps.engine, raw['accountId'])
      const folder = folderOf(raw['folder'], 'INBOX')
      const connection = await deps.engine.connection(accountId)
      if (!connection) throw new Error('邮件账号不可用')
      const localFolder = await deps.store.getFolder(accountId, folder)
      const result = await connection.withMailbox(
        folder,
        async (client) => {
          // 重新 SELECT 强制刷新选中邮箱视图：长时间复用的连接在其他客户端
          // 修改 \Seen 后，服务器可能仍返回旧的选中快照，导致 SEARCH UNSEEN
          // 与 FETCH FLAGS 看不到刚改成未读的邮件（LIST-STATUS 却是新值）。
          const mailbox = await client.mailboxOpen(folder, { readOnly: false })
          if (!mailbox) throw new Error(`无法打开邮箱：${folder}`)
          const uidValidity = Number(mailbox.uidValidity)
          if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
            throw new Error(`邮箱 ${folder} 未返回有效的 UIDVALIDITY`)
          }
          const unseenBefore = await searchUnseenUids(client, folder)
          const stored = await markUidsSeen(client, unseenBefore)
          const unseenAfter = await searchUnseenUids(client, folder)
          return { uidValidity, unseenBefore, unseenAfter, stored }
        },
        { readOnly: false },
      )

      // 复查 SEARCH 与服务器文件夹计数（与「刷新文件夹」同一接口）可能不一致：
      // 部分服务商（如阿里企业邮）在其他客户端改未读后，SEARCH UNSEEN 要过
      // 一段时间才能看到新未读，而 LIST-STATUS 已更新。此时不猜具体 UID，
      // 也不把未读清零，保留服务器计数交给前端提示稍后再试。
      const remainingUids = result.unseenAfter
      const candidates = new Set(result.unseenBefore)
      const serverUnseen = await readFolderUnseen(deps, connection, folder)

      let remaining: number
      if (remainingUids.length > 0) {
        remaining = remainingUids.length
      } else if (
        serverUnseen !== null &&
        serverUnseen > 0 &&
        candidates.size === 0
      ) {
        // SEARCH 看不到未读但服务器计数仍报未读（本次没有标记任何邮件，
        // 说明不是 STORE 后的过期计数）：保留服务器计数，不把未读清零。
        remaining = serverUnseen
      } else {
        remaining = 0
      }

      deps.log(
        `全部已读（${folder}）：SEARCH 未读 ${formatUidList(result.unseenBefore)}，` +
          `STORE ${result.stored.batches} 批（失败 ${result.stored.failed}），` +
          `复查 SEARCH ${formatUidList(result.unseenAfter)}，` +
          `LIST-STATUS 未读 ${serverUnseen ?? '未知'}，` +
          `最终剩余 ${remaining}`,
      )

      // 本地索引重建前（UIDVALIDITY 不一致）不盲改已有行，留给后续同步处理。
      if (
        localFolder &&
        localFolder.uidValidity !== 0 &&
        localFolder.uidValidity !== result.uidValidity
      ) {
        deps.log(`邮箱 UIDVALIDITY 已变化，跳过本地已读状态同步：${folder}`)
      } else {
        await deps.store.syncReadState(accountId, folder, remainingUids)
      }
      // 未读数以核对后的服务器未读数为准，不再用选中邮箱上的 STATUS（STORE
      // 后立即 STATUS 在部分服务商返回过期值）。标记已读不改变总数，
      // total_count 保持原值。
      if (localFolder) {
        await deps.store.setFolderCounts(accountId, folder, {
          totalCount: localFolder.totalCount,
          unreadCount: remaining,
        })
      }
      deps.notifyListChanged?.({ reason: 'messages', accountId })
      const remainingSet = new Set(remainingUids)
      const marked = [...candidates].filter(
        (uid) => !remainingSet.has(uid),
      ).length
      return { marked, remaining }
    },

    'mail.markFlagged': async (input) => {
      const raw = objectOf(input)
      const flagged = raw['flagged'] !== false
      const targets = await loadTargets(deps, raw['refs'])
      await setFlag(deps, targets, '\\Flagged', flagged ? 'add' : 'remove')
      notifyMessagesChanged(deps, targets)
      return { updated: targets.length }
    },

    'mail.move': async (input) => {
      const raw = objectOf(input)
      const folder = folderOf(raw['folder'], '')
      const targets = await loadTargets(deps, raw['refs'])
      const accountId = sameAccountOf(targets)
      const folders = await deps.store.listFolders(accountId)
      if (!folders.some((item) => item.name === folder)) {
        throw new Error('目标文件夹不存在或尚未同步')
      }
      const moved = await moveTargets(deps, targets, folder)
      const sync = await deps.engine.sync(accountId, folder)
      const warning = sync.find((item) => item.error)?.error
      notifyMessagesChanged(deps, targets)
      return {
        moved,
        folder,
        ...(warning ? { warning } : {}),
      }
    },

    'mail.delete': async (input) => {
      const raw = objectOf(input)
      const permanent = raw['permanent'] === true
      const targets = await loadTargets(deps, raw['refs'], {
        includeDeleted: true,
      })
      const accountId = sameAccountOf(targets)
      const source = targets[0]!.ref.folder
      const folders = await deps.store.listFolders(accountId)

      // 先软删：列表立即过滤；服务器确认后再硬删并清正文缓存。
      // 服务器失败时保留 deleted_at，下一轮同步按服务器状态恢复或清理。
      await deps.store.removeMessages(
        targets.map((item) => item.ref),
        'soft',
      )

      // 已在回收站里删除就是永久删除：不能因为还有同名的其他回收站文件夹
      // 又把它“移动”过去。
      const sourceFolder = folders.find((folder) => folder.name === source)
      const sourceIsTrash = sourceFolder
        ? isTrashFolder(sourceFolder)
        : isTrashFolderName(source)
      if (permanent || sourceIsTrash) {
        await deletePermanently(deps, targets)
        notifyMessagesChanged(deps, targets)
        return { deleted: targets.length, permanent: true }
      }

      const trash = trashFolderOf(folders, source)
      if (trash) {
        const moved = await moveTargets(deps, targets, trash)
        const sync = await deps.engine.sync(accountId, trash)
        const warning = sync.find((item) => item.error)?.error
        notifyMessagesChanged(deps, targets)
        return {
          deleted: moved,
          permanent: false,
          folder: trash,
          ...(warning ? { warning } : {}),
        }
      }

      // 没有回收站（或从回收站本身删除）：服务器上 STORE \Deleted + EXPUNGE；
      // 本地随后硬删。实际已无法找回，按永久删除返回给页面提示。
      await deletePermanently(deps, targets)
      notifyMessagesChanged(deps, targets)
      return { deleted: targets.length, permanent: true }
    },

    'mail.attachment.saveTo': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      const part = requireText(raw['part'], '缺少附件标识')
      if (part.length > 64 || !/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
        throw new Error('附件标识格式不正确')
      }
      // 写出目标只认宿主签发的 save: token；页面从不接触绝对路径。
      const destination = destinationOf(
        deps.files.resolveWriteToken(requireText(raw['token'], '缺少保存目标')),
        deps.dataDir,
      )
      const payload = await readPayload(deps, ref)
      const attachment = attachmentOf(payload, part)
      const size = await saveAttachment(deps, ref, part, destination)
      if (!attachment.isInline) {
        const contentSha256 = await sha256RegularFile(destination)
        await deps.store
          .setAttachmentSaved(
            ref,
            part,
            destination,
            contentSha256 ?? undefined,
          )
          .catch((error: unknown) => {
            deps.log(`附件保存路径写入失败：${describeError(error)}`)
          })
      }
      return { saved: true, name: attachment.filename, size }
    },

    /**
     * 另存超大附件：页面同样只拿 save token。超大附件不在本地缓存，
     * 由 transport 按序号从服务商下载后原子写入目标路径。
     */
    'mail.attachment.saveLargeTo': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      const indexValue = raw['index']
      const index = Number(indexValue)
      if (
        indexValue === undefined ||
        indexValue === null ||
        indexValue === '' ||
        !Number.isInteger(index) ||
        index < 0
      ) {
        throw new Error('超大附件序号不正确')
      }
      const destination = destinationOf(
        deps.files.resolveWriteToken(requireText(raw['token'], '缺少保存目标')),
        deps.dataDir,
      )
      const saved = await deps.largeAttachment.saveTo(
        messageRef(ref.accountId, ref.folder, ref.uid),
        index,
        destination,
      )
      return { saved: true, name: saved.name, size: saved.size }
    },

    /**
     * 转发附件：把原附件导出到插件临时目录，页面拿到路径后加入写信附件。
     * 内嵌图已随引用正文转发，不再重复导出。
     */
    'mail.attachment.export': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      const part = requireText(raw['part'], '缺少附件标识')
      if (part.length > 64 || !/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
        throw new Error('附件标识格式不正确')
      }
      const payload = await readPayload(deps, ref)
      const attachment = payload.attachments.find(
        (item) => item.part === part,
      )
      if (!attachment) throw new Error('附件不存在')
      // 内嵌图已通过引用正文发送，不能重复作为附件导出。
      if (attachment.isInline) {
        throw new Error('内嵌图片已随正文转发，无需导出')
      }
      const directory = join(deps.tempDir, randomUUID())
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const name = exportAttachmentName(attachment.filename)
      const path = join(directory, `${randomUUID()}-${name}`)
      try {
        const size = await saveAttachment(deps, ref, part, path)
        return {
          token: deps.files.tokenForTempPath(path),
          name,
          size,
          contentType: attachment.contentType,
        }
      } catch (error) {
        await rm(directory, { recursive: true, force: true }).catch(
          () => undefined,
        )
        throw error
      }
    },

    'mail.attachment.preview': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      const part = requireText(raw['part'], '缺少附件标识')
      if (part.length > 64 || !/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
        throw new Error('附件标识格式不正确')
      }
      const payload = await readPayload(deps, ref)
      const candidate = previewCandidateOf(payload, part)
      return previewAttachment(deps, ref, part, candidate)
    },

    /**
     * 内嵌图片另存：正文缓存里已有 data URL，直接从本地取图，不重新联网。
     * 缓存未命中时由正文入口按需拉取（与打开这封邮件走同一链路）。
     */
    'mail.inlineImage.saveTo': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      const contentId = normalizeContentId(
        requireText(raw['contentId'], '缺少图片标识'),
      )
      if (!contentId || contentId.length > 998) {
        throw new Error('图片标识格式不正确')
      }
      const destination = destinationOf(
        deps.files.resolveWriteToken(requireText(raw['token'], '缺少保存目标')),
        deps.dataDir,
      )
      const payload = await readPayload(deps, ref)
      const images = payload.body.inlineImages ?? []
      const key = contentId.toLowerCase()
      const image =
        images.find((item) => item.contentId === contentId) ??
        images.find((item) => item.contentId.toLowerCase() === key)
      if (!image) throw new Error('图片不在当前邮件的内嵌图片中')
      // 以正文中的原始 cid 为准，避免仅大小写不同的入参覆盖台账元数据。
      const canonicalContentId =
        normalizeContentId(image.contentId) || contentId
      const decoded = decodeImageDataUrl(image.dataUrl)
      // 附件表里的原始文件名比 alt 更贴近用户预期。
      const attachment = payload.attachments.find(
        (item) => item.contentId?.toLowerCase() === key,
      )
      const name = inlineImageName(
        attachment?.filename ?? image.alt,
        decoded.extension,
      )
      const size = await writeBytesAtomically(decoded.bytes, destination)
      const savedAt = Date.now()
      await deps.store
        .upsertResources(ref, [
          {
            resourceKey: inlineResourceKey(canonicalContentId),
            kind: 'inline',
            contentId: canonicalContentId,
            ...(attachment?.part ? { part: attachment.part } : {}),
            filename: name,
            contentType: decoded.contentType,
            size,
            savedPath: destination,
            savedAt,
            contentSha256: sha256Hex(decoded.bytes),
          },
        ])
        .catch((error: unknown) => {
          deps.log(
            `内嵌图片保存路径写入失败：UID ${ref.uid} ${describeError(error)}`,
          )
        })
      return { saved: true, name, size }
    },

    /**
     * 超出自动预算的内嵌图片按需加载：只取这一张，成功后写回正文缓存，
     * 下次打开邮件直接命中缓存；远程图片由 mail.remoteImages.load 单独处理。
     */
    'mail.inlineImages.load': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      const contentId = normalizeContentId(
        requireText(raw['contentId'], '缺少图片标识'),
      )
      if (!contentId || contentId.length > 998) {
        throw new Error('图片标识格式不正确')
      }
      return deps.body.loadInlineImage(
        messageRef(ref.accountId, ref.folder, ref.uid),
        contentId,
      )
    },

    /**
     * 远程图片另存：页面已经把代理加载得到的 data URL 留在内存里，
     * 这里只校验它属于当前正文并写盘，不再发起任何网络请求。
     */
    'mail.remoteImage.saveTo': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      const url = requireText(raw['url'], '缺少图片地址')
      if (url.length > MAX_REMOTE_URL_LENGTH) {
        throw new Error('图片地址过长')
      }
      const destination = destinationOf(
        deps.files.resolveWriteToken(requireText(raw['token'], '缺少保存目标')),
        deps.dataDir,
      )
      const payload = await readPayload(deps, ref)
      if (!remoteUrlsOf(payload).has(url)) {
        throw new Error('图片地址不在当前邮件正文中')
      }
      const decoded = decodeImageDataUrl(raw['dataUrl'])
      const name = inlineImageName(
        remoteImageNameOf(url),
        decoded.extension,
      )
      const size = await writeBytesAtomically(decoded.bytes, destination)
      const savedAt = Date.now()
      await deps.store
        .upsertResources(ref, [
          {
            resourceKey: remoteResourceKey(url),
            kind: 'remote',
            url,
            filename: name,
            contentType: decoded.contentType,
            size,
            savedPath: destination,
            savedAt,
            contentSha256: sha256Hex(decoded.bytes),
          },
        ])
        .catch((error: unknown) => {
          deps.log(
            `远程图片保存路径写入失败：UID ${ref.uid} ${describeError(error)}`,
          )
        })
      return { saved: true, name, size }
    },

    /**
     * 写信内嵌图片：页面把 data URL 交给逻辑层写临时文件。
     * 临时目录在 dataDir 之外，send.ts 的附件校验可通过。
     */
    'mail.tempImage.write': async (input) => {
      const raw = objectOf(input)
      const image = decodeImageDataUrl(raw['dataUrl'])
      // 每次写入一个子目录，清除时不会误删其他写信会话的图片。
      const directory = join(deps.tempDir, randomUUID())
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const name = inlineImageName(raw['name'], image.extension)
      const path = join(directory, `${randomUUID()}.${image.extension}`)
      try {
        await writeFile(path, image.bytes, { flag: 'wx', mode: 0o600 })
      } catch (error) {
        await rm(directory, { recursive: true, force: true }).catch(
          () => undefined,
        )
        throw error
      }
      return {
        token: deps.files.tokenForTempPath(path),
        name,
        size: image.bytes.length,
        contentType: image.contentType,
      }
    },

    'mail.tempImage.clear': async (input) => {
      const raw = objectOf(input)
      const tokens = tempTokensOf(raw['tokens'])
      let removed = 0
      for (const token of tokens) {
        // 只清理插件临时区；in: / save: 与其他来源一律忽略。
        if (!token.startsWith('tmp:')) continue
        let path: string
        try {
          path = deps.files.resolveReadToken(token)
        } catch {
          continue
        }
        if (!insideDirectory(deps.tempDir, path)) continue
        try {
          await unlink(path)
          removed += 1
        } catch {
          continue
        }
        // 只删除 write 创建的会话子目录，不碰临时根。
        const directory = dirname(path)
        if (directory !== deps.tempDir && insideDirectory(deps.tempDir, directory)) {
          await rm(directory, { recursive: true, force: true }).catch(
            () => undefined,
          )
        }
      }
      return { removed }
    },

    'mail.send': async (input): Promise<MailSendResult> => {
      const raw = objectOf(input)
      const accountId = requireAccount(deps.engine, raw['accountId'])
      const account = deps.engine.account(accountId)
      if (!account) throw new Error('邮件账号不存在')
      // 停用只影响宿主侧的同步与发送入口；密钥仍在本地，必须显式拦截。
      if (!account.enabled) throw new Error('邮件账号已停用')
      if (!isSmtpEnabled(account)) {
        throw new Error('该账号未启用 SMTP 发信，请先在设置中启用')
      }
      const password =
        (await deps.secrets
          .get(smtpSecretKey(accountId))
          .catch(() => null)) ||
        (await deps.secrets.get(imapSecretKey(accountId)).catch(() => null))
      if (!password) throw new Error('请先填写 SMTP 密码')
      try {
        return await sendMail(
          {
            dataDir: deps.dataDir,
            store: deps.store,
            connection: (id) => deps.engine.connection(id),
            sync: (id, folder) => deps.engine.sync(id, folder),
            log: (message) => deps.log(message),
            ...(deps.deliver ? { deliver: deps.deliver } : {}),
          },
          account,
          password,
          {
            ...raw,
            accountId,
            // token 只在页面边界；send.ts 仍按绝对路径做二次校验。
            attachments: resolveSendFiles(deps, raw['attachments']),
            inlineImages: resolveSendFiles(deps, raw['inlineImages']),
          },
        )
      } catch (error) {
        // 发信失败此前没有日志，事后无法判断卡在连接、TLS 还是认证。
        const target = account.smtp
          ? `${account.smtp.host}:${account.smtp.port}`
          : 'SMTP 未配置'
        deps.log(`发信失败（${target}）：${describeError(error)}`)
        throw error
      }
    },

    'contacts.list': async (input): Promise<ContactRow[]> => {
      const raw = objectOf(input)
      return deps.local.list(
        optionalAccountOf(deps.engine, raw['accountId']) ?? null,
      )
    },

    'contacts.search': async (input): Promise<ContactRow[]> => {
      const raw = objectOf(input)
      const text = optionalString(raw['text']) ?? ''
      if (text.length > MAX_SEARCH_TEXT) {
        throw new Error(`搜索内容最多 ${MAX_SEARCH_TEXT} 个字符`)
      }
      const limit = optionalLimit(raw['limit'])
      return deps.local.search(
        optionalAccountOf(deps.engine, raw['accountId']) ?? null,
        text,
        Math.min(limit ?? 20, 50),
      )
    },

    'contacts.save': async (input): Promise<ContactRow> => {
      const raw = objectOf(input)
      return deps.local.save(contactInputOf(deps, raw))
    },

    'contacts.delete': async (input) => {
      const raw = objectOf(input)
      const id = recordIdOf(raw['id'])
      await deps.local.remove(id)
      return { id }
    },

    'contacts.touch': async (input) => {
      const raw = objectOf(input)
      const id = recordIdOf(raw['id'])
      await deps.local.touch(id)
      return { id }
    },

    'drafts.save': async (input): Promise<DraftView> => {
      const raw = objectOf(input)
      return saveLocalDraft(deps, await draftInputOf(deps, raw))
    },

    // 助手路径：不经过页面，也不要求窗口；直接写本地草稿箱。
    // 写完通知主界面载入这封草稿，用户在视图区确认后再手动发送。
    'drafts.compose': async (input): Promise<DraftView> => {
      const raw = objectOf(input)
      return saveLocalDraft(
        deps,
        await draftInputOf(deps, composeDraftOf(deps, raw)),
        { open: true },
      )
    },

    // 助手回复：不落草稿，打开原邮件详情页并等待页面取走回复内容。
    'drafts.reply': async (input): Promise<ReplyOpenResult> => {
      const parsed = await replyRequestInputOf(deps, objectOf(input))
      if (!deps.openSelfPage) throw new Error('宿主未提供页面打开能力')
      const requestId = randomUUID()
      prunePendingReplies(pendingReplies)
      while (pendingReplies.size >= MAX_PENDING_REPLIES) {
        const oldest = pendingReplies.keys().next().value
        if (oldest === undefined) break
        pendingReplies.delete(oldest)
      }
      pendingReplies.set(requestId, {
        id: requestId,
        ...parsed,
        createdAt: Date.now(),
      })
      try {
        await deps.openSelfPage({
          surface: 'content',
          ref: parsed.ref,
          query: { reply: requestId },
        })
      } catch (error) {
        pendingReplies.delete(requestId)
        throw error
      }
      // 详情页已打开时宿主只激活标签、不更新 URL；用事件通知页面来取请求。
      // 新打开的页面由 query 中的 requestId 兜底；事件不携带正文。
      deps.notifyReplyRequested?.({
        requestId,
        ref: parsed.ref,
      })
      return { ref: parsed.ref, mode: parsed.mode, opened: true }
    },

    'drafts.replyRequest': async (input): Promise<ReplyRequestView | null> => {
      const raw = objectOf(input)
      prunePendingReplies(pendingReplies)
      const rawId = optionalString(raw['id'])
      if (rawId !== null && !REPLY_REQUEST_ID_PATTERN.test(rawId)) {
        throw new Error('回复请求 id 不正确')
      }
      const sourceRef =
        raw['ref'] === undefined || raw['ref'] === null || raw['ref'] === ''
          ? null
          : messageRefOf(raw['ref'])
      const ref = sourceRef
        ? messageRef(sourceRef.accountId, sourceRef.folder, sourceRef.uid)
        : null
      if (!rawId && !ref) throw new Error('缺少回复请求参数')
      let matched: PendingReply | undefined
      if (rawId) {
        const item = pendingReplies.get(rawId)
        // 带 ref 时校验来源邮件，避免不同详情页误取请求。
        if (!item || (ref && item.ref !== ref)) return null
        matched = item
      } else {
        // 页面刚挂载时的兜底：同一邮件只保留最新一条待处理请求。
        for (const item of pendingReplies.values()) {
          if (item.ref === ref) matched = item
        }
      }
      if (!matched) return null
      pendingReplies.delete(matched.id)
      return {
        id: matched.id,
        ref: matched.ref,
        mode: matched.mode,
        ...(matched.bodyText !== undefined
          ? { bodyText: matched.bodyText }
          : {}),
        ...(matched.bodyHtml !== undefined
          ? { bodyHtml: matched.bodyHtml }
          : {}),
      }
    },

    'drafts.saveRemote': async (input): Promise<DraftRemoteResult> => {
      const raw = objectOf(input)
      const draft = await draftInputOf(deps, raw)
      const account = deps.engine.account(draft.accountId)
      if (!account) throw new Error('邮件账号不存在')
      // 附件已在 draftInputOf 中由 token 物化为逻辑层绝对路径；
      // saveDraftToRemote 会按发信同样的规则再校验一次。
      return saveDraftToRemote(
        {
          dataDir: deps.dataDir,
          connection: (id) => deps.engine.connection(id),
          sync: (id, folder) => deps.engine.sync(id, folder),
          log: (message) => deps.log(message),
        },
        account,
        {
          accountId: draft.accountId,
          to: draft.to,
          cc: draft.cc,
          bcc: draft.bcc,
          subject: draft.subject,
          text: draft.bodyText,
          html: draft.bodyHtml,
          attachments: draft.attachments,
          inReplyTo: draft.inReplyTo,
          references: draft.references,
        },
      )
    },

    'drafts.list': async (input): Promise<DraftView[]> => {
      const raw = objectOf(input)
      const rows = await deps.local.listDrafts(
        optionalAccountOf(deps.engine, raw['accountId']) ?? null,
      )
      return Promise.all(rows.map((row) => projectDraft(deps, row)))
    },

    'drafts.get': async (input): Promise<DraftView | null> => {
      const raw = objectOf(input)
      const row = await deps.local.getDraft(recordIdOf(raw['id']))
      return row ? projectDraft(deps, row) : null
    },

    'drafts.delete': async (input) => {
      const raw = objectOf(input)
      const id = recordIdOf(raw['id'])
      await deps.local.removeDraft(id)
      deps.notifyDraftsChanged?.()
      return { id }
    },

    'mail.remoteImages.load': async (input) => {
      const raw = objectOf(input)
      const ref = messageRefOf(raw['ref'])
      const payload = await readPayload(deps, ref)
      const allowed = remoteUrlsOf(payload)
      const requested = remoteUrlsOfInput(raw['urls'], allowed)
      const cachedOnly = raw['cachedOnly'] === true
      return {
        images: await loadRemoteImages(
          deps,
          {
            accountId: ref.accountId,
            folder: ref.folder,
            uid: ref.uid,
          },
          payload.uidValidity,
          requested,
          allowed,
          cachedOnly,
        ),
      }
    },

    'mail.account.save': async (input): Promise<AccountSaveResult> => {
      const raw = objectOf(input)
      const result = await withAccountWrite(() => saveAccount(deps, raw))
      // 账号列表已 reload；通知宿主侧栏与页面重新读取账号/文件夹。
      deps.notifyListChanged?.({
        reason: 'account-save',
        accountId: result.id,
      })
      return result
    },

    'mail.account.remove': async (input) => {
      const result = await withAccountWrite(async () => {
        const raw = objectOf(input)
        const id = requireText(raw['id'], '缺少账号 id')
        const accounts = deps.engine.accountsList()
        if (!accounts.some((account) => account.id === id)) {
          throw new Error('邮件账号不存在')
        }

        // 先停连接与密码缓存，再删配置；reload 负责清 DB 与正文缓存。
        deps.engine.stopAccount(id)
        await deps.settings.set(
          ACCOUNTS_KEY,
          accounts.filter((account) => account.id !== id),
        )
        await deps.engine.reload()

        const warnings: string[] = []
        for (const key of [imapSecretKey(id), smtpSecretKey(id)]) {
          try {
            await deps.secrets.set(key, null)
          } catch (error) {
            warnings.push(describeError(error))
          }
        }
        return { id, ...(warnings.length > 0 ? { warnings } : {}) }
      })
      // 账号已从引擎与存储移除；通知宿主侧栏删掉对应节点。
      deps.notifyListChanged?.({
        reason: 'account-remove',
        accountId: result.id,
      })
      return result
    },

    'mail.account.test': async (input): Promise<AccountTestResult> => {
      const raw = objectOf(input)
      // 编辑已有账号时允许沿用已保存的密码；id 必须命中现有账号。
      const existingId = optionalString(raw['id'])
      if (existingId && !deps.engine.account(existingId)) {
        throw new Error('邮件账号不存在')
      }
      const account = parseAccountInput(raw, existingId || randomUUID())
      const imapPassword =
        optionalString(raw['password']) ||
        (await deps.secrets.get(imapSecretKey(account.id)).catch(() => null))
      if (!imapPassword) throw new Error('请填写 IMAP 密码')
      // 与 mail.send 保持一致：表单输入 → 已保存的 SMTP 独立密码 → IMAP 密码。
      const smtpPassword =
        optionalString(raw['smtpPassword']) ||
        (await deps.secrets
          .get(smtpSecretKey(account.id))
          .catch(() => null)) ||
        imapPassword
      const result = await testAccountConnections(
        account,
        { imap: imapPassword, smtp: smtpPassword },
        { log: (message) => deps.log(message) },
      )
      deps.log(
        `账号连接测试（${account.label}）：IMAP ${result.imap.status}` +
          `${result.imap.message ? `（${result.imap.message}）` : ''}，` +
          `SMTP ${result.smtp.status}` +
          `${result.smtp.message ? `（${result.smtp.message}）` : ''}`,
      )
      return result
    },
  }
}

// ─── 附件与远程图片 ──────────────────────────────────────────────────

async function readPayload(
  deps: EmailPageApiDeps,
  ref: MailRef,
  fast = false,
): Promise<EmailBodyPayload> {
  const payload = fast
    ? await deps.body.payloadFast(
        messageRef(ref.accountId, ref.folder, ref.uid),
      )
    : await deps.body.payload(
        messageRef(ref.accountId, ref.folder, ref.uid),
      )
  if (
    !payload ||
    payload.schema !== 1 ||
    !Array.isArray(payload.attachments) ||
    !payload.body
  ) {
    throw new Error('邮件正文不可用')
  }
  return payload
}

/** 发送入参里的文件 token → 绝对路径；非数组原样交给 send.ts 报错。 */
function resolveSendFiles(
  deps: EmailPageApiDeps,
  value: unknown,
): unknown {
  if (!Array.isArray(value)) return value
  return value.map((item) => {
    if (!item || typeof item !== 'object') return item
    const raw = item as Record<string, unknown>
    const token = requireText(raw['token'], '缺少文件 token')
    return { ...raw, path: deps.files.resolveReadToken(token) }
  })
}

/** 普通附件，或正文实际引用且因预算跳过的内嵌图片。 */
function attachmentOf(
  payload: EmailBodyPayload,
  part: string,
): AttachmentMeta {
  const attachment = payload.attachments.find((item) => item.part === part)
  if (!attachment) throw new Error('附件不存在')
  if (!attachment.isInline) return attachment
  const skipped = (payload.body.inlineImagesSkipped ?? []).some(
    (item) =>
      item.part === part &&
      (item.reason === 'over_budget' || item.reason === 'over_total'),
  )
  if (!skipped) throw new Error('该内嵌图片已在正文中显示，无需另存')
  return attachment
}

function previewCandidateOf(
  payload: EmailBodyPayload,
  part: string,
): AttachmentMeta {
  const attachment = attachmentOf(payload, part)
  if (!INLINE_IMAGE_TYPES.has(normalizeImageType(attachment.contentType))) {
    throw new Error('只支持预览位图附件')
  }
  if (attachment.size > MAX_PREVIEW_BYTES) {
    throw new Error('图片超过预览大小上限，请保存后查看')
  }
  return attachment
}

async function previewAttachment(
  deps: EmailPageApiDeps,
  ref: MailRef,
  part: string,
  candidate: AttachmentMeta,
): Promise<{
  ref: string
  part: string
  contentType: string
  size: number
  dataUrl: string
}> {
  const connection = await deps.engine.connection(ref.accountId)
  if (!connection) throw new Error('邮件账号不可用')
  const limit = MAX_PREVIEW_BYTES + 1
  const response = await connection.withMailbox(ref.folder, (client) =>
    client.fetchOne(
      ref.uid,
      { bodyParts: [{ key: part, maxLength: limit }] },
      { uid: true },
    ),
  )
  const raw =
    response === false ? undefined : bufferOf(response.bodyParts, part)
  if (!raw) throw new Error('服务器未返回附件内容')
  if (raw.length >= limit) {
    throw new Error('图片超过预览大小上限，请保存后查看')
  }
  const decoded = decodePartBytes(raw, {
    encoding: candidate.encoding,
    maxBytes: MAX_PREVIEW_BYTES,
  })
  if (decoded.truncated) {
    throw new Error('图片超过预览大小上限，请保存后查看')
  }
  const checked = checkImage(decoded.bytes, candidate.contentType)
  if (checked.type === 'unsafe') {
    throw new Error('图片内容与声明类型不符')
  }
  if (checked.type === 'bomb') throw new Error('图片尺寸异常')
  return {
    ref: messageRef(ref.accountId, ref.folder, ref.uid),
    part,
    contentType: checked.contentType,
    size: decoded.bytes.length,
    dataUrl: `data:${checked.contentType};base64,${decoded.bytes.toString('base64')}`,
  }
}

const MAX_TEMP_IMAGE_BYTES = MAX_INLINE_IMAGE_BYTES
const TEMP_IMAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000


function insideDirectory(root: string, path: string): boolean {
  const absoluteRoot = resolve(root)
  const absolute = resolve(path)
  return (
    absolute !== absoluteRoot && absolute.startsWith(absoluteRoot + sep)
  )
}

function decodeImageDataUrl(value: unknown): {
  bytes: Buffer
  contentType: string
  extension: string
} {
  const text = requireText(value, '缺少图片数据')
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(text)
  if (!match) throw new Error('图片数据必须是 base64 data URL')
  const declared = normalizeImageType(match[1] ?? '')
  if (!INLINE_IMAGE_TYPES.has(declared)) {
    throw new Error('只支持 PNG、JPEG、GIF、WebP、BMP 图片')
  }
  const bytes = Buffer.from(match[2] ?? '', 'base64')
  if (bytes.length === 0) throw new Error('图片内容为空')
  if (bytes.length > MAX_TEMP_IMAGE_BYTES) {
    throw new Error('单张图片不能超过 5MB')
  }
  const checked = checkImage(bytes, declared)
  if (checked.type === 'unsafe') throw new Error('图片内容与声明类型不符')
  if (checked.type === 'bomb') throw new Error('图片尺寸异常')
  return {
    bytes,
    contentType: checked.contentType,
    extension: IMAGE_EXTENSIONS[checked.contentType] ?? 'bin',
  }
}

/** 附件导出时的文件名：去掉路径分隔符与控制字符，避免逃出临时目录。 */
function exportAttachmentName(value: string): string {
  const cleaned = value
    .replace(/[\\/\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 120)
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment'
  return cleaned
}

/** 远程图片保存名：取 URL 路径最后一段；解码失败或为空时退回默认名。 */
function remoteImageNameOf(url: string): string {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? ''
    try {
      return decodeURIComponent(last)
    } catch {
      return last
    }
  } catch {
    return ''
  }
}

function tempTokensOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string')
    .slice(0, 100)
}

async function cleanupTempImages(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const cutoff = Date.now() - TEMP_IMAGE_MAX_AGE_MS
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(root, entry.name)
    const info = await stat(path).catch(() => null)
    if (info && info.mtimeMs < cutoff) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

function destinationOf(value: unknown, dataDir: string): string {
  const path = requireText(value, '缺少保存路径')
  if (!isAbsolute(path)) throw new Error('保存路径必须是绝对路径')
  const destination = resolve(path)
  const root = resolve(dataDir)
  if (destination === root || destination.startsWith(root + sep)) {
    throw new Error('不能保存到插件数据目录')
  }
  return destination
}

/**
 * 本地已有图片字节的写盘：同目录临时文件 + 原子 rename，沿用附件保存
 * 的覆盖语义（目标已存在时由 rename 原子替换），失败清理临时文件。
 */
async function writeBytesAtomically(
  bytes: Buffer,
  destination: string,
): Promise<number> {
  const existing = await stat(destination).catch(() => null)
  if (existing?.isDirectory()) throw new Error('保存路径是目录')
  const temporary = `${destination}.part-${randomBytes(6).toString('hex')}`
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    await rename(temporary, destination)
    return bytes.length
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

/** 流式写目标目录同侧临时文件，完成后原子 rename；失败清理临时文件。 */
async function saveAttachment(
  deps: EmailPageApiDeps,
  ref: MailRef,
  part: string,
  destination: string,
): Promise<number> {
  const existing = await stat(destination).catch(() => null)
  if (existing?.isDirectory()) throw new Error('保存路径是目录')

  const connection = await deps.engine.connection(ref.accountId)
  if (!connection) throw new Error('邮件账号不可用')
  const temporary = `${destination}.part-${randomBytes(6).toString('hex')}`

  try {
    await connection.withMailbox(ref.folder, async (client) => {
      const response = await client.download(ref.uid, part, { uid: true })
      if (!response || !response.content) {
        throw new Error('服务器未返回附件内容')
      }
      const stream = createWriteStream(temporary, {
        flags: 'wx',
        mode: 0o600,
      })
      try {
        await pipeline(response.content, stream)
      } catch (error) {
        response.content.destroy()
        throw error
      }
    })
    const saved = await stat(temporary)
    await rename(temporary, destination)
    return saved.size
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

/** 只信任清洗后的 HTML：页面传入的 URL 必须逐字命中该集合。 */
function remoteUrlsOf(payload: EmailBodyPayload): Set<string> {
  if (!payload.body.html) return new Set()
  // 与详情页使用同一套清洗与超大附件剥离，只允许正文真正展示的远程图片。
  return new Set(bodyViewOf(payload).remoteImages.map((item) => item.src))
}

function remoteUrlsOfInput(
  value: unknown,
  allowed: Set<string>,
): string[] {
  if (value === undefined || value === null) {
    return [...allowed]
  }
  if (!Array.isArray(value)) throw new Error('图片地址格式不正确')
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('图片地址格式不正确')
    const url = item.trim()
    if (!url || seen.has(url)) continue
    seen.add(url)
    result.push(url)
  }
  return result
}

type RemoteImageResult =
  | {
      url: string
      dataUrl: string
      contentType: string
      size: number
      cached: boolean
    }
  | { url: string; cached: false }
  | { url: string; error: string }

/**
 * 远程图片加载：缓存命中直接复用；未命中且非 cachedOnly 时走安全下载器，
 * 成功后写入 cache/，写缓存失败不影响本次显示。
 */
async function loadRemoteImages(
  deps: EmailPageApiDeps,
  ref: MailRef,
  uidValidity: number,
  urls: string[],
  allowed: Set<string>,
  cachedOnly: boolean,
): Promise<RemoteImageResult[]> {
  const results = new Array<RemoteImageResult>(urls.length)
  const resourceUpdates: MessageResourceInput[] = []
  let cursor = 0

  const recordCached = (
    url: string,
    contentType: string,
    size: number,
    fetchedAt: number,
  ): void => {
    resourceUpdates.push({
      resourceKey: remoteResourceKey(url),
      kind: 'remote',
      url,
      contentType,
      size,
      cachePath: remoteImageCacheRelativePath(ref, url),
      cacheState: 'cached',
      uidValidity,
      fetchedAt,
      lastError: null,
    })
  }
  const recordFailed = (url: string, message: string): void => {
    resourceUpdates.push({
      resourceKey: remoteResourceKey(url),
      kind: 'remote',
      url,
      cachePath: null,
      cacheState: 'failed',
      uidValidity,
      fetchedAt: null,
      lastError: message,
    })
  }

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= urls.length) return
      const url = urls[index]!
      if (!allowed.has(url)) {
        results[index] = { url, error: '图片地址不在正文中' }
        continue
      }
      try {
        const cached = await deps.bodyCache
          .readRemoteImage(ref, uidValidity, url)
          .catch(() => null)
        if (cached) {
          recordCached(
            url,
            cached.contentType,
            cached.size,
            cached.fetchedAt,
          )
          results[index] = {
            url: cached.url,
            dataUrl: cached.dataUrl,
            contentType: cached.contentType,
            size: cached.size,
            cached: true,
          }
          continue
        }
        if (cachedOnly) {
          results[index] = { url, cached: false }
          continue
        }
        const loaded: RemoteImageLoaded = await loadRemoteImage(url)
        let cachedWrite = false
        try {
          cachedWrite = await deps.bodyCache.writeRemoteImage(
            ref,
            uidValidity,
            loaded,
          )
        } catch {
          cachedWrite = false
        }
        if (cachedWrite) {
          recordCached(
            url,
            loaded.contentType,
            loaded.size,
            Date.now(),
          )
        } else {
          recordFailed(url, '远程图片缓存写入失败')
        }
        results[index] = { ...loaded, cached: cachedWrite }
      } catch (error) {
        recordFailed(url, describeError(error))
        results[index] = { url, error: describeError(error) }
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(REMOTE_CONCURRENCY, urls.length) },
      () => worker(),
    ),
  )
  if (resourceUpdates.length > 0) {
    await deps.store.upsertResources(ref, resourceUpdates).catch(
      (error: unknown) => {
        deps.log(
          `远程图片资源状态写入失败：UID ${ref.uid} ${describeError(error)}`,
        )
      },
    )
  }
  return results
}

function bufferOf(
  map: Map<string, Buffer> | undefined,
  key: string,
): Buffer | undefined {
  if (!map) return undefined
  return (
    map.get(key) ?? map.get(key.toUpperCase()) ?? map.get(key.toLowerCase())
  )
}

// ─── 状态变更 ────────────────────────────────────────────────────────

/**
 * 写操作后按服务器 STATUS 校准文件夹全量计数。本地只同步最近 N 封，
 * updateFlags/removeMessages 的本地重算只是窗口内统计；不校准的话
 * 侧栏未读数会从服务器值（716）跳回窗口值（20）。STATUS 失败时
 * 保持本地值，不阻塞用户操作。
 */
async function refreshFolderCounts(
  deps: EmailPageApiDeps,
  connection: ImapConnection,
  accountId: string,
  folders: string[],
): Promise<void> {
  for (const folder of new Set(folders)) {
    try {
      const status = await connection.run((client) =>
        client.status(folder, { messages: true, unseen: true }),
      )
      if (!status) continue
      if (
        typeof status.messages !== 'number' ||
        typeof status.unseen !== 'number'
      ) {
        continue
      }
      await deps.store.setFolderCounts(accountId, folder, {
        totalCount: status.messages,
        unreadCount: status.unseen,
      })
    } catch (error) {
      deps.log(`刷新文件夹计数失败：${describeError(error)}`)
    }
  }
}

async function loadTargets(
  deps: EmailPageApiDeps,
  value: unknown,
  options: { includeDeleted?: boolean } = {},
): Promise<MessageTarget[]> {
  const refs = refsOf(value)
  const targets: MessageTarget[] = []
  for (const ref of refs) {
    if (!deps.engine.account(ref.accountId)) {
      throw new Error('邮件账号不存在')
    }
    // 删除失败时行保持软删；重试同一 ref 必须能命中它。
    const row = options.includeDeleted
      ? ((await deps.store.getMessage(ref)) ??
        (await deps.store.getDeletedMessage(ref)))
      : await deps.store.getMessage(ref)
    if (row) targets.push({ ref, flags: row.flags })
  }
  if (targets.length === 0) throw new Error('邮件不存在或尚未同步')
  return targets
}

function sameAccountOf(targets: MessageTarget[]): string {
  const accountId = targets[0]!.ref.accountId
  if (targets.some((item) => item.ref.accountId !== accountId)) {
    throw new Error('不能跨账号批量操作')
  }
  return accountId
}

/**
 * 已读、星标、移动、删除改变的是已有邮件行，不会触发 mail:new；
 * 补一次通知让宿主侧栏计数与页面列表立即重算，而不是等下一次同步。
 */
function notifyMessagesChanged(
  deps: EmailPageApiDeps,
  targets: MessageTarget[],
): void {
  if (targets.length === 0) return
  const accountId = targets[0]?.ref.accountId
  deps.notifyListChanged?.({
    reason: 'messages',
    ...(accountId ? { accountId } : {}),
  })
}

/** 查询文件夹全部未读邮件的 UID；SEARCH 未返回列表时抛错。 */
async function searchUnseenUids(
  client: ImapFlow,
  folder: string,
): Promise<number[]> {
  const result = await client.search({ seen: false }, { uid: true })
  if (!Array.isArray(result)) {
    throw new Error(`邮箱 ${folder} 的未读 SEARCH 未返回 UID 列表`)
  }
  return [
    ...new Set(
      result.filter(
        (uid): uid is number =>
          typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0,
      ),
    ),
  ].sort((a, b) => a - b)
}

/** 日志用的 UID 列表摘要：最多列前 10 个，其余标注总数。 */
function formatUidList(uids: number[]): string {
  if (uids.length === 0) return '0 封'
  const head = uids.slice(0, 10).join(',')
  return uids.length > 10
    ? `${uids.length} 封[${head}…]`
    : `${uids.length} 封[${head}]`
}

/**
 * 分批把指定 UID 标为已读；单批返回 false 不中断，剩余未读由复查兜底。
 * 返回批次数与失败批次数，仅用于诊断日志。
 */
async function markUidsSeen(
  client: ImapFlow,
  uids: number[],
): Promise<{ batches: number; failed: number }> {
  let batches = 0
  let failed = 0
  for (let start = 0; start < uids.length; start += MARK_ALL_READ_BATCH) {
    const range = uids.slice(start, start + MARK_ALL_READ_BATCH).join(',')
    batches += 1
    if (
      (await client.messageFlagsAdd(range, ['\\Seen'], { uid: true })) ===
      false
    ) {
      failed += 1
    }
  }
  return { batches, failed }
}

/**
 * 用 LIST-STATUS 读取服务器上文件夹的未读数（与「刷新文件夹」同一接口）。
 * 读不到或失败返回 null，由调用方退回 SEARCH 结果。
 */
async function readFolderUnseen(
  deps: EmailPageApiDeps,
  connection: ImapConnection,
  folder: string,
): Promise<number | null> {
  try {
    const entries = await connection.run((client) =>
      client.list({ statusQuery: { messages: true, unseen: true } }),
    )
    const target = entries.find(
      (entry) =>
        entry.path === folder ||
        (folder.toUpperCase() === 'INBOX' &&
          entry.path.toUpperCase() === 'INBOX'),
    )
    const unseen = target?.status?.unseen
    return typeof unseen === 'number' && Number.isFinite(unseen)
      ? unseen
      : null
  } catch (error) {
    deps.log(
      `全部已读读取文件夹计数失败（${folder}）：${describeError(error)}`,
    )
    return null
  }
}

async function setFlag(
  deps: EmailPageApiDeps,
  targets: MessageTarget[],
  flag: string,
  mode: 'add' | 'remove',
): Promise<void> {
  for (const group of groupByFolder(targets)) {
    const { accountId, folder } = group[0]!.ref
    const connection = await deps.engine.connection(accountId)
    if (!connection) throw new Error('邮件账号不可用')
    const range = group.map((item) => item.ref.uid).join(',')
    await connection.withMailbox(
      folder,
      async (client) => {
        if (mode === 'add') {
          await client.messageFlagsAdd(range, [flag], { uid: true })
        } else {
          await client.messageFlagsRemove(range, [flag], { uid: true })
        }
      },
      { readOnly: false },
    )
    for (const item of group) {
      const flags = new Set(item.flags)
      if (mode === 'add') flags.add(flag)
      else flags.delete(flag)
      await deps.store.updateFlags(item.ref, [...flags].sort())
    }
    await refreshFolderCounts(deps, connection, accountId, [folder])
  }
}

/**
 * 返回实际移动的封数。服务器确认 MOVE 后，按返回的 uidMap 把本地
 * messages 行、message_resources（含保存路径/内容哈希）与正文缓存迁移到
 * 目标位置；拿不到目标 UID 的条目退回旧逻辑清理源行，等待下次同步重建。
 */
async function moveTargets(
  deps: EmailPageApiDeps,
  targets: MessageTarget[],
  destination: string,
): Promise<number> {
  let moved = 0
  for (const group of groupByFolder(targets)) {
    const { accountId, folder } = group[0]!.ref
    if (folder === destination) continue
    const connection = await deps.engine.connection(accountId)
    if (!connection) throw new Error('邮件账号不可用')
    const range = group.map((item) => item.ref.uid).join(',')
    const result = await connection.withMailbox(
      folder,
      async (client) => client.messageMove(range, destination, { uid: true }),
      { readOnly: false },
    )
    if (result === false) throw new Error('服务器拒绝移动邮件')
    const uidMap = movedUidMapOf(result)
    const destinationState = await deps.store
      .getFolder(accountId, destination)
      .catch(() => null)
    const destinationUidValidity =
      movedUidValidityOf(result) ?? destinationState?.uidValidity ?? 0
    const fallbackRefs: MailRef[] = []
    for (const item of group) {
      const newUid = uidMap?.get(item.ref.uid)
      if (!uidMap || newUid === undefined) {
        fallbackRefs.push(item.ref)
        continue
      }
      const toRef: MailRef = {
        accountId: item.ref.accountId,
        folder: destination,
        uid: newUid,
      }
      let migrated = false
      try {
        await deps.store.migrateMessage(
          item.ref,
          toRef,
          destinationUidValidity,
        )
        migrated = true
      } catch (error: unknown) {
        deps.log(
          `移动后迁移资源记录失败：UID ${item.ref.uid} ${describeError(error)}`,
        )
      }
      if (!migrated) {
        fallbackRefs.push(item.ref)
        continue
      }
      await deps.bodyCache
        .move(item.ref, toRef, destinationUidValidity)
        .catch((error: unknown) => {
          deps.log(
            `移动后迁移正文缓存失败：UID ${item.ref.uid} ${describeError(error)}`,
          )
        })
    }
    if (!uidMap || uidMap.size === 0) {
      deps.log(
        `移动后未取得目标 UID 映射，按旧逻辑清理本地数据：${folder} → ${destination}`,
      )
    }
    if (fallbackRefs.length > 0) {
      await deps.store.removeMessages(fallbackRefs, 'expunge')
      await deps.bodyCache.removeMany(fallbackRefs).catch((error: unknown) => {
        deps.log(`移动后清理正文缓存失败：${describeError(error)}`)
      })
    }
    // 源与目标文件夹的服务器计数都会变化。
    await refreshFolderCounts(deps, connection, accountId, [
      folder,
      destination,
    ])
    moved += group.length
  }
  return moved
}

/** 解析 IMAP MOVE 返回的源 UID → 目标 UID 映射。 */
function movedUidMapOf(result: unknown): Map<number, number> | null {
  const candidate = result as { uidMap?: unknown } | null
  if (!(candidate?.uidMap instanceof Map)) return null
  const map = new Map<number, number>()
  for (const [from, to] of candidate.uidMap) {
    const fromUid = Number(from)
    const toUid = Number(to)
    if (
      Number.isInteger(fromUid) &&
      fromUid > 0 &&
      Number.isInteger(toUid) &&
      toUid > 0
    ) {
      map.set(fromUid, toUid)
    }
  }
  return map
}

/** 解析 IMAP MOVE 返回的目标 UIDVALIDITY（imapflow 用 bigint）。 */
function movedUidValidityOf(result: unknown): number | null {
  const value = (result as { uidValidity?: unknown } | null)?.uidValidity
  if (typeof value === 'bigint') {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  }
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0
  ) {
    return value
  }
  return null
}

async function deletePermanently(
  deps: EmailPageApiDeps,
  targets: MessageTarget[],
): Promise<void> {
  for (const group of groupByFolder(targets)) {
    const { accountId, folder } = group[0]!.ref
    const connection = await deps.engine.connection(accountId)
    if (!connection) throw new Error('邮件账号不可用')
    const range = group.map((item) => item.ref.uid).join(',')
    const deleted = await connection.withMailbox(
      folder,
      async (client) => {
        const ok = await client.messageDelete(range, { uid: true })
        if (!ok) return false
        // IMAP CLOSE 会 expunge 当前邮箱中所有已标记 \Deleted 的邮件；
        // P1 以“永久删除”为用户明确动作，接受这一语义。
        await client.mailboxClose()
        return true
      },
      { readOnly: false },
    )
    if (deleted === false) throw new Error('服务器拒绝删除邮件')
    const refs = group.map((item) => item.ref)
    await deps.store.removeMessages(refs, 'expunge')
    await deps.bodyCache.removeMany(refs).catch((error: unknown) => {
      deps.log(`永久删除后清理正文缓存失败：${describeError(error)}`)
    })
    await refreshFolderCounts(deps, connection, accountId, [folder])
  }
}

function groupByFolder(targets: MessageTarget[]): MessageTarget[][] {
  const groups = new Map<string, MessageTarget[]>()
  for (const target of targets) {
    const key = `${target.ref.accountId}\u0000${target.ref.folder}`
    const list = groups.get(key) ?? []
    list.push(target)
    groups.set(key, list)
  }
  return [...groups.values()]
}

function trashFolderOf(
  folders: FolderState[],
  source: string,
): string | null {
  for (const folder of folders) {
    if (folder.name === source) continue
    if (isTrashFolder(folder)) return folder.name
  }
  return null
}

// ─── 账号 ────────────────────────────────────────────────────────────

async function saveAccount(
  deps: EmailPageApiDeps,
  raw: Record<string, unknown>,
): Promise<AccountSaveResult> {
  const existing = deps.engine.accountsList()
  const inputId = optionalString(raw['id'])
  if (inputId && !existing.some((account) => account.id === inputId)) {
    throw new Error('要更新的邮件账号不存在')
  }
  const id = inputId || randomUUID()
  const account = parseAccountInput(raw, id)
  const password = optionalString(raw['password'])
  const smtpPassword = optionalString(raw['smtpPassword'])

  // 密码先写：失败时不落配置，避免出现“有账号无密码”的半成品。
  if (password) await deps.secrets.set(imapSecretKey(id), password)
  if (smtpPassword) await deps.secrets.set(smtpSecretKey(id), smtpPassword)
  if (!account.smtp) {
    // 关闭 SMTP 后不再保留独立的 SMTP 密码，避免无主密文长期留在密钥环。
    await deps.secrets.set(smtpSecretKey(id), null).catch(() => undefined)
  }

  const next = existing.some((item) => item.id === id)
    ? existing.map((item) => (item.id === id ? account : item))
    : [...existing, account]
  await deps.settings.set(ACCOUNTS_KEY, next)
  await deps.engine.reload()
  return {
    id,
    passwordSaved: Boolean(password),
    smtpPasswordSaved: Boolean(smtpPassword),
  }
}

function parseAccountInput(
  raw: Record<string, unknown>,
  id: string,
): MailAccount {
  const email = requireText(raw['email'], '请填写邮箱地址')
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new Error('邮箱地址格式不正确')
  }
  const imap = endpointOf(raw['imap'])
  const smtp =
    raw['smtp'] === undefined || raw['smtp'] === null
      ? null
      : smtpEndpointOf(raw['smtp'])
  const label = optionalString(raw['label']) || email
  const displayName = optionalString(raw['displayName'])
  const displayNameText = displayName || ''
  const sync = normalizeSyncConfig(raw['sync'])

  return {
    id,
    label,
    email,
    ...(displayNameText ? { displayName: displayNameText } : {}),
    imap,
    ...(smtp ? { smtp } : {}),
    enabled: raw['enabled'] !== false,
    ...(sync ? { sync } : {}),
  }
}

function endpointOf(value: unknown): MailAccount['imap'] {
  const raw = objectOf(value)
  const host = requireText(raw['host'], '请填写服务器地址')
  const login = requireText(raw['login'], '请填写用户名')
  const port = Number(raw['port'])
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('服务器端口需在 1–65535 之间')
  }
  const secure = raw['secure'] !== false
  return {
    host,
    port,
    secure,
    // 非 TLS 连接在连接层强制 STARTTLS，这里记录真实行为。
    starttls: !secure,
    login,
  }
}

/** SMTP 端点额外保留 enabled 标志；缺省 true 不写冗余字段。 */
function smtpEndpointOf(value: unknown): NonNullable<MailAccount['smtp']> {
  const endpoint = endpointOf(value)
  const raw = objectOf(value)
  return raw['enabled'] === false ? { ...endpoint, enabled: false } : endpoint
}

// ─── 联系人与草稿 ────────────────────────────────────────────────────

function optionalAccountOf(
  engine: MailEngine,
  value: unknown,
): string | undefined {
  const id = optionalString(value)
  if (!id) return undefined
  if (!engine.account(id)) throw new Error('邮件账号不存在')
  return id
}

function contactInputOf(
  deps: EmailPageApiDeps,
  raw: Record<string, unknown>,
): ContactInput {
  const id = optionalRecordId(raw['id'])
  const accountId = optionalAccountOf(deps.engine, raw['accountId'])
  const email = requireEmail(raw['email'])
  const name = limitedOptionalText(raw['name'], '称呼', 200)
  const org = limitedOptionalText(raw['org'], '公司', 200)
  const note = limitedOptionalText(raw['note'], '备注', 2000)
  return {
    ...(id ? { id } : {}),
    ...(accountId ? { accountId } : {}),
    ...(name ? { name } : {}),
    email,
    ...(org ? { org } : {}),
    ...(note ? { note } : {}),
  }
}

/** 草稿投影：附件绝对路径换成 token；原文件已删除的附件直接丢弃。 */
async function projectDraft(
  deps: EmailPageApiDeps,
  row: DraftRow,
): Promise<DraftView> {
  const attachments: DraftAttachmentView[] = []
  for (const item of row.attachments) {
    const token = await deps.files
      .legacyTokenOf(item.path)
      .catch(() => null)
    if (!token) {
      deps.log(`草稿附件已不可用：${item.name ?? '未命名附件'}`)
      continue
    }
    attachments.push({
      token,
      ...(item.name ? { name: item.name } : {}),
      ...(item.size !== undefined ? { size: item.size } : {}),
    })
  }
  return { ...row, attachments }
}

/** 草稿落库与通知：页面路径与助手路径共用。 */
async function saveLocalDraft(
  deps: EmailPageApiDeps,
  draft: DraftInput,
  options?: { open?: boolean },
): Promise<DraftView> {
  const row = await deps.local.saveDraft(draft)
  // 详情页保存草稿时主界面仍在后台，必须通知它刷新草稿计数；
  // 助手写草稿时附带 id，主界面收到后会载入写信视图。
  deps.notifyDraftsChanged?.(
    options?.open ? { openDraftId: row.id } : undefined,
  )
  if (options?.open && deps.openSelfPage) {
    // 主界面没打开时事件没有接收者，主动拉起页面并带上草稿 id。
    // 打开失败不影响已保存的草稿。
    void deps.openSelfPage({
      surface: 'settings',
      query: { openDraft: row.id },
    }).catch((error: unknown) => {
      deps.log(
        `打开草稿页面失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })
  }
  return projectDraft(deps, row)
}

/** drafts.compose 接受的字段；ref 由命令行解析器自动带上。 */
const COMPOSE_FIELDS = new Set([
  'ref',
  'account',
  'to',
  'cc',
  'bcc',
  'subject',
  'body',
  'text',
  'html',
  'attachments',
])

/**
 * 助手入参 → 草稿输入：命令行只能传字符串，
 * 这里把换行分隔地址和 body/html 换成标准字段；页面不走这条路。
 */
function composeDraftOf(
  deps: EmailPageApiDeps,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  // 宿主只校验声明过的参数，未知字段会被静默忽略。这里主动报错，
  // 否则模型传 --content 之类会“成功”保存一封没有正文的草稿。
  const unknown = Object.keys(raw).filter((key) => !COMPOSE_FIELDS.has(key))
  if (unknown.length > 0) {
    throw new Error(
      `未知参数：${unknown.join('、')}；可用参数：account、to、cc、bcc、subject、body、text、html、attachments`,
    )
  }
  return {
    accountId: composeAccountOf(deps.engine, raw['account']),
    to: composeAddressesOf(raw['to'], '收件人'),
    cc: composeAddressesOf(raw['cc'], '抄送'),
    bcc: composeAddressesOf(raw['bcc'], '密送'),
    subject: raw['subject'],
    // body 是主参数；text 保留为同义别名。
    bodyText: raw['body'] ?? raw['text'],
    bodyHtml: raw['html'],
    // 附件已由命令层转成 { token, name, size }；这里只做格式校验。
    attachments: raw['attachments'],
  }
}

interface PendingReply {
  id: string
  ref: string
  mode: ReplyRequestMode
  bodyText?: string
  bodyHtml?: string
  createdAt: number
}

/** 清理过期回复请求，避免长时间后误弹回复窗口。 */
function prunePendingReplies(pending: Map<string, PendingReply>): void {
  const cutoff = Date.now() - REPLY_REQUEST_TTL_MS
  for (const [id, item] of pending) {
    if (item.createdAt <= cutoff) pending.delete(id)
  }
}

/** drafts.reply 接受的字段；ref 由命令行解析器自动带上。 */
const REPLY_FIELDS = new Set(['ref', 'mode', 'body', 'text', 'html'])

/** 助手入参 → 回复请求内容：校验原邮件、发信账号和正文大小。 */
async function replyRequestInputOf(
  deps: EmailPageApiDeps,
  raw: Record<string, unknown>,
): Promise<Omit<PendingReply, 'id' | 'createdAt'>> {
  // 与 drafts.compose 一样主动拒绝未知字段，避免拼错参数后静默打开空回复。
  const unknown = Object.keys(raw).filter((key) => !REPLY_FIELDS.has(key))
  if (unknown.length > 0) {
    throw new Error(
      `未知参数：${unknown.join('、')}；可用参数：mode、body、text、html`,
    )
  }
  const ref = messageRefOf(raw['ref'])
  if (!deps.engine.account(ref.accountId)) {
    throw new Error('邮件账号不存在')
  }
  const row = await deps.store.getMessage(ref)
  if (!row) throw new Error('邮件不存在或尚未同步')
  if (
    !deps.engine
      .accountsList()
      .some((account) => account.enabled && isSmtpEnabled(account))
  ) {
    throw new Error('请先在设置中添加并启用一个已开启 SMTP 发信的账号')
  }
  const modeValue =
    raw['mode'] === undefined || raw['mode'] === null || raw['mode'] === ''
      ? 'reply'
      : raw['mode']
  if (modeValue !== 'reply' && modeValue !== 'replyAll') {
    throw new Error('回复模式只能是 reply 或 replyAll')
  }
  const bodyText = draftBodyOf(raw['body'] ?? raw['text'], '回复正文')
  const bodyHtml = draftBodyOf(raw['html'], 'HTML 回复正文')
  return {
    ref: messageRef(row.accountId, row.folder, row.uid),
    mode: modeValue,
    ...(bodyText !== undefined ? { bodyText } : {}),
    ...(bodyHtml !== undefined ? { bodyHtml } : {}),
  }
}

/**
 * 助手通常把 `ls email://` 返回的 `email://<accountId>` 原样传回来；
 * 也接受裸账号 id 或邮箱地址。
 */
function composeAccountOf(engine: MailEngine, value: unknown): string {
  const text = requireText(value, '缺少账号 id').trim()
  const accountId = text.startsWith('email://')
    ? text.slice('email://'.length).replace(/\/$/, '')
    : text
  if (engine.account(accountId)) return accountId
  const byEmail = engine
    .accountsList()
    .find(
      (account) => account.email.toLowerCase() === accountId.toLowerCase(),
    )
  if (byEmail) return byEmail.id
  throw new Error('邮件账号不存在')
}

/**
 * 只按换行分隔地址，避免姓名里的逗号/分号被拆成两个地址；
 * 命令行也接受字面量 `\n`，支持 `称呼 <addr>`。
 */
function composeAddressesOf(
  value: unknown,
  field: string,
): EmailAddress[] {
  if (value === undefined || value === null || value === '') return []
  if (typeof value !== 'string') throw new Error(`${field}格式不正确`)
  const items = value
    .split(/\r?\n|\\r\\n|\\n/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (items.length > 100) throw new Error(`${field}最多 100 个`)
  return items.map((item) => {
    const matched = item.match(/^(.*)<([^<>]+)>$/u)
    if (!matched) return { addr: item }
    const name = matched[1]!.trim().replace(/^["']|["']$/g, '')
    return { ...(name ? { name } : {}), addr: matched[2]!.trim() }
  })
}

async function draftInputOf(
  deps: EmailPageApiDeps,
  raw: Record<string, unknown>,
): Promise<DraftInput> {
  const id = optionalRecordId(raw['id'])
  const accountId = requireAccount(deps.engine, raw['accountId'])
  const inReplyTo = messageIdOf(raw['inReplyTo'], 'In-Reply-To')
  const references = referenceIdsOf(raw['references'])
  const to = draftAddressesOf(raw['to'], '收件人')
  const cc = draftAddressesOf(raw['cc'], '抄送')
  const bcc = draftAddressesOf(raw['bcc'], '密送')
  const subject = draftSubjectOf(raw['subject'])
  const bodyText = draftBodyOf(raw['bodyText'], '纯文本正文')
  const bodyHtml = draftBodyOf(raw['bodyHtml'], 'HTML 正文')
  const attachments = await draftAttachmentsOf(deps, raw['attachments'])
  return {
    ...(id ? { id } : {}),
    accountId,
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references.length > 0 ? { references } : {}),
    ...(to.length > 0 ? { to } : {}),
    ...(cc.length > 0 ? { cc } : {}),
    ...(bcc.length > 0 ? { bcc } : {}),
    ...(subject ? { subject } : {}),
    ...(bodyText !== undefined ? { bodyText } : {}),
    ...(bodyHtml !== undefined ? { bodyHtml } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  }
}

function draftAddressesOf(value: unknown, field: string): EmailAddress[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`${field}格式不正确`)
  if (value.length > 100) throw new Error(`${field}最多 100 个`)
  const result: EmailAddress[] = []
  for (const item of value) {
    let addr: string
    let name: string | undefined
    if (typeof item === 'string') {
      addr = item.trim()
    } else {
      const raw = objectOf(item)
      addr = optionalString(raw['addr'] ?? raw['address']) ?? ''
      name = limitedOptionalText(raw['name'], '称呼', 200)
    }
    if (!addr) throw new Error(`${field}缺少邮箱地址`)
    // 草稿允许未完成的地址；只拦控制字符与超长，发送时再做严格校验。
    // eslint-disable-next-line no-control-regex
    if (addr.length > 320 || /[\u0000-\u001f\u007f]/.test(addr)) {
      throw new Error(`${field}地址不合法`)
    }
    result.push({ ...(name ? { name } : {}), addr })
  }
  return result
}

function draftSubjectOf(value: unknown): string {
  const subject = limitedOptionalText(value, '主题', 998) ?? ''
  if (/[\r\n]/.test(subject)) throw new Error('主题不能包含换行')
  return subject
}

function draftBodyOf(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${field}格式不正确`)
  if (Buffer.byteLength(value, 'utf8') > MAX_BODY_HTML_BYTES) {
    throw new Error(`${field}超过 ${MAX_BODY_HTML_BYTES / 1024 / 1024} MB`)
  }
  return value
}

function messageIdOf(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new Error(`${field}格式不正确`)
  const text = value.trim()
  if (!/^<[^<>\r\n]+>$/.test(text) || text.length > 998) {
    throw new Error(`${field}格式不正确`)
  }
  return text
}

function referenceIdsOf(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return []
  if (!Array.isArray(value)) throw new Error('References 格式不正确')
  if (value.length > 50) throw new Error('References 最多 50 项')
  return value.map((item) => messageIdOf(item, 'References')!).filter(Boolean)
}

async function draftAttachmentsOf(
  deps: EmailPageApiDeps,
  value: unknown,
): Promise<DraftAttachment[]> {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('附件参数不正确')
  if (value.length > 20) throw new Error('附件最多 20 个')
  return await Promise.all(
    value.map(async (item) => {
      const raw = objectOf(item)
      const token = requireText(raw['token'], '附件 token 不能为空')
      const absolute = deps.files.resolveReadToken(token)
      if (
        absolute === resolve(deps.dataDir) ||
        absolute.startsWith(resolve(deps.dataDir) + sep)
      ) {
        throw new Error('不能使用插件数据目录内的文件')
      }
      const info = await lstat(absolute).catch(() => null)
      if (!info || info.isSymbolicLink() || !info.isFile()) {
        throw new Error('附件不是普通文件')
      }
      const name = limitedOptionalText(raw['name'], '附件名称', 200)
      const size = numberOrNull(raw['size'])
      return {
        path: absolute,
        ...(name ? { name } : {}),
        ...(size !== null && size >= 0 ? { size } : {}),
      }
    }),
  )
}

function optionalRecordId(value: unknown): string | undefined {
  const id = optionalString(value)
  if (!id) return undefined
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
    throw new Error('记录 id 格式不正确')
  }
  return id
}

function recordIdOf(value: unknown): string {
  const id = optionalRecordId(value)
  if (!id) throw new Error('缺少记录 id')
  return id
}

function requireEmail(value: unknown): string {
  const email = requireText(value, '请填写邮箱地址')
  if (
    email.length > 320 ||
    !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
  ) {
    throw new Error('邮箱地址格式不正确')
  }
  return email
}

function limitedOptionalText(
  value: unknown,
  field: string,
  max: number,
): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${field}格式不正确`)
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/\u0000/g, '').trim()
  if (!text) return undefined
  if (text.length > max) throw new Error(`${field}最多 ${max} 个字符`)
  return text
}

// ─── 输入解析 ────────────────────────────────────────────────────────

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {}
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function requireText(value: unknown, message: string): string {
  const text = optionalString(value)
  if (!text) throw new Error(message)
  return text
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function optionalLimit(value: unknown): number | undefined {
  const parsed = numberOrNull(value)
  return parsed === null ? undefined : parsed
}

function cursorOf(
  value: unknown,
): { date: number; uid: number } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const date = numberOrNull(raw['date'])
  const uid = numberOrNull(raw['uid'])
  if (date === null || uid === null || uid <= 0) return undefined
  return { date, uid }
}

function folderOf(value: unknown, fallback: string): string {
  const folder = optionalString(value)
  if (!folder) {
    if (fallback) return fallback
    throw new Error('缺少目标文件夹')
  }
  if (folder.length > 512) throw new Error('文件夹名称过长')
  return folder
}

function requireAccount(engine: MailEngine, value: unknown): string {
  const accountId = requireText(value, '缺少账号 id')
  if (!engine.account(accountId)) throw new Error('邮件账号不存在')
  return accountId
}

/** 只接受三个固定范围，避免页面用裸 limit 绕过窗口语义。 */
function bodyScopeOf(value: unknown): BodySyncScope {
  if (value === 'recent50' || value === 'recent200' || value === 'all') {
    return value
  }
  throw new Error('正文同步范围不正确')
}

function messageRefOf(value: unknown): MailRef {
  const text = requireText(value, '缺少邮件引用')
  const parsed = parseEmailRef(text)
  if (parsed?.type !== 'message') throw new Error('邮件引用格式不正确')
  return {
    accountId: parsed.accountId,
    folder: parsed.folder,
    uid: parsed.uid,
  }
}

function refsOf(value: unknown): MailRef[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('缺少邮件引用')
  }
  if (value.length > MAX_BATCH_REFS) {
    throw new Error(`一次最多操作 ${MAX_BATCH_REFS} 封邮件`)
  }
  const seen = new Set<string>()
  const refs: MailRef[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('邮件引用格式不正确')
    const parsed = parseEmailRef(item)
    if (parsed?.type !== 'message') {
      throw new Error('邮件引用格式不正确')
    }
    const key = `${parsed.accountId}\u0000${parsed.folder}\u0000${parsed.uid}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push({
      accountId: parsed.accountId,
      folder: parsed.folder,
      uid: parsed.uid,
    })
  }
  return refs
}

function searchQueryOf(
  engine: MailEngine,
  raw: Record<string, unknown>,
): MailQuery {
  const query: MailQuery = {}
  const accountIds = stringArrayOf(raw['accountIds'])
  if (accountIds) {
    for (const id of accountIds) {
      if (!engine.account(id)) throw new Error('邮件账号不存在')
    }
    query.accountIds = accountIds
  }
  const folders = stringArrayOf(raw['folders'])
  if (folders) query.folders = folders

  const text = optionalString(raw['text'])
  if (text) query.text = text.slice(0, MAX_SEARCH_TEXT)
  const from = optionalString(raw['from'])
  if (from) query.from = from.slice(0, MAX_SEARCH_TEXT)
  const subject = optionalString(raw['subject'])
  if (subject) query.subject = subject.slice(0, MAX_SEARCH_TEXT)

  const since = numberOrNull(raw['since'])
  if (since !== null) query.since = since
  const before = numberOrNull(raw['before'])
  if (before !== null) query.before = before
  if (raw['unreadOnly'] === true) query.unreadOnly = true
  if (raw['hasAttachments'] === true) query.hasAttachments = true

  const limit = optionalLimit(raw['limit'])
  if (limit !== undefined) query.limit = limit
  const cursor = cursorOf(raw['cursor'])
  if (cursor) query.cursor = cursor
  return query
}

function stringArrayOf(value: unknown): string[] | null {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) throw new Error('筛选条件格式不正确')
  const result = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
  if (result.length > 100) throw new Error('筛选条件过多')
  return result
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}
