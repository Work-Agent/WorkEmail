// ─── email:// 资源适配器 ─────────────────────────────────────────────
//
// 对宿主暴露 ls / find / read / grep：结构是账号 → 文件夹 → 邮件，
// 内容只给纯文本、附件元数据与已保存附件的 file:// 引用（不含 HTML、
// base64 与数据库路径）。
// 正文按需从 IMAP 取，普通附件 part 永不进入请求；正文与内嵌图片结果
// 写入本地 bodies/<uid>.json，同一封并发打开只发一次 FETCH。
//
// `payloadOf` 供页面 API 复用同一条下载/缓存链路，返回完整 payload。

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import {
  access,
  copyFile,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  FetchBodyPartQuery,
  FetchMessageObject,
  ImapFlow,
} from 'imapflow'
import type {
  Entry,
  Item,
  ListOptions,
  PluginContext,
  ReadOptions,
  ResourceAdapter,
  ResourceRoot,
} from '@work-studio/sdk'
import type {
  AttachmentMeta,
  BodyPartRef,
  CachedBody,
  EmailAddress,
  EmailBody,
  EmailBodyPayload,
  EmailInlineImage,
  EmailInlineImageSkipped,
  FetchLargeAttachmentsResult,
  InlineImageSkipReason,
  LargeAttachment,
  LoadedInlineImage,
  MailAccount,
  PendingInlineImage,
} from '../shared/types'
import { DEFAULT_ATTACHMENT_DIR } from '../shared/types'
import { textOfHtml } from './body-view'
import { sha256RegularFile } from './content-hash'
import { ensureDirectory } from './files'
import { decodePart, decodePartBytes } from './mime/body-decode'
import {
  normalizeBodyStructure,
  type NormalizedBody,
} from './mime/body-parts'
import {
  IMAGE_EXTENSIONS,
  inlineCandidateOf,
  inlineImageName,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_TOTAL_BYTES,
  normalizeContentId,
  pendingInlineImageOf,
  selectInlineImages,
  type InlineCandidate,
  type InlineSelection,
} from './mime/inline-image'
import { checkImage } from './mime/image-check'
import {
  extractLargeAttachments,
  largeAttachmentFileUrl,
  sanitizeEmailHtml,
} from './mime/sanitize'
import {
  buildReadText,
  MAX_READ_IMAGES,
  pageOf,
  type ReadImage,
  type ReadPage,
} from './read-page'
import { loadRemoteImage } from './remote-image'
import {
  DRAFTS_REF,
  draftRef,
  folderRef,
  isDraftsRef,
  messageRef,
  parseDraftsRef,
  parseEmailRef,
} from './ref'
import {
  inlineImageCacheRelativePath,
  remoteImageCacheRelativePath,
  type BodyCacheLike,
} from './store/body-cache'
import type {
  DraftAttachment,
  DraftRow,
  DraftsStore,
} from './store/local-store'
import {
  inlineResourceKey,
  largeResourceKey,
  remoteResourceKey,
} from './resource-keys'
import type {
  AttachmentRow,
  MailQuery,
  MailRef,
  MailSummary,
  MailStore,
  MessageResourceInput,
  MessageResourceKind,
  MessageResourceRow,
  MessageRow,
  Page,
} from './store/store'
import { contentHashOf } from './sync/sync'
import type { ImapConnection } from './sync/connection'

/** 单个正文 part 的编码字节上限。 */
const MAX_PART_FETCH_BYTES = 4 * 1024 * 1024
/** 内嵌图片每批 FETCH 数量。 */
const INLINE_BATCH_SIZE = 4
/**
 * 用户点击正文占位后按需加载的单张上限（解码后）。
 * 第一版先不改默认自动加载预算；这里沿用图片预览/另存链路的 5MB，
 * 保证加载后的图片还能直接另存。
 */
const MAX_ON_DEMAND_INLINE_IMAGE_BYTES = 5 * 1024 * 1024
/** 给助手的摘要文本上限；正文全文仍可从 read 拿到。 */
const MAX_GRAB_TEXT = 4000
/** find / grep 单次返回上限；框架还会再限一次总数。 */
const MAX_SEARCH_ITEMS = 100

/** 助手读附件：单附件上限，与写信附件保持一致。 */
const MAX_FETCH_ATTACHMENT_BYTES = 25 * 1024 * 1024
/** 助手读附件：单次调用总字节上限。 */
const MAX_FETCH_TOTAL_BYTES = 40 * 1024 * 1024
/** 助手读附件：单次调用最多处理的附件数。 */
const MAX_FETCH_ATTACHMENTS = 20
/**
 * 超大附件读取上限。超大附件本就不适合整块进 AI 上下文，超过这个
 * 大小提示用户自行下载；流式写盘时也按此上限截断。
 */
const MAX_FETCH_LARGE_ATTACHMENT_BYTES = 100 * 1024 * 1024
/** 超大附件文件流下载超时；服务商网盘可能比 IMAP 慢。 */
const LARGE_ATTACHMENT_TIMEOUT_MS = 10 * 60_000
/** 服务商下载页体积上限；正常模板只有几 KB。 */
const MAX_LARGE_ATTACHMENT_PAGE_BYTES = 256 * 1024
/** 下载页按 UA 返回模板；用常规浏览器 UA 请求文件流。 */
const LARGE_ATTACHMENT_UA =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
/** 单个附件的下载超时。 */
const ATTACHMENT_TIMEOUT_MS = 60_000
/** 落盘文件名上限（UTF-8 字节）；给候选前缀与文件系统留余量。 */
const MAX_ATTACHMENT_NAME_BYTES = 180

export interface MailBackend {
  readonly store: MailStore
  /** 本地草稿；未提供时 email://drafts 不可用（测试替身可省略）。 */
  readonly drafts?: DraftsStore
  /** 正文缓存文件；DB 只记录标记与字节数。 */
  readonly bodyCache: BodyCacheLike
  /** 插件临时目录；默认工作区落点先写这里再交给 ctx.fs。 */
  readonly tempDir: string
  /** 资源枚举用的账号清单（通常是已启用账号）。 */
  accounts(): MailAccount[]
  account(accountId: string): MailAccount | null
  /** 账号不存在、禁用或无密码时返回 null。 */
  connection(accountId: string): Promise<ImapConnection | null>
  /** 用户设置的附件下载目录；空串表示使用当前工作区默认目录。 */
  attachmentDir(): string
  log(message: string): void
}

/** 单个附件的下载结果；ref 是绝对 file:// 地址。 */
export interface FetchedAttachment {
  name: string
  part: string
  size: number
  contentType: string
  ref?: string
  error?: string
}

export interface FetchAttachmentsResult {
  attachments: FetchedAttachment[]
}

/** locate 结果里的普通附件：只报告本地是否有可读副本。 */
export interface LocatedAttachment {
  name: string
  part: string
  size: number
  contentType: string
  inline: boolean
  saved: boolean
  ref?: string
}

/** locate 结果里的超大附件：不返回服务商下载地址。 */
export interface LocatedLargeAttachment {
  index: number
  name: string
  sizeLabel?: string
  /** 本地副本大小；未保存时缺省。 */
  size?: number
  saved: boolean
  ref?: string
}

/**
 * 免授权定位结果：saved 表示磁盘上存在可读副本；ref 只在 saved 时出现。
 */
export interface LocateAttachmentsResult {
  ref: string
  attachments: LocatedAttachment[]
  largeAttachments: LocatedLargeAttachment[]
  pendingAttachments: number
  pendingLargeAttachments: number
}

/**
 * 反查匹配方式：
 * - path+hash：保存路径与文件内容哈希都命中；
 * - hash：仅内容哈希命中（文件被移动/重命名，或同内容出现在多封邮件）；
 * - path：文件当前不可读，仅按保存路径兜底（未校验内容）。
 */
export type LocatedSavedFileMatch = 'path+hash' | 'hash' | 'path'

/** 按本地保存路径/内容哈希反查到的资源及其来源邮件。 */
export interface LocatedSavedFile {
  /** 资源保存时记录的本地路径；已发送资源没有保存路径。 */
  savedPath?: string
  savedAt: number
  kind: MessageResourceKind
  name: string
  contentType?: string
  size?: number
  /** 记录的资源内容 SHA-256（旧数据可能没有）。 */
  contentSha256?: string
  match: LocatedSavedFileMatch
  /** 内容哈希已校验；仅路径兜底时为 false。 */
  verified: boolean
  email: {
    ref: string
    subject: string
    from: string
    date: number
    /** 来源邮件已移入回收站（软删）时为 true。 */
    deleted?: boolean
  }
}

export interface LocateSavedFileResult {
  path: string
  /**
   * 查询时按本地文件内容计算出的 SHA-256；文件不存在、不是普通文件或
   * 不可读时为 null（此时只能按路径兜底，结果 verified:false）。
   */
  contentHash: string | null
  /** 同一路径可能被不同资源先后保存覆盖；按匹配优先级与 savedAt 倒序。 */
  matches: LocatedSavedFile[]
}

/** 命令上下文里只依赖读文件与资源访问两件事。 */
type FetchContext = Pick<PluginContext, 'fs' | 'access'>

/** 正文资源登记所需的最小正文字段；CachedBody 与 EmailBody 都满足。 */
interface BodyResourcesSource {
  html?: string
  inlineImages?: EmailInlineImage[]
  inlineImagesPending?: PendingInlineImage[]
  inlineImagesSkipped?: EmailInlineImageSkipped[]
  fetchedAt?: number
}

interface FetchedFile {
  path: string
  ref: string
}

export class EmailTransport implements ResourceAdapter {
  private readonly inflight = new Map<string, Promise<FetchOutcome>>()
  /** 同一封邮件同一张图的并发点击共享一次下载。 */
  private readonly inlineImageInflight = new Map<
    string,
    Promise<LoadedInlineImage>
  >()
  /** 同一封邮件的正文缓存读改写串行执行，避免并发点击丢图。 */
  private readonly cacheWrites = new Map<string, Promise<unknown>>()
  /** 已把正文资源状态登记到 message_resources 的缓存版本，避免重复解析。 */
  private readonly resourcesSynced = new Set<string>()

  /** 同一邮件同一 part 的并发下载去重；多个窗口/命令共享一次 IMAP 请求。 */
  private readonly attachmentInflight = new Map<string, Promise<FetchedFile>>()

  private readonly backend: MailBackend

  constructor(backend: MailBackend) {
    this.backend = backend
  }

  // ─── ResourceAdapter ────────────────────────────────────────────

  /** 资源根自述：只讲结构与下钻方式，不含账号、正文或本地路径。 */
  describe(): ResourceRoot {
    return {
      root: 'email://',
      label: '邮件',
      summary:
        '只读。结构：账号 → 文件夹 → 邮件。账号 id 是内部 UUID，' +
        '必须先 ls(email://) 获取；文件夹 ref 由 ls(email://<account>) 获取；' +
        '本地草稿是独立的 email://drafts 目录（全部账号汇总，不带账号层级），' +
        'ls 列出草稿，read email://drafts/<id> 返回正文纯文本、内嵌图与附件引用；' +
        '删除本地草稿用 email.drafts.delete，不用 mail.delete；' +
        'grep 范围由 ref 决定：根=全部账号，账号=单账号，文件夹=单文件夹；' +
        'read 单封返回纯文本、附件元数据与可读附件的 file:// 引用。' +
        '带 ref 的附件可直接 read；不确定本地是否已保存时先用 ' +
        'email.attachment.locate（只读、免授权、不下载）查看 saved/ref；' +
        '确认没有可读副本再调用 email.attachment.fetch（参数 ref、part），' +
        '拿到返回的 ref 后再 read。' +
        '用户给出本地保存的图片/附件路径时，可用 email.saved.locate 按路径与文件内容 SHA-256 反查来源邮件。' +
        '下载会保存到用户的附件下载目录；未设置时保存在当前工作区的 ' +
        `${DEFAULT_ATTACHMENT_DIR} 目录。docx/pptx 的资源 read 直接返回内容；` +
        'pdf/xlsx 只返回元数据，需要再调用 pdf.read / xlsx.read。' +
        'inline 内嵌图不参与下载。',
      examples: [
        'ls email://',
        'ls email://<account>',
        'read email://<account>/INBOX/<uid>',
        'grep email://<account>/INBOX <query>',
        'ls email://drafts',
        'read email://drafts/<draftId>',
      ],
    }
  }

  /** 结构：email:// → 账号，email://<account> → 文件夹，…/<folder> → 邮件。 */
  async ls(ref: string, options?: ListOptions): Promise<Entry[]> {
    if (isRootRef(ref)) {
      return [
        ...this.backend.accounts().map((account) => ({
          name: account.label || account.email,
          type: 'dir' as const,
          ref: accountRef(account.id),
        })),
        // 本地草稿与账号并列；草稿箱本身没有账号层级。
        ...(this.backend.drafts
          ? [{ name: '本地草稿', type: 'dir' as const, ref: DRAFTS_REF }]
          : []),
      ]
    }
    const drafts = this.draftTargetOf(ref)
    if (drafts) {
      // 单条草稿没有下级；根目录列出全部账号的草稿。
      if (drafts.id !== null) return []
      const rows = await this.draftsOf().listDrafts(null)
      return rows
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(
          0,
          Math.min(options?.limit ?? MAX_SEARCH_ITEMS, MAX_SEARCH_ITEMS),
        )
        .map((row) => ({
          name: row.subject || '(无主题)',
          type: 'file' as const,
          modifiedAt: row.updatedAt,
          ref: draftRef(row.id),
        }))
    }
    const accountId = parseAccountRef(ref)
    if (accountId) {
      this.accountOf(accountId)
      const folders = await this.backend.store.listFolders(accountId)
      return folders.map((folder) => ({
        name: folder.name,
        type: 'dir' as const,
        ref: folderRef(accountId, folder.name),
        ...(folder.lastSyncAt ? { modifiedAt: folder.lastSyncAt } : {}),
      }))
    }
    const parsed = this.parseRef(ref)
    if (parsed.type !== 'folder') return []
    return this.messageEntries(parsed.accountId, parsed.folder, options?.limit)
  }

  async find(ref: string, query: string): Promise<Entry[]> {
    const page = await this.search(ref, query)
    return page.items.map((item) => ({
      name: item.subject || '(无主题)',
      type: 'file' as const,
      modifiedAt: item.date,
      ref: item.ref,
    }))
  }

  /**
   * 单封：本页正文 + 内嵌图 + 附件元数据；已保存且仍可读的附件带绝对
   * file:// 引用。HTML、附件字节与数据库路径仍留在逻辑层。
   */
  async read(ref: string, options?: ReadOptions): Promise<Item[]> {
    if (isRootRef(ref)) {
      return [
        ...this.backend.accounts().map((account) => ({
          locator: accountRef(account.id),
          ref: accountRef(account.id),
          type: 'account',
          title: account.label || account.email,
        })),
        ...(this.backend.drafts
          ? [
              {
                locator: DRAFTS_REF,
                ref: DRAFTS_REF,
                type: 'drafts',
                title: '本地草稿（全部账号）',
              },
            ]
          : []),
      ]
    }
    const drafts = this.draftTargetOf(ref)
    if (drafts) {
      if (drafts.id !== null) return this.readDraft(drafts.id, options)
      const rows = await this.draftsOf().listDrafts(null)
      return rows
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(
          0,
          Math.min(options?.limit ?? MAX_SEARCH_ITEMS, MAX_SEARCH_ITEMS),
        )
        .map((row) => this.draftItem(row))
    }
    const accountId = parseAccountRef(ref)
    if (accountId) {
      this.accountOf(accountId)
      const folders = await this.backend.store.listFolders(accountId)
      return folders.map((folder) => ({
        locator: folderRef(accountId, folder.name),
        ref: folderRef(accountId, folder.name),
        type: 'folder',
        title: folder.name,
        total: folder.totalCount,
        unread: folder.unreadCount,
      }))
    }
    const parsed = this.parseRef(ref)
    if (parsed.type === 'folder') {
      this.accountOf(parsed.accountId)
      const rows = await this.backend.store.listMessages(
        parsed.accountId,
        parsed.folder,
      )
      return rows
        .sort((a, b) => b.date - a.date)
        .slice(
          0,
          Math.min(options?.limit ?? MAX_SEARCH_ITEMS, MAX_SEARCH_ITEMS),
        )
        .map((row) => summaryItem(row))
    }
    // 资源 Item 只含正文文本、附件元数据与头信息，不含 HTML 或数据库
    // 路径。正文按阅读流分页：offset 是正文字符位移，内嵌图随其在正文
    // 中的位置进入本页，字节以宿主支持的 image 字段随结果返回。
    // 正文仍走首屏路径，本页未缓存的图片才逐张加载，不替详情页预取。
    const payload = await this.payloadFastOf(ref)
    const target: MailRef = {
      accountId: payload.accountId,
      folder: payload.folder,
      uid: payload.uid,
    }
    const rows = await this.backend.store.listAttachments(target)
    const reading = buildReadText(payload.body, payload.attachments)
    const page = pageOf(reading, {
      offset: options?.offset,
      limit: options?.limit,
    })
    const [images, refs, largeSaves] = await Promise.all([
      this.loadReadImages(ref, payload, page.images),
      readableAttachmentRefs(rows),
      this.readableLargeAttachmentSaves(target),
    ])
    return [
      readMessageItem(payload, refs, page, images, largeSaves),
      ...images.flatMap((image) => {
        const item = readImageItem(ref, image)
        return item ? [item] : []
      }),
    ]
  }

  /**
   * 免授权的只读定位：只查本地索引、正文缓存与已保存文件，不触发
   * IMAP，也不访问服务商下载页。助手在调用需要授权的 fetch 之前先用
   * 它确认本地是否已有可读副本，避免为一次纯本地复用弹授权卡。
   *
   * 只返回文件名、大小与 file:// 引用；savedPath、数据库路径与服务商
   * 下载地址都不进入结果。
   */
  async locateAttachments(ref: string): Promise<LocateAttachmentsResult> {
    const parsed = this.parseRef(ref)
    if (parsed.type !== 'message') {
      throw new Error('附件只能从单封邮件读取')
    }
    const target: MailRef = {
      accountId: parsed.accountId,
      folder: parsed.folder,
      uid: parsed.uid,
    }
    const summary = await this.messageOf(
      target.accountId,
      target.folder,
      target.uid,
    )
    const rows = await this.backend.store.listAttachments(target)
    // 正文缓存不存在时超大附件列表为空：正常流程先 read，缓存已写入。
    const [refs, largeSaves, cached] = await Promise.all([
      readableAttachmentRefs(rows),
      this.readableLargeAttachmentSaves(target),
      this.backend.bodyCache
        .read(target, summary.uidValidity)
        .catch(() => null),
    ])

    const attachments: LocatedAttachment[] = rows.map((row) => {
      // 内嵌图随正文返回，不进入保存链路，与 read 的语义保持一致。
      const readable = row.isInline ? undefined : refs.get(row.part)
      return {
        name: row.filename,
        part: row.part,
        size: row.size,
        contentType: row.contentType,
        inline: row.isInline,
        saved: readable !== undefined,
        ...(readable ? { ref: readable } : {}),
      }
    })

    const html = cached?.html
    const entries = html ? extractLargeAttachments(html) : []
    const largeAttachments: LocatedLargeAttachment[] = entries.map(
      (entry, index) => {
        // 稳定身份是下载页 URL 的 id 参数；解析失败按未保存处理。
        const { itemId } = parseLargeAttachmentUrl(entry.url)
        const saved = itemId ? largeSaves.get(itemId) : undefined
        return {
          index,
          name: entry.filename,
          ...(entry.sizeLabel ? { sizeLabel: entry.sizeLabel } : {}),
          ...(saved ? { size: saved.size } : {}),
          saved: saved !== undefined,
          ...(saved ? { ref: pathToFileURL(saved.path).href } : {}),
        }
      },
    )

    return {
      ref: messageRef(target.accountId, target.folder, target.uid),
      attachments,
      largeAttachments,
      pendingAttachments: attachments.filter(
        (item) => !item.inline && !item.ref,
      ).length,
      pendingLargeAttachments: largeAttachments.filter((item) => !item.ref)
        .length,
    }
  }

  /**
   * 按用户给出的本地路径反查来源邮件：计算当前文件内容 SHA-256，联合
   * message_resources 的 saved_path 与 content_sha256 匹配。只读本地状态，
   * 不访问网络，也不返回数据库/缓存/远程地址。
   *
   * 规则：
   * - 文件可读且算出 hash：只返回内容 hash 命中的行；同路径且同 hash 标记
   *   path+hash，其余 hash 命中标记 hash（移动/重命名或同内容多封）；路径
   *   命中但 hash 不符（含旧数据无 hash）的行丢弃。
   * - 文件不可读/不存在：按路径命中兜底，标记 path、verified:false。
   */
  async locateSavedFile(pathInput: string): Promise<LocateSavedFileResult> {
    const savedPath = normalizeSavedFilePath(pathInput)
    const contentHash = await sha256RegularFile(savedPath)
    const [pathRows, hashRows] = await Promise.all([
      this.backend.store.listResourcesBySavedPath(savedPath),
      contentHash
        ? this.backend.store.listResourcesByContentHash(contentHash)
        : Promise.resolve([] as MessageResourceRow[]),
    ])
    const rowIdentity = (row: MessageResourceRow): string =>
      `${row.accountId}\u0000${row.folder}\u0000${row.uid}\u0000${row.resourceKey}`
    const candidates = new Map<
      string,
      { row: MessageResourceRow; match: LocatedSavedFileMatch }
    >()
    if (contentHash) {
      for (const row of hashRows) {
        candidates.set(rowIdentity(row), { row, match: 'hash' })
      }
      for (const row of pathRows) {
        if (row.contentSha256 === contentHash) {
          candidates.set(rowIdentity(row), { row, match: 'path+hash' })
        }
      }
    } else {
      for (const row of pathRows) {
        candidates.set(rowIdentity(row), { row, match: 'path' })
      }
    }
    const priority: Record<LocatedSavedFileMatch, number> = {
      'path+hash': 0,
      hash: 1,
      path: 2,
    }
    const ordered = [...candidates.values()].sort((left, right) => {
      const byMatch = priority[left.match] - priority[right.match]
      if (byMatch !== 0) return byMatch
      const leftAt = left.row.savedAt ?? left.row.updatedAt
      const rightAt = right.row.savedAt ?? right.row.updatedAt
      return rightAt - leftAt || right.row.updatedAt - left.row.updatedAt
    })
    const matches: LocatedSavedFile[] = []
    for (const { row, match } of ordered) {
      const ref: MailRef = {
        accountId: row.accountId,
        folder: row.folder,
        uid: row.uid,
      }
      const active = await this.backend.store.getMessage(ref)
      const message =
        active ?? (await this.backend.store.getDeletedMessage(ref))
      if (!message) continue
      const contentType = row.contentType?.trim()
      const name = row.filename?.trim() || savedResourceNameOf(row.kind)
      const rowSavedPath =
        row.savedPath ??
        (match === 'path+hash' || match === 'path' ? savedPath : undefined)
      matches.push({
        ...(rowSavedPath ? { savedPath: rowSavedPath } : {}),
        savedAt: row.savedAt ?? row.updatedAt,
        kind: row.kind,
        name,
        ...(contentType ? { contentType } : {}),
        ...(row.size !== undefined ? { size: row.size } : {}),
        ...(row.contentSha256 ? { contentSha256: row.contentSha256 } : {}),
        match,
        verified: match !== 'path',
        email: {
          ref: messageRef(message.accountId, message.folder, message.uid),
          subject: message.subject || '(无主题)',
          from: formatAddress(message.from[0]),
          date: message.date,
          ...(active ? {} : { deleted: true }),
        },
      })
    }
    return { path: savedPath, contentHash, matches }
  }
  async grep(ref: string, query: string): Promise<Item[]> {
    const page = await this.search(ref, query)
    const items: Item[] = []
    for (const summary of page.items) {
      const row = await this.backend.store
        .getMessage({
          accountId: summary.accountId,
          folder: summary.folder,
          uid: summary.uid,
        })
        .catch(() => null)
      items.push({
        ...summaryItemFromSummary(summary),
        text: truncateText(row?.bodyText ?? summary.snippet ?? ''),
      })
    }
    return items
  }

  // ─── 正文读取 ────────────────────────────────────────────────────

  /** 页面 API 与资源读取共用的完整 payload；含 HTML 与内嵌图 data URL。 */
  async payloadOf(ref: string): Promise<EmailBodyPayload> {
    const parsed = this.parseRef(ref)
    if (parsed.type !== 'message') {
      throw new Error('邮件文件夹不支持直接读取')
    }
    const account = this.accountOf(parsed.accountId)
    const summary = await this.messageOf(
      parsed.accountId,
      parsed.folder,
      parsed.uid,
    )
    const startedAt = Date.now()
    const outcome = await this.bodyOf(account, parsed.folder, summary)
    this.backend.log(
      `正文完整读取：UID ${summary.uid} 完成（图片 ${outcome.body.inlineImages?.length ?? 0}，待加载 ${outcome.body.inlineImagesPending?.length ?? 0}，耗时 ${Date.now() - startedAt}ms）`,
    )
    return this.payloadFrom(parsed.accountId, parsed.folder, outcome)
  }

  /**
   * 详情页首屏使用的轻量 payload：正文一到就返回，内嵌图片列入
   * inlineImagesPending 由页面逐张加载。无缓存时才发正文 FETCH；
   * 缓存命中（包括上次没加载完的中间态）直接返回。
   * 资源 read 也走这条路径，由阅读流按页逐张加载本页需要的图片。
   */
  async payloadFastOf(ref: string): Promise<EmailBodyPayload> {
    const parsed = this.parseRef(ref)
    if (parsed.type !== 'message') {
      throw new Error('邮件文件夹不支持直接读取')
    }
    const account = this.accountOf(parsed.accountId)
    const summary = await this.messageOf(
      parsed.accountId,
      parsed.folder,
      parsed.uid,
    )
    const startedAt = Date.now()
    if (summary.bodyCached) {
      const cached = await this.backend.bodyCache
        .read(
          {
            accountId: parsed.accountId,
            folder: parsed.folder,
            uid: summary.uid,
          },
          summary.uidValidity,
        )
        .catch(() => null)
      if (cached) {
        // 缓存里的图片可能被手动删除；正文引用的 cid 仍在服务器结构中时
        // 重新放回待加载队列，避免直接显示“引用已失效”。
        const repaired = repairCachedInline(cached, summary.attachments)
        await this.syncBodyResources(
          { accountId: parsed.accountId, folder: parsed.folder, uid: summary.uid },
          summary.uidValidity,
          repaired,
          summary.attachments,
        )
        this.backend.log(
          `正文首屏：UID ${summary.uid} 缓存命中（图片 ${repaired.inlineImages?.length ?? 0}，待加载 ${repaired.inlineImagesPending?.length ?? 0}）`,
        )
        return this.payloadFrom(
          parsed.accountId,
          parsed.folder,
          { body: bodyOfCache(repaired), summary, structureUpdated: false },
        )
      }
    }
    const outcome = await this.fetchOnceFast(account, parsed.folder, summary)
    this.backend.log(
      `正文首屏：UID ${summary.uid} 正文就绪（待加载图片 ${outcome.body.inlineImagesPending?.length ?? 0}，耗时 ${Date.now() - startedAt}ms）`,
    )
    return this.payloadFrom(parsed.accountId, parsed.folder, outcome)
  }

  private payloadFrom(
    accountId: string,
    folder: string,
    outcome: FetchOutcome,
  ): EmailBodyPayload {
    const summary = outcome.summary
    return {
      schema: 1,
      accountId,
      folder,
      uid: summary.uid,
      uidValidity: summary.uidValidity,
      header: {
        messageId: summary.messageId,
        ...(summary.inReplyTo ? { inReplyTo: summary.inReplyTo } : {}),
        ...(summary.references ? { references: summary.references } : {}),
        subject: summary.subject,
        from: summary.from,
        to: summary.to,
        cc: summary.cc,
        date: summary.date,
      },
      body: outcome.body,
      flags: [...summary.flags],
      attachments: summary.attachments,
    }
  }

  /**
   * 本页图片：内嵌图与远程图都先复用本地缓存，其余走安全加载链路。
   * 远程图使用与页面相同的安全代理（外链 allowlist、SSRF 防护、真实
   * 位图校验、单张 5MB），成功后写入远程图缓存；单张失败只标记该图。
   * 整页按正文顺序共享单封 20MB 总量预算，超出的图标记为未发送。
   */
  private async loadReadImages(
    ref: string,
    payload: EmailBodyPayload,
    images: ReadImage[],
  ): Promise<ReadImageResult[]> {
    const mailRef: MailRef = {
      accountId: payload.accountId,
      folder: payload.folder,
      uid: payload.uid,
    }
    const cached = new Map(
      (payload.body.inlineImages ?? []).map((item) => [
        item.contentId.toLowerCase(),
        item,
      ]),
    )
    const results = new Map<number, ReadImageResult>()
    const budget = { used: 0 }

    // 内嵌图沿用并行加载；结果先写入映射，再按正文顺序统一核对预算。
    await Promise.all(
      images
        .filter((image) => image.remoteUrl === undefined)
        .map(async (image) => {
          if (!image.loadable) {
            results.set(image.index, { ...image })
            return
          }
          const local = cached.get(image.contentId.toLowerCase())
          if (local) {
            results.set(image.index, {
              ...image,
              contentType: local.contentType,
              size: local.size,
              dataUrl: local.dataUrl,
              mimeType: local.contentType,
            })
            return
          }
          try {
            const loaded = await this.loadInlineImage(ref, image.contentId)
            results.set(image.index, {
              ...image,
              contentType: loaded.contentType,
              size: loaded.size,
              dataUrl: loaded.dataUrl,
              mimeType: loaded.contentType,
            })
          } catch (error) {
            results.set(image.index, {
              ...image,
              reason: `图片加载失败：${describeError(error)}`,
            })
          }
        }),
    )
    for (const image of images) {
      if (image.remoteUrl !== undefined) continue
      const result = results.get(image.index) ?? { ...image }
      results.set(image.index, attachWithinReadBudget(result, budget))
    }

    // 远程图按正文顺序逐张处理：缓存命中直接复用；未命中才走安全下载器，
    // 成功下载后写入缓存（写失败不影响本次返回）。顺序处理既避免并发
    // 重复下载，也能在预算用完时停在网络请求之前。
    for (const image of images) {
      if (image.remoteUrl === undefined) continue
      if (budget.used >= MAX_INLINE_TOTAL_BYTES) {
        results.set(image.index, {
          ...image,
          reason: readOverTotalReason(),
        })
        continue
      }
      results.set(
        image.index,
        attachWithinReadBudget(
          await this.loadReadRemoteImage(mailRef, payload, image),
          budget,
        ),
      )
    }
    return images.map((image) => results.get(image.index) ?? { ...image })
  }

  private async loadReadRemoteImage(
    mailRef: MailRef,
    payload: EmailBodyPayload,
    image: ReadImage,
  ): Promise<ReadImageResult> {
    const url = image.remoteUrl ?? ''
    if (!image.loadable || !url) return { ...image }
    try {
      const cache = this.backend.bodyCache
      const cached = await cache
        .readRemoteImage(mailRef, payload.uidValidity, url)
        .catch(() => null)
      if (cached) {
        await this.recordRemoteResource(mailRef, payload.uidValidity, url, {
          cacheState: 'cached',
          contentType: cached.contentType,
          size: cached.size,
          fetchedAt: cached.fetchedAt,
        })
        return {
          ...image,
          contentType: cached.contentType,
          size: cached.size,
          dataUrl: cached.dataUrl,
          mimeType: cached.contentType,
        }
      }
      const loaded = await loadRemoteImage(url)
      const stored = await cache
        .writeRemoteImage(mailRef, payload.uidValidity, {
          url,
          contentType: loaded.contentType,
          size: loaded.size,
          dataUrl: loaded.dataUrl,
        })
        .catch(() => false)
      if (stored) {
        await this.recordRemoteResource(mailRef, payload.uidValidity, url, {
          cacheState: 'cached',
          contentType: loaded.contentType,
          size: loaded.size,
          fetchedAt: Date.now(),
        })
      } else {
        this.backend.log(
          `远程图片缓存写入失败：UID ${payload.uid} ${url}`,
        )
        await this.recordRemoteResource(mailRef, payload.uidValidity, url, {
          cacheState: 'failed',
          error: '远程图片缓存写入失败',
        })
      }
      return {
        ...image,
        contentType: loaded.contentType,
        size: loaded.size,
        dataUrl: loaded.dataUrl,
        mimeType: loaded.contentType,
      }
    } catch (error) {
      await this.recordRemoteResource(mailRef, payload.uidValidity, url, {
        cacheState: 'failed',
        error: describeError(error),
      })
      return {
        ...image,
        reason: `远程图片加载失败：${describeError(error)}`,
      }
    }
  }

  /** 远程图缓存状态登记到 message_resources；失败只记日志不影响图片返回。 */
  private async recordRemoteResource(
    ref: MailRef,
    uidValidity: number,
    url: string,
    state:
      | {
          cacheState: 'cached'
          contentType: string
          size: number
          fetchedAt: number
        }
      | { cacheState: 'failed'; error: string },
  ): Promise<void> {
    const base: MessageResourceInput = {
      resourceKey: remoteResourceKey(url),
      kind: 'remote',
      url,
    }
    const input: MessageResourceInput =
      state.cacheState === 'cached'
        ? {
            ...base,
            contentType: state.contentType,
            size: state.size,
            cachePath: remoteImageCacheRelativePath(ref, url),
            cacheState: 'cached',
            uidValidity,
            fetchedAt: state.fetchedAt,
            lastError: null,
          }
        : {
            ...base,
            cachePath: null,
            cacheState: 'failed',
            uidValidity,
            fetchedAt: null,
            lastError: state.error,
          }
    try {
      await this.backend.store.upsertResources(ref, [input])
    } catch (error) {
      this.backend.log(
        `远程图片资源状态写入失败：UID ${ref.uid} ${describeError(error)}`,
      )
    }
  }

  /**
   * 用户点击正文占位时按需加载一张内嵌图，并把结果写回正文缓存。
   * 不走默认的自动加载预算，但仍限制单张 5MB、像素和真实格式；
   * 缓存写失败时仍返回图片，由页面提示重开需要重新加载。
   */
  async loadInlineImage(
    ref: string,
    contentIdInput: string,
  ): Promise<LoadedInlineImage> {
    const parsed = this.parseRef(ref)
    if (parsed.type !== 'message') {
      throw new Error('邮件文件夹不支持直接读取')
    }
    const contentId = normalizeContentId(contentIdInput)
    if (!contentId || contentId.length > 998) {
      throw new Error('图片标识格式不正确')
    }
    const account = this.accountOf(parsed.accountId)
    const summary = await this.messageOf(
      parsed.accountId,
      parsed.folder,
      parsed.uid,
    )
    const key = `${parsed.accountId}\u0000${parsed.folder}\u0000${summary.uidValidity}\u0000${contentId.toLowerCase()}`
    const running = this.inlineImageInflight.get(key)
    if (running) return running
    const task = this.loadInlineImageOnce(
      account,
      parsed.folder,
      summary,
      contentId,
    )
      .catch((error: unknown) => {
        this.backend.log(
          `内嵌图按需加载失败：UID ${summary.uid} ${contentId}：${describeError(error)}`,
        )
        throw error
      })
      .finally(() => {
        this.inlineImageInflight.delete(key)
      })
    this.inlineImageInflight.set(key, task)
    return task
  }

  private async loadInlineImageOnce(
    account: MailAccount,
    folder: string,
    initial: MessageRow,
    contentId: string,
  ): Promise<LoadedInlineImage> {
    const ref: MailRef = { accountId: account.id, folder, uid: initial.uid }
    let summary = initial
    let cached = await this.backend.bodyCache
      .read(ref, summary.uidValidity)
      .catch(() => null)
    const cachedImage = findCachedInlineImage(cached, contentId)
    if (cachedImage) {
      this.backend.log(
        `内嵌图按需加载：UID ${summary.uid} ${contentId} 缓存命中`,
      )
      return { ...cachedImage, cached: true }
    }

    let attachment = findInlineAttachment(summary.attachments, contentId)
    if (!attachment) {
      // 索引可能缺少最新结构：走一次正文入口刷新，再重新读索引与缓存。
      await this.payloadOf(messageRef(account.id, folder, summary.uid))
      summary = await this.messageOf(account.id, folder, summary.uid)
      cached = await this.backend.bodyCache
        .read(ref, summary.uidValidity)
        .catch(() => null)
      const refreshed = findCachedInlineImage(cached, contentId)
      if (refreshed) return { ...refreshed, cached: true }
      attachment = findInlineAttachment(summary.attachments, contentId)
      if (!attachment) throw new Error('图片不存在或已不是内嵌图片')
    }

    const encodedLimit = encodedInlineImageLimit(
      MAX_ON_DEMAND_INLINE_IMAGE_BYTES,
    )
    const sizeLimit = MAX_ON_DEMAND_INLINE_IMAGE_BYTES / 1024 / 1024
    if (attachment.size > encodedLimit) {
      throw new Error(`图片超过 ${sizeLimit} MB，无法在正文加载`)
    }
    const part = attachment.part
    if (part.length > 64 || !/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
      throw new Error('图片标识格式不正确')
    }

    const connection = await this.backend.connection(account.id)
    if (!connection) throw new Error('邮件账号不可用')
    const response = await connection.withMailbox(folder, (client) =>
      client.fetchOne(
        summary.uid,
        {
          bodyParts: [
            { key: part.toUpperCase(), maxLength: encodedLimit + 1 },
          ],
        },
        { uid: true },
      ),
    )
    const raw =
      response === false
        ? undefined
        : bufferOf(response.bodyParts, part.toUpperCase())
    if (!raw) throw new Error('服务器未返回图片内容')
    if (raw.length >= encodedLimit + 1) {
      throw new Error(`图片超过 ${sizeLimit} MB，无法在正文加载`)
    }
    const decoded = decodePartBytes(raw, {
      encoding: attachment.encoding,
      maxBytes: MAX_ON_DEMAND_INLINE_IMAGE_BYTES,
    })
    if (decoded.truncated) {
      throw new Error(`图片超过 ${sizeLimit} MB，无法在正文加载`)
    }
    const checked = checkImage(decoded.bytes, attachment.contentType)
    if (checked.type === 'unsafe') {
      throw new Error('图片内容与声明类型不符')
    }
    if (checked.type === 'bomb') throw new Error('图片尺寸异常')

    const skipped = cached?.inlineImagesSkipped?.find(
      (item) =>
        typeof item.contentId === 'string' &&
        item.contentId.toLowerCase() === contentId.toLowerCase(),
    )
    const image: EmailInlineImage = {
      contentId,
      contentType: checked.contentType,
      size: decoded.bytes.length,
      ...(skipped?.alt ? { alt: skipped.alt } : {}),
      dataUrl: `data:${checked.contentType};base64,${decoded.bytes.toString('base64')}`,
    }
    const cachedOk = await this.cacheLoadedInlineImage(
      ref,
      summary.uidValidity,
      image,
    )
    this.backend.log(
      `内嵌图按需加载：UID ${summary.uid} ${contentId} 完成（${decoded.bytes.length} 字节，缓存=${cachedOk ? '是' : '否'}）`,
    )
    return { ...image, cached: cachedOk }
  }

  /**
   * 后台预取正文：走与 read 相同的下载、解码、缓存与落库链路，只是不
   * 构造给宿主的 payload。由用户手动触发的正文同步任务逐封调用。
   * 缓存或缓存标记写入失败时抛错，让任务计入失败而不是静默成功。
   */
  async prefetch(ref: MailRef): Promise<void> {
    const account = this.accountOf(ref.accountId)
    const summary = await this.messageOf(ref.accountId, ref.folder, ref.uid)
    await this.bodyOf(account, ref.folder, summary)
    // fetchBody 内部的 persist 已 await 完成；磁盘上没有缓存文件说明
    // 缓存写失败（persist 只记日志不抛错），让任务计入失败。
    const cached = await this.backend.bodyCache.read(ref, summary.uidValidity)
    if (!cached) throw new Error('正文缓存写入失败')
  }

  // ─── 附件读取 ────────────────────────────────────────────────────

  /**
   * 助手按需下载附件：已保存且可读的直接返回引用；缺失的写到用户设置的
   * 附件下载目录，未设置时写入当前工作区 emailAttachment。只处理单封邮件。
   *
   * 落点优先级：设置目录 → 原 saved_path（未设置目录且文件缺失但目录
   * 可用）→ 默认目录。目标目录写入失败直接报错，不静默改写到其他目录。
   *
   * 不传 part 时只处理普通附件；显式指定 part 时也允许下载内嵌图——
   * 内嵌图走正文缓存/按需加载，不走 IMAP part。
   */
  async fetchAttachments(
    ref: string,
    part: string | undefined,
    ctx: FetchContext,
  ): Promise<FetchAttachmentsResult> {
    const parsed = this.parseRef(ref)
    if (parsed.type !== 'message') {
      throw new Error('附件只能从单封邮件读取')
    }
    const summary = await this.messageOf(
      parsed.accountId,
      parsed.folder,
      parsed.uid,
    )

    // 从未打开过正文时本地索引里没有附件结构；复用正文链路补一次。
    let attachments = summary.attachments
    if (attachments.length === 0) {
      attachments = (await this.payloadOf(ref)).attachments
    }

    if (part !== undefined) {
      if (part.length > 64 || !/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
        throw new Error('附件标识格式不正确')
      }
      const target = attachments.find((item) => item.part === part)
      if (!target) throw new Error('附件不存在')
    }

    // 不传 part 时保持原有行为，只处理普通附件；显式指定 part 时允许内嵌图。
    const candidates = attachments.filter((item) =>
      part === undefined ? !item.isInline : item.part === part,
    )
    if (candidates.length === 0) return { attachments: [] }
    if (part === undefined && candidates.length > MAX_FETCH_ATTACHMENTS) {
      throw new Error(
        `一次最多下载 ${MAX_FETCH_ATTACHMENTS} 个附件；请指定 part 逐个读取`,
      )
    }

    const saved = await this.savedPathsOf(parsed)
    const results: FetchedAttachment[] = []
    let totalBytes = 0
    let budgetExceeded = false
    for (const attachment of candidates) {
      // 已有本地副本：只校验文件，不触发下载，也不计入本次总量。
      const local = await readableFilePath(saved.get(attachment.part))
      if (local) {
        results.push(fetchedItem(attachment, pathToFileURL(local).href))
        continue
      }
      if (attachment.size > MAX_FETCH_ATTACHMENT_BYTES) {
        results.push(
          fetchedIssue(
            attachment,
            `附件超过 ${MAX_FETCH_ATTACHMENT_BYTES / 1024 / 1024} MB，未下载`,
          ),
        )
        continue
      }
      if (
        budgetExceeded ||
        totalBytes + attachment.size > MAX_FETCH_TOTAL_BYTES
      ) {
        budgetExceeded = true
        results.push(
          fetchedIssue(
            attachment,
            `本次下载总量超过 ${MAX_FETCH_TOTAL_BYTES / 1024 / 1024} MB，未下载`,
          ),
        )
        continue
      }
      totalBytes += attachment.size
      try {
        results.push(
          attachment.isInline
            ? await this.fetchInlineAttachment(summary, attachment, ctx)
            : fetchedItem(
                attachment,
                (
                  await this.fetchOneAttachment(
                    summary,
                    attachment,
                    saved.get(attachment.part),
                    ctx,
                  )
                ).ref,
              ),
        )
      } catch (error) {
        this.backend.log(
          `附件「${attachment.filename || attachment.part}」下载失败：${describeError(error)}`,
        )
        results.push(fetchedIssue(attachment, describeError(error)))
      }
    }
    return { attachments: results }
  }

  /**
   * 页面「下载」单个普通附件：落到设置目录或工作区 emailAttachment。
   *
   * 与助手 attachment.fetch 共用下载与落点，但不套用助手的单次大小
   * 预算：页面一次只下一个，且用户点「下载」就是要文件本身。
   */
  async downloadAttachmentTo(
    ref: string,
    part: string,
    ctx: FetchContext,
  ): Promise<FetchAttachmentsResult> {
    const parsed = this.parseRef(ref)
    if (parsed.type !== 'message') {
      throw new Error('附件只能从单封邮件读取')
    }
    if (part.length > 64 || !/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
      throw new Error('附件标识格式不正确')
    }
    const summary = await this.messageOf(
      parsed.accountId,
      parsed.folder,
      parsed.uid,
    )
    // 从未打开过正文时本地索引里没有附件结构；复用正文链路补一次。
    let attachments = summary.attachments
    if (attachments.length === 0) {
      attachments = (await this.payloadOf(ref)).attachments
    }
    const attachment = attachments.find((item) => item.part === part)
    if (!attachment) throw new Error('附件不存在')

    const saved = await this.savedPathsOf(parsed)
    // 已有可读副本时直接复用，不重复下载。
    const local = await readableFilePath(saved.get(part))
    if (local) {
      return {
        attachments: [fetchedItem(attachment, pathToFileURL(local).href)],
      }
    }
    const result = attachment.isInline
      ? await this.fetchInlineAttachment(summary, attachment, ctx)
      : fetchedItem(
          attachment,
          (
            await this.fetchOneAttachment(
              summary,
              attachment,
              saved.get(part),
              ctx,
            )
          ).ref,
        )
    return { attachments: [result] }
  }

  /**
   * 助手/页面按需下载正文里的超大附件。
   *
   * 服务商下载页的脚本里有真实文件流地址；先按正文文件名构造并探测，
   * 失败时以下载页解析结果为准。取回字节后走与普通附件相同的落点
   * （设置目录 → 工作区 emailAttachment），已有同名同大小文件直接复用。
   * 下载由用户点击或助手授权触发，不做任何自动预取。
   */
  async fetchLargeAttachment(
    ref: string,
    index: number,
    ctx: FetchContext,
  ): Promise<FetchLargeAttachmentsResult> {
    const { payload, entry } = await this.largeAttachmentEntry(ref, index)
    const target: MailRef = {
      accountId: payload.accountId,
      folder: payload.folder,
      uid: payload.uid,
    }
    const { itemId } = parseLargeAttachmentUrl(entry.url)

    const meta: AttachmentMeta = {
      part: `large-${index}`,
      filename: entry.filename,
      contentType: 'application/octet-stream',
      size: 0,
      disposition: 'attachment',
      isInline: false,
    }

    // 先查保存记录：链接过期也不影响复用本地副本，且完全不访问网络。
    const local = itemId
      ? (await this.readableLargeAttachmentSaves(target)).get(itemId)
      : undefined
    if (local) {
      return largeAttachmentResult(
        index,
        meta,
        local.size,
        pathToFileURL(local.path).href,
      )
    }

    const configured = this.configuredAttachmentDir()
    const source = await this.largeAttachmentSource(entry)
    const existing = await this.existingLargeAttachment(
      meta,
      payload.uid,
      source.size,
      configured,
      ctx,
    )
    if (existing) {
      await this.persistLargeAttachmentSave(
        target,
        itemId,
        entry.filename,
        existing.size,
        existing.path,
      )
      return largeAttachmentResult(index, meta, existing.size, existing.ref)
    }

    const data = await this.downloadLargeAttachment(source)
    const file = configured
      ? await this.writeBytesToDirectory(data, meta, payload.uid, configured)
      : await this.writeBytesToWorkspace(data, meta, payload.uid, ctx)
    await this.persistLargeAttachmentSave(
      target,
      itemId,
      entry.filename,
      data.byteLength,
      file.path,
    )
    return largeAttachmentResult(index, meta, data.byteLength, file.ref)
  }

  /**
   * 另存超大附件：目标路径由页面经宿主 save token 解析而来。已有可读
   * 本地副本时直接复制（同路径直接返回），否则下载后原子写入；成功后
   * 把目标写成保存记录，供下次免下载复用。
   */
  async saveLargeAttachmentTo(
    ref: string,
    index: number,
    destination: string,
  ): Promise<{ name: string; size: number }> {
    const { payload, entry } = await this.largeAttachmentEntry(ref, index)
    const target: MailRef = {
      accountId: payload.accountId,
      folder: payload.folder,
      uid: payload.uid,
    }
    const { itemId } = parseLargeAttachmentUrl(entry.url)
    const existing = await stat(destination).catch(() => null)
    if (existing?.isDirectory()) throw new Error('保存路径是目录')

    const local = itemId
      ? (await this.readableLargeAttachmentSaves(target)).get(itemId)
      : undefined
    let size: number
    if (local && local.path === destination) {
      size = local.size
    } else if (local) {
      try {
        size = await copyToPath(local.path, destination)
      } catch (error) {
        this.backend.log(
          `超大附件本地副本复制失败，改为重新下载：${describeError(error)}`,
        )
        size = await this.downloadLargeAttachmentTo(entry, destination)
      }
    } else {
      size = await this.downloadLargeAttachmentTo(entry, destination)
    }

    await this.persistLargeAttachmentSave(
      target,
      itemId,
      entry.filename,
      size,
      destination,
    )
    return { name: entry.filename, size }
  }

  /** 下载超大附件并原子写入指定路径。 */
  private async downloadLargeAttachmentTo(
    entry: LargeAttachment,
    destination: string,
  ): Promise<number> {
    const source = await this.largeAttachmentSource(entry)
    const data = await this.downloadLargeAttachment(source)
    return writeBytesToPath(destination, data)
  }

  /** 页面与助手共用的条目解析：序号以正文超大附件列表为准。 */
  private async largeAttachmentEntry(
    ref: string,
    index: number,
  ): Promise<{ payload: EmailBodyPayload; entry: LargeAttachment }> {
    const parsed = this.parseRef(ref)
    if (parsed.type !== 'message') {
      throw new Error('超大附件只能从单封邮件读取')
    }
    if (!Number.isInteger(index) || index < 0) {
      throw new Error('超大附件序号不正确')
    }
    const payload = await this.payloadOf(ref)
    const entries = payload.body.html
      ? extractLargeAttachments(payload.body.html)
      : []
    const entry = entries[index]
    if (!entry) throw new Error('超大附件不存在')
    return { payload, entry }
  }

  /** 下载页 → 真实文件流地址与大小；正文文件名或服务商页面变化时都能兜住。 */
  private async largeAttachmentSource(
    entry: LargeAttachment,
  ): Promise<{ url: string; size?: number }> {
    const { validUrl, itemId } = parseLargeAttachmentUrl(entry.url)
    if (!validUrl) throw new Error('超大附件链接不正确')
    if (!itemId) throw new Error('超大附件链接不完整')

    // 1. 正文里的文件名通常与网盘一致，直接构造可省一次下载页请求。
    let url = largeAttachmentFileUrl(entry.filename, itemId)
    let probe = await this.probeLargeAttachment(url)
    if (!probe.ok) {
      // 2. 服务端可能重命名过文件；以下载页脚本里的地址为准重试。
      url = await this.resolveLargeAttachmentUrl(entry.url)
      probe = await this.probeLargeAttachment(url)
    }
    if (!probe.ok) {
      throw new Error('超大附件可能已过期或无法下载')
    }
    if (
      probe.size !== undefined &&
      probe.size > MAX_FETCH_LARGE_ATTACHMENT_BYTES
    ) {
      throw new Error(
        `超大附件超过 ${MAX_FETCH_LARGE_ATTACHMENT_BYTES / 1024 / 1024} MB，未下载`,
      )
    }
    return { url, ...(probe.size !== undefined ? { size: probe.size } : {}) }
  }

  private async probeLargeAttachment(
    url: string,
  ): Promise<{ ok: boolean; size?: number }> {
    try {
      const response = await fetch(url, {
        method: 'HEAD',
        redirect: 'follow',
        headers: { 'user-agent': LARGE_ATTACHMENT_UA },
        signal: AbortSignal.timeout(ATTACHMENT_TIMEOUT_MS),
      })
      if (!response.ok || !isLargeAttachmentResponse(response)) {
        return { ok: false }
      }
      const length = Number(response.headers.get('content-length'))
      return {
        ok: true,
        ...(Number.isFinite(length) && length >= 0 ? { size: length } : {}),
      }
    } catch {
      return { ok: false }
    }
  }

  /** 下载页脚本：downloadUrl = "/attachment/gdown/<名>?itemid=" + encodeURIComponent(id)。 */
  private async resolveLargeAttachmentUrl(
    pageUrl: string,
  ): Promise<string> {
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(),
      ATTACHMENT_TIMEOUT_MS,
    )
    try {
      const response = await fetch(pageUrl, {
        redirect: 'follow',
        headers: { 'user-agent': LARGE_ATTACHMENT_UA },
        signal: controller.signal,
      })
      if (!response.ok) throw new Error('超大附件下载页不可用')
      const text = await response.text()
      if (text.length > MAX_LARGE_ATTACHMENT_PAGE_BYTES) {
        throw new Error('超大附件下载页异常')
      }
      const match =
        /var\s+downloadUrl\s*=\s*"([^"]+)"\s*\+\s*encodeURIComponent\("([^"]+)"\)/.exec(
          text,
        )
      if (!match?.[1] || !match[2]) {
        throw new Error('超大附件下载页结构已变化')
      }
      const base = new URL(match[1].replace(/\\\//g, '/'), pageUrl)
      // 页面被篡改时也不能把请求引到第三方域名。
      if (base.origin !== new URL(pageUrl).origin) {
        throw new Error('超大附件下载页返回了异常地址')
      }
      return `${base.href}${encodeURIComponent(match[2].replace(/\\\//g, '/'))}`
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error('超大附件下载页请求超时')
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /** 流式下载到临时文件并校验大小；超过读取上限立即中止。 */
  private async downloadLargeAttachment(source: {
    url: string
    size?: number
  }): Promise<Uint8Array> {
    await ensureDirectory(this.backend.tempDir)
    const temporary = join(
      this.backend.tempDir,
      `large-${randomUUID()}.part`,
    )
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(),
      LARGE_ATTACHMENT_TIMEOUT_MS,
    )
    let received = 0
    try {
      const response = await fetch(source.url, {
        redirect: 'follow',
        headers: { 'user-agent': LARGE_ATTACHMENT_UA },
        signal: controller.signal,
      })
      if (!response.ok || !response.body) {
        throw new Error('超大附件下载失败')
      }
      if (!isLargeAttachmentResponse(response)) {
        throw new Error('超大附件可能已过期或无法下载')
      }
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.byteLength
          if (received > MAX_FETCH_LARGE_ATTACHMENT_BYTES) {
            callback(
              new Error(
                `超大附件超过 ${MAX_FETCH_LARGE_ATTACHMENT_BYTES / 1024 / 1024} MB，未下载`,
              ),
            )
            return
          }
          callback(null, chunk)
        },
      })
      const stream = createWriteStream(temporary, {
        flags: 'wx',
        mode: 0o600,
      })
      await pipeline(
        Readable.fromWeb(
          response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
        ),
        limit,
        stream,
        { signal: controller.signal },
      )
      const saved = await stat(temporary)
      if (source.size !== undefined && saved.size !== source.size) {
        throw new Error('超大附件下载不完整')
      }
      return await readFile(temporary)
    } catch (error) {
      if (controller.signal.aborted) throw new Error('超大附件下载超时')
      throw error
    } finally {
      clearTimeout(timer)
      await unlink(temporary).catch(() => undefined)
    }
  }

  /** 目标目录或工作区已有同名同大小文件时直接复用，避免重复下载。 */
  private async existingLargeAttachment(
    attachment: AttachmentMeta,
    uid: number,
    size: number | undefined,
    configured: string | null,
    ctx: FetchContext,
  ): Promise<(FetchedFile & { size: number }) | null> {
    if (size === undefined || size <= 0) return null
    for (const candidate of attachmentNameCandidates(attachment, uid)) {
      if (configured) {
        const target = join(configured, candidate)
        const found = await stat(target).catch(() => null)
        if (found?.isFile() && found.size === size) {
          return { path: target, ref: pathToFileURL(target).href, size }
        }
        continue
      }
      const found = await findWorkspaceFile(ctx, candidate)
      if (found && found.size === size) {
        return { path: fileURLToPath(found.ref), ref: found.ref, size }
      }
    }
    return null
  }

  /** 同一邮件同一 part 共享一次下载；key 带 uidValidity，避免 UID 复用。 */
  private fetchOneAttachment(
    summary: MessageRow,
    attachment: AttachmentMeta,
    savedPath: string | undefined,
    ctx: FetchContext,
  ): Promise<FetchedFile> {
    const key = [
      summary.accountId,
      summary.folder,
      summary.uidValidity,
      attachment.part,
    ].join('\u0000')
    const running = this.attachmentInflight.get(key)
    if (running) return running
    const task = this.downloadAttachment(
      summary,
      attachment,
      savedPath,
      ctx,
    ).finally(() => this.attachmentInflight.delete(key))
    this.attachmentInflight.set(key, task)
    return task
  }

  /**
   * 内嵌图按 part 下载：字节来自正文缓存或按需加载，落点与普通附件一致。
   * 文件名优先取附件原始名，缺失时用占位名并补扩展名。
   */
  private async fetchInlineAttachment(
    summary: MessageRow,
    attachment: AttachmentMeta,
    ctx: FetchContext,
  ): Promise<FetchedAttachment> {
    if (!attachment.contentId) {
      throw new Error('服务器未提供图片标识')
    }
    const ref = messageRef(summary.accountId, summary.folder, summary.uid)
    const loaded = await this.loadInlineImage(ref, attachment.contentId)
    const block = imageBlockOf(loaded.dataUrl)
    if (!block) throw new Error('图片数据格式不支持')
    const bytes = Buffer.from(block.data, 'base64')
    if (bytes.byteLength !== loaded.size) {
      throw new Error('图片数据不完整')
    }
    const extension = IMAGE_EXTENSIONS[loaded.contentType] ?? 'bin'
    const named: AttachmentMeta = {
      ...attachment,
      filename: inlineImageName(attachment.filename, extension),
    }
    const configured = this.configuredAttachmentDir()
    const file = configured
      ? await this.writeBytesToDirectory(bytes, named, summary.uid, configured)
      : await this.writeBytesToWorkspace(bytes, named, summary.uid, ctx)
    return {
      name: named.filename,
      part: attachment.part,
      size: bytes.byteLength,
      contentType: loaded.contentType,
      ref: file.ref,
    }
  }

  private async downloadAttachment(
    summary: MessageRow,
    attachment: AttachmentMeta,
    savedPath: string | undefined,
    ctx: FetchContext,
  ): Promise<FetchedFile> {
    const ref: MailRef = {
      accountId: summary.accountId,
      folder: summary.folder,
      uid: summary.uid,
    }

    // 1. 用户设置的下载目录优先：设置变更后，即使索引里还留着旧的
    //    saved_path，新下载也应落在当前设置的目录。写入失败直接报错，
    //    不静默换到其他目录。
    const configured = this.configuredAttachmentDir()
    if (configured) {
      const path = await this.downloadToDirectory(
        summary,
        attachment,
        configured,
      )
      await this.markSaved(ref, attachment.part, path)
      return { path, ref: pathToFileURL(path).href }
    }

    // 2. 未设置目录时，原路径文件已丢失但目录仍可用：写回上次保存的位置。
    //    文件本身仍存在（例如只是无读权限）时不要覆盖，交给后面的落点。
    if (savedPath && isAbsolute(savedPath)) {
      const existing = await stat(savedPath).catch(() => null)
      if (!existing && (await isDirectory(dirname(savedPath)))) {
        try {
          const path = await this.downloadToPath(summary, attachment, savedPath)
          await this.markSaved(ref, attachment.part, path)
          return { path, ref: pathToFileURL(path).href }
        } catch (error) {
          this.backend.log(
            `附件写回原路径失败，改用默认目录：${describeError(error)}`,
          )
        }
      }
    }

    // 3. 默认：当前工作区 emailAttachment，经 ctx.fs / ctx.access 完成。
    const file = await this.downloadToWorkspace(summary, attachment, ctx)
    await this.markSaved(ref, attachment.part, file.path)
    return file
  }

  /** 写回原路径：目标目录内临时文件 + rename；不覆盖刚出现的同名文件。 */
  private async downloadToPath(
    summary: MessageRow,
    attachment: AttachmentMeta,
    destination: string,
  ): Promise<string> {
    const temporary = `${destination}.part-${randomBytes(6).toString('hex')}`
    try {
      await this.downloadTo(summary, attachment, temporary)
      const existing = await stat(destination).catch(() => null)
      if (existing) {
        if (!existing.isFile()) throw new Error('保存路径是目录')
        // 用户可能刚手动保存过；内容来自同一 part，直接复用。
        await unlink(temporary).catch(() => undefined)
        return destination
      }
      await rename(temporary, destination)
      return destination
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }

  /** 自定义目录：先建目录，再按候选名避让，rename 前二次确认不覆盖。 */
  private async downloadToDirectory(
    summary: MessageRow,
    attachment: AttachmentMeta,
    directory: string,
  ): Promise<string> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = join(
      directory,
      `.part-${randomBytes(6).toString('hex')}`,
    )
    try {
      const bytes = await this.downloadTo(summary, attachment, temporary)
      const candidates = attachmentNameCandidates(attachment, summary.uid)
      for (const candidate of candidates) {
        const target = join(directory, candidate)
        const existing = await stat(target).catch(() => null)
        if (existing) {
          if (existing.isFile() && existing.size === bytes) {
            await unlink(temporary).catch(() => undefined)
            return target
          }
          continue
        }
        // rename 会覆盖；落点最终确认一次，避免和用户刚放下的文件撞名。
        const appeared = await stat(target).catch(() => null)
        if (appeared) {
          if (appeared.isFile() && appeared.size === bytes) {
            await unlink(temporary).catch(() => undefined)
            return target
          }
          continue
        }
        await rename(temporary, target)
        return target
      }
      throw new Error('同名文件已存在，未覆盖')
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }

  /**
   * 默认目录：先写到插件临时区，再以相对 ref 交给宿主写入当前工作区，
   * 最后用 ctx.access.find 取绝对 file:// 引用并校验大小。
   */
  private async downloadToWorkspace(
    summary: MessageRow,
    attachment: AttachmentMeta,
    ctx: FetchContext,
  ): Promise<FetchedFile> {
    // 启动时已建好临时目录；这里再确保一次，防运行期被外部清理。
    await ensureDirectory(this.backend.tempDir)
    const temporary = join(
      this.backend.tempDir,
      `attachment-${randomUUID()}.part`,
    )
    try {
      const bytes = await this.downloadTo(summary, attachment, temporary)
      const data = await readFile(temporary)
      if (data.byteLength !== bytes) throw new Error('附件临时文件不完整')
      return await this.writeBytesToWorkspace(
        data,
        attachment,
        summary.uid,
        ctx,
      )
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }

  /** 已有字节写当前工作区 emailAttachment：候选名避让并校验写入大小。 */
  private async writeBytesToWorkspace(
    data: Uint8Array,
    attachment: AttachmentMeta,
    uid: number,
    ctx: FetchContext,
  ): Promise<FetchedFile> {
    for (const candidate of attachmentNameCandidates(attachment, uid)) {
      const found = await findWorkspaceFile(ctx, candidate)
      if (found) {
        if (found.size === data.byteLength) {
          return {
            path: fileURLToPath(found.ref),
            ref: found.ref,
          }
        }
        // 同名但大小不同：可能是上次中断留下的残文件，换候选名。
        continue
      }
      await ctx.fs.write(`${DEFAULT_ATTACHMENT_DIR}/${candidate}`, data)
      const written = await findWorkspaceFile(ctx, candidate)
      if (!written) throw new Error('附件写入工作区后未找到')
      if (written.size !== data.byteLength) {
        throw new Error('附件写入工作区后大小不完整')
      }
      return {
        path: fileURLToPath(written.ref),
        ref: written.ref,
      }
    }
    throw new Error('同名文件已存在，未覆盖')
  }

  /** 已有字节写用户设置的下载目录：候选名避让，临时文件 rename 避免半截。 */
  private async writeBytesToDirectory(
    data: Uint8Array,
    attachment: AttachmentMeta,
    uid: number,
    directory: string,
  ): Promise<FetchedFile> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = join(
      directory,
      `.part-${randomBytes(6).toString('hex')}`,
    )
    try {
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
      for (const candidate of attachmentNameCandidates(attachment, uid)) {
        const target = join(directory, candidate)
        const existing = await stat(target).catch(() => null)
        if (existing) {
          if (existing.isFile() && existing.size === data.byteLength) {
            return { path: target, ref: pathToFileURL(target).href }
          }
          continue
        }
        // rename 会覆盖；落点最终确认一次，避免和用户刚放下的文件撞名。
        const appeared = await stat(target).catch(() => null)
        if (appeared) {
          if (appeared.isFile() && appeared.size === data.byteLength) {
            return { path: target, ref: pathToFileURL(target).href }
          }
          continue
        }
        await rename(temporary, target)
        return { path: target, ref: pathToFileURL(target).href }
      }
      throw new Error('同名文件已存在，未覆盖')
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }

  /** 流式下载到指定文件；超时或超限时抛错，由调用方清理临时文件。 */
  private async downloadTo(
    summary: MessageRow,
    attachment: AttachmentMeta,
    destination: string,
  ): Promise<number> {
    const connection = await this.backend.connection(summary.accountId)
    if (!connection) {
      throw new Error('邮件账号不可用，请检查账号是否启用及密码是否已保存')
    }
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(),
      ATTACHMENT_TIMEOUT_MS,
    )
    try {
      await connection.withMailbox(summary.folder, async (client) => {
        const response = await client.download(
          summary.uid,
          attachment.part,
          { uid: true },
        )
        if (!response || !response.content) {
          throw new Error('服务器未返回附件内容')
        }
        const stream = createWriteStream(destination, {
          flags: 'wx',
          mode: 0o600,
        })
        try {
          await pipeline(response.content, stream, {
            signal: controller.signal,
          })
        } catch (error) {
          response.content.destroy()
          throw error
        }
      })
    } catch (error) {
      if (controller.signal.aborted) throw new Error('附件下载超时')
      throw error
    } finally {
      clearTimeout(timer)
    }
    const saved = await stat(destination)
    if (saved.size > MAX_FETCH_ATTACHMENT_BYTES) {
      throw new Error(
        `附件超过 ${MAX_FETCH_ATTACHMENT_BYTES / 1024 / 1024} MB`,
      )
    }
    return saved.size
  }

  private async savedPathsOf(ref: MailRef): Promise<Map<string, string>> {
    const rows = await this.backend.store.listAttachments(ref)
    const paths = new Map<string, string>()
    for (const row of rows) {
      if (row.savedPath) paths.set(row.part, row.savedPath)
    }
    return paths
  }

  /**
   * 超大附件保存记录 → 可读副本。DB 读失败降级为空表：定位是只读
   * 辅助路径，不能因为存储异常阻断 read。记录的 size 非零时严格比对
   * 文件大小，被替换或截断的副本按未保存处理。
   */
  private async readableLargeAttachmentSaves(
    ref: MailRef,
  ): Promise<Map<string, { path: string; size: number }>> {
    const saves = await this.backend.store
      .listLargeAttachmentSaves(ref)
      .catch((error: unknown) => {
        this.backend.log(
          `超大附件保存记录读取失败：${describeError(error)}`,
        )
        return []
      })
    const entries: Array<[string, { path: string; size: number }]> = []
    for (const row of saves) {
      const info = await readableFileInfo(row.savedPath)
      if (!info) continue
      if (row.size > 0 && info.size !== row.size) continue
      entries.push([row.itemId, info])
    }
    return new Map(entries)
  }

  /** 保存记录写失败只记日志：文件已落盘，不能因记录问题回滚结果。 */
  private async persistLargeAttachmentSave(
    ref: MailRef,
    itemId: string,
    filename: string,
    size: number,
    savedPath: string,
  ): Promise<void> {
    if (!itemId) return
    // 记录实际落盘文件字节的内容哈希；文件不可读时忽略，不阻断保存。
    const contentSha256 = await sha256RegularFile(savedPath)
    await this.backend.store
      .setLargeAttachmentSaved({
        ref,
        itemId,
        filename,
        size,
        savedPath,
        ...(contentSha256 ? { contentSha256 } : {}),
      })
      .catch((error: unknown) => {
        this.backend.log(`超大附件保存记录写入失败：${describeError(error)}`)
      })
  }

  private configuredAttachmentDir(): string | null {
    const raw = this.backend.attachmentDir().trim()
    if (!raw) return null
    if (!isAbsolute(raw)) {
      this.backend.log(`附件下载目录不是绝对路径，按默认目录处理：${raw}`)
      return null
    }
    return raw
  }

  private async markSaved(
    ref: MailRef,
    part: string,
    path: string,
  ): Promise<void> {
    const contentSha256 = await sha256RegularFile(path)
    await this.backend.store
      .setAttachmentSaved(
        ref,
        part,
        path,
        contentSha256 ?? undefined,
      )
      .catch((error: unknown) => {
        this.backend.log(`附件保存路径写入失败：${describeError(error)}`)
      })
  }

  // ─── 结构枚举与检索 ──────────────────────────────────────────────

  private async messageEntries(
    accountId: string,
    folder: string,
    limit?: number,
  ): Promise<Entry[]> {
    this.accountOf(accountId)
    const rows = await this.backend.store.listMessages(accountId, folder)
    return rows
      .sort((a, b) => b.date - a.date)
      .slice(0, Math.min(limit ?? MAX_SEARCH_ITEMS, MAX_SEARCH_ITEMS))
      .map((row) => ({
        name: row.subject || '(无主题)',
        type: 'file' as const,
        size: row.size,
        ...(row.date ? { modifiedAt: row.date } : {}),
        ref: messageRef(accountId, folder, row.uid),
      }))
  }

  /** 检索范围由 ref 决定：根 = 全部账号，账号 = 该账号，文件夹 = 该文件夹。 */
  private async search(ref: string, query: string): Promise<Page<MailSummary>> {
    const text = query.trim()
    if (!text) throw new Error('搜索内容不能为空')
    // 本地草稿不在邮件索引里；明确报错，避免落到账号解析后说“账号不存在”。
    if (isDraftsRef(ref)) {
      throw new Error('本地草稿不支持搜索；请用 ls email://drafts 查看草稿列表')
    }
    const filters: MailQuery = { text, limit: MAX_SEARCH_ITEMS }
    if (!isRootRef(ref)) {
      const accountId = parseAccountRef(ref)
      if (accountId) {
        this.accountOf(accountId)
        filters.accountIds = [accountId]
      } else {
        const parsed = this.parseRef(ref)
        this.accountOf(parsed.accountId)
        filters.accountIds = [parsed.accountId]
        if (parsed.type === 'folder') filters.folders = [parsed.folder]
      }
    }
    return this.backend.store.search(filters)
  }

  // ─── 正文读取 ────────────────────────────────────────────────────

  private async bodyOf(
    account: MailAccount,
    folder: string,
    summary: MessageRow,
  ): Promise<FetchOutcome> {
    if (summary.bodyCached) {
      const cached = await this.backend.bodyCache.read(
        { accountId: account.id, folder, uid: summary.uid },
        summary.uidValidity,
      )
      if (cached) {
        // 渐进式缓存只拉了部分图片，或缓存图片被手动删除：完整读取
        // 先把缺失图片补齐再返回。
        const repaired = repairCachedInline(cached, summary.attachments)
        if (repaired.inlineImagesPending?.length) {
          return this.completeCachedBody(account, folder, summary, repaired)
        }
        await this.syncBodyResources(
          { accountId: account.id, folder, uid: summary.uid },
          summary.uidValidity,
          repaired,
          summary.attachments,
        )
        return {
          body: bodyOfCache(repaired),
          summary,
          structureUpdated: false,
        }
      }
    }
    return this.fetchOnce(account, folder, summary)
  }

  private fetchOnce(
    account: MailAccount,
    folder: string,
    summary: MessageRow,
  ): Promise<FetchOutcome> {
    const key = `${account.id}\u0000${folder}\u0000${summary.uidValidity}\u0000${summary.uid}`
    const running = this.inflight.get(key)
    if (running) return running
    const task = this.fetchBody(account, folder, summary).finally(() => {
      this.inflight.delete(key)
    })
    this.inflight.set(key, task)
    return task
  }

  /** 首屏路径单独去重：不能与完整读取共享 Promise，否则会拿到未补图的正文。 */
  private fetchOnceFast(
    account: MailAccount,
    folder: string,
    summary: MessageRow,
  ): Promise<FetchOutcome> {
    const key = `${account.id}\u0000${folder}\u0000${summary.uidValidity}\u0000${summary.uid}\u0000fast`
    const running = this.inflight.get(key)
    if (running) return running
    const task = this.fetchBodyFast(account, folder, summary).finally(() => {
      this.inflight.delete(key)
    })
    this.inflight.set(key, task)
    return task
  }

  private async fetchBody(
    account: MailAccount,
    folder: string,
    summary: MessageRow,
  ): Promise<FetchOutcome> {
    const connection = await this.backend.connection(account.id)
    if (!connection) {
      throw new Error('邮件账号不可用：请检查账号是否启用以及密码是否已保存')
    }
    const outcome = await connection.withMailbox(folder, (client) =>
      this.fetchBodyInMailbox(client, summary),
    )
    await this.persist(account.id, folder, outcome)
    return outcome
  }

  /** 正文先返回：跳过内嵌图 FETCH，把候选写进缓存供后续逐张加载。 */
  private async fetchBodyFast(
    account: MailAccount,
    folder: string,
    summary: MessageRow,
  ): Promise<FetchOutcome> {
    const connection = await this.backend.connection(account.id)
    if (!connection) {
      throw new Error('邮件账号不可用：请检查账号是否启用以及密码是否已保存')
    }
    const outcome = await connection.withMailbox(folder, (client) =>
      this.fetchBodyInMailbox(client, summary, true),
    )
    await this.persist(account.id, folder, outcome)
    return outcome
  }

  /**
   * 中间态缓存补齐：只拉 inlineImagesPending 里的图片，不重下正文。
   * 离线或补齐失败时退回带加载占位的正文，保证正文仍可读。
   */
  private async completeCachedBody(
    account: MailAccount,
    folder: string,
    summary: MessageRow,
    cached: CachedBody,
  ): Promise<FetchOutcome> {
    const pending = cached.inlineImagesPending ?? []
    if (!cached.html || pending.length === 0) {
      return { body: bodyOfCache(cached), summary, structureUpdated: false }
    }
    try {
      const connection = await this.backend.connection(account.id)
      if (!connection) throw new Error('邮件账号不可用')
      const selection: InlineSelection = {
        candidates: pending.map(inlineCandidateOf),
        skipped: cached.inlineImagesSkipped ?? [],
      }
      const fetched = await connection.withMailbox(folder, (client) =>
        this.fetchInlineImages(client, summary.uid, selection),
      )
      const images = mergeInlineImages(
        cached.inlineImages ?? [],
        fetched.images,
      )
      const skipped = dedupeSkipped(fetched.skipped)
      const body: EmailBody = {
        text: cached.text,
        ...(cached.html ? { html: cached.html } : {}),
        ...(images.length > 0 ? { inlineImages: images } : {}),
        ...(skipped.length > 0 ? { inlineImagesSkipped: skipped } : {}),
        textTruncated: cached.textTruncated,
        htmlTruncated: cached.htmlTruncated,
        ...(cached.htmlOmitted ? { htmlOmitted: cached.htmlOmitted } : {}),
        ...(skipped.length > 0 ? { inlineImagesOmitted: true } : {}),
      }
      await this.persist(account.id, folder, {
        body,
        summary,
        structureUpdated: false,
      })
      return { body, summary, structureUpdated: false }
    } catch (error) {
      this.backend.log(`内嵌图片补齐失败：${describeError(error)}`)
      return { body: bodyOfCache(cached), summary, structureUpdated: false }
    }
  }

  private async fetchBodyInMailbox(
    client: ImapFlow,
    summary: MessageRow,
    deferInlineImages = false,
  ): Promise<FetchOutcome> {
    let current = summary
    let bodyParts = summary.bodyParts
    let attachments = summary.attachments
    let singlePart = summary.singlePart === true
    let structureUpdated = false

    // 索引里没有任何结构信息时补一次 BODYSTRUCTURE（纯附件邮件也会走这里）。
    if (bodyParts.length === 0 && attachments.length === 0) {
      const refreshed = await this.refreshStructure(client, current)
      if (refreshed) {
        current = refreshed.summary
        bodyParts = refreshed.bodyParts
        attachments = refreshed.attachments
        singlePart = refreshed.singlePart
        structureUpdated = true
      }
    }

    let wanted = pickBodyParts(bodyParts)
    let buffers = await this.tryFetchParts(
      client,
      current.uid,
      wanted,
      singlePart,
    )
    let missing = wanted.filter(
      (part) => !bufferOf(buffers, fetchKeyOf(part, singlePart)),
    )
    if (missing.length > 0) {
      // part 与索引不一致：重取一次结构再试一次，仍失败则降级为空正文。
      const refreshed = await this.refreshStructure(client, current)
      if (refreshed) {
        const nextWanted = pickBodyParts(refreshed.bodyParts)
        const nextBuffers = await this.tryFetchParts(
          client,
          current.uid,
          nextWanted,
          refreshed.singlePart,
        )
        if (nextBuffers && nextBuffers.size > 0) {
          current = refreshed.summary
          bodyParts = refreshed.bodyParts
          attachments = refreshed.attachments
          singlePart = refreshed.singlePart
          structureUpdated = true
          wanted = nextWanted
          buffers = nextBuffers
          missing = []
        }
      }
    }
    if (missing.length > 0) {
      this.backend.log(
        `正文 part 缺失，按空正文降级：${current.uid}`,
      )
    }

    const textPart = wanted.find((part) => part.type === 'text/plain')
    const htmlPart = wanted.find((part) => part.type === 'text/html')
    const textBuffer = textPart
      ? bufferOf(buffers, fetchKeyOf(textPart, singlePart))
      : undefined
    const htmlBuffer = htmlPart
      ? bufferOf(buffers, fetchKeyOf(htmlPart, singlePart))
      : undefined

    let text = ''
    let textTruncated = false
    if (textPart && textBuffer) {
      const decoded = decodePart(textBuffer, {
        encoding: textPart.encoding,
        charset: textPart.charset,
        maxBytes: MAX_PART_FETCH_BYTES,
      })
      text = decoded.text
      textTruncated =
        decoded.truncated || textPart.size > MAX_PART_FETCH_BYTES
    }

    let html: string | undefined
    let htmlTruncated = false
    let htmlOmitted: EmailBody['htmlOmitted']
    if (htmlPart && htmlBuffer) {
      const decoded = decodePart(htmlBuffer, {
        encoding: htmlPart.encoding,
        charset: htmlPart.charset,
        maxBytes: MAX_PART_FETCH_BYTES,
      })
      htmlTruncated =
        decoded.truncated || htmlPart.size > MAX_PART_FETCH_BYTES
      if (htmlTruncated) {
        // 半截 HTML 不展示，页面改用纯文本并提示。
        htmlOmitted = 'too_large'
      } else {
        html = decoded.text
      }
    } else if (htmlPart) {
      htmlOmitted = 'offline'
    }

    let inlineImages: EmailInlineImage[] = []
    let inlineImagesPending: PendingInlineImage[] = []
    let inlineImagesSkipped: EmailInlineImageSkipped[] = []
    if (html) {
      const selection = selectInlineImages(html, attachments)
      if (deferInlineImages) {
        inlineImagesPending = selection.candidates.map(pendingInlineImageOf)
        inlineImagesSkipped = selection.skipped
      } else {
        const fetched = await this.fetchInlineImages(
          client,
          current.uid,
          selection,
        )
        inlineImages = fetched.images
        inlineImagesSkipped = fetched.skipped
      }
    }

    // 只有 HTML 的邮件也要落一份纯文本：cache、DB 的 body_text、sidecar、
    // FTS 都直接用这份文本，不能只靠详情页的 htmlToText 兜底。
    if (!text.trim() && html) {
      const sanitized = sanitizeEmailHtml(html, {
        inlineImages,
        inlineImagesSkipped,
        ...(inlineImagesPending.length > 0
          ? { inlineImagesPending }
          : {}),
      })
      if (sanitized.html) text = textOfHtml(sanitized.html)
    }

    const body: EmailBody = {
      text,
      ...(html ? { html } : {}),
      ...(inlineImages.length > 0 ? { inlineImages } : {}),
      ...(inlineImagesPending.length > 0 ? { inlineImagesPending } : {}),
      ...(inlineImagesSkipped.length > 0 ? { inlineImagesSkipped } : {}),
      textTruncated,
      htmlTruncated,
      ...(htmlOmitted ? { htmlOmitted } : {}),
      ...(inlineImagesSkipped.length > 0
        ? { inlineImagesOmitted: true }
        : {}),
    }
    return { body, summary: current, structureUpdated }
  }

  /** 重新取 BODYSTRUCTURE 并归一化；失败返回 null，不打断打开流程。 */
  private async refreshStructure(
    client: ImapFlow,
    summary: MessageRow,
  ): Promise<StructureRefresh | null> {
    let response: FetchMessageObject | false
    try {
      response = await client.fetchOne(
        summary.uid,
        { bodyStructure: true },
        { uid: true },
      )
    } catch (error) {
      this.backend.log(`BODYSTRUCTURE 获取失败：${describeError(error)}`)
      return null
    }
    if (response === false || !response.bodyStructure) return null
    const normalized = normalizeBodyStructure(response.bodyStructure)
    const contentHash = contentHashOf({
      messageId: summary.messageId,
      inReplyTo: summary.inReplyTo ?? '',
      subject: summary.subject,
      from: summary.from,
      to: summary.to,
      cc: summary.cc,
      date: summary.date,
      size: summary.size,
      body: normalized,
    })
    return {
      ...normalized,
      summary: {
        ...summary,
        attachments: normalized.attachments,
        bodyParts: normalized.bodyParts,
        hasAttachment: normalized.hasAttachment,
        singlePart: normalized.singlePart,
        contentHash,
        bodyCached: false,
        bodyBytes: 0,
      },
    }
  }

  private async tryFetchParts(
    client: ImapFlow,
    uid: number,
    parts: BodyPartRef[],
    singlePart: boolean,
  ): Promise<Map<string, Buffer> | null> {
    if (parts.length === 0) return new Map()
    try {
      const response = await client.fetchOne(
        uid,
        { bodyParts: parts.map((part) => requestOf(part, singlePart)) },
        { uid: true },
      )
      if (!response) return new Map()
      return response.bodyParts ?? new Map()
    } catch (error) {
      this.backend.log(`正文 part FETCH 失败：${describeError(error)}`)
      return null
    }
  }

  /** 只拉正文实际引用、类型安全且在预算内的内嵌图片。 */
  private async fetchInlineImages(
    client: ImapFlow,
    uid: number,
    selection: InlineSelection,
  ): Promise<{
    images: EmailInlineImage[]
    skipped: EmailInlineImageSkipped[]
  }> {
    const images: EmailInlineImage[] = []
    const skipped = [...selection.skipped]
    const candidates = selection.candidates
    let fetchedBytes = 0

    for (
      let offset = 0;
      offset < candidates.length;
      offset += INLINE_BATCH_SIZE
    ) {
      const batch = candidates.slice(offset, offset + INLINE_BATCH_SIZE)
      const requests: FetchBodyPartQuery[] = []
      const byKey = new Map<string, InlineCandidate>()

      for (const candidate of batch) {
        const remaining = MAX_INLINE_TOTAL_BYTES - fetchedBytes
        if (remaining <= 0) {
          // 总量已满，后续单张并不一定大。
          skipped.push(skipOf(candidate, 'over_total'))
          continue
        }
        const key = candidate.part.toUpperCase()
        if (byKey.has(key)) continue
        byKey.set(key, candidate)
        requests.push({
          key,
          maxLength: Math.min(MAX_INLINE_IMAGE_BYTES + 1, remaining + 1),
        })
      }
      if (requests.length === 0) continue

      let response: FetchMessageObject | false
      try {
        response = await client.fetchOne(
          uid,
          { bodyParts: requests },
          { uid: true },
        )
      } catch (error) {
        this.backend.log(`内嵌图片 FETCH 失败：${describeError(error)}`)
        for (const candidate of byKey.values()) {
          skipped.push(skipOf(candidate, 'fetch_failed'))
        }
        continue
      }

      for (const [key, candidate] of byKey) {
        const raw = bufferOf(response ? response.bodyParts : undefined, key)
        if (!raw) {
          skipped.push(skipOf(candidate, 'missing'))
          continue
        }
        fetchedBytes += raw.length
        const request = requests.find((item) => item.key === key)
        const maxLength = request?.maxLength ?? MAX_INLINE_IMAGE_BYTES + 1
        if (raw.length >= maxLength) {
          // maxLength 被总量剩余预算压低时是总量超限，否则才是单张超限。
          skipped.push(
            skipOf(
              candidate,
              maxLength < MAX_INLINE_IMAGE_BYTES + 1
                ? 'over_total'
                : 'over_budget',
              raw.length,
            ),
          )
          continue
        }
        const decoded = decodePartBytes(raw, {
          encoding: candidate.encoding,
          maxBytes: MAX_INLINE_IMAGE_BYTES,
        })
        if (decoded.truncated) {
          skipped.push(skipOf(candidate, 'over_budget', raw.length))
          continue
        }
        const checked = checkImage(decoded.bytes, candidate.contentType)
        if (checked.type === 'unsafe') {
          skipped.push(skipOf(candidate, 'unsafe_type', raw.length))
          continue
        }
        if (checked.type === 'bomb') {
          skipped.push(skipOf(candidate, 'pixel_bomb', raw.length))
          continue
        }
        images.push({
          contentId: candidate.contentId,
          contentType: checked.contentType,
          size: decoded.bytes.length,
          ...(candidate.alt ? { alt: candidate.alt } : {}),
          dataUrl: `data:${checked.contentType};base64,${decoded.bytes.toString('base64')}`,
        })
      }

      if (fetchedBytes >= MAX_INLINE_TOTAL_BYTES) {
        for (const rest of candidates.slice(offset + INLINE_BATCH_SIZE)) {
          // 整封总量用完，剩余图片转为可点击占位。
          skipped.push(skipOf(rest, 'over_total'))
        }
        break
      }
    }
    return { images, skipped }
  }

  /**
   * 把单张已加载的内嵌图合并进正文缓存；同封邮件的写操作串行，
   * 避免两张图并发点击时互相覆盖。缓存本身不存在时返回 false：
   * 正文先返回的路径已经先写过缓存，不需要也不应从队列内重入正文入口。
   */
  private cacheLoadedInlineImage(
    ref: MailRef,
    uidValidity: number,
    image: EmailInlineImage,
  ): Promise<boolean> {
    const key = `${ref.accountId}\u0000${ref.folder}\u0000${ref.uid}`
    return this.enqueueCacheWrite(key, async () => {
      const current = await this.backend.bodyCache
        .read(ref, uidValidity)
        .catch(() => null)
      if (!current?.html) return false

      // 手动编辑缓存可能留下缺 contentId 的条目，写回时直接丢弃。
      const images = (current.inlineImages ?? []).filter(
        (item) =>
          typeof item.contentId === 'string' && item.contentId.length > 0,
      )
      const index = images.findIndex(
        (item) =>
          item.contentId.toLowerCase() === image.contentId.toLowerCase(),
      )
      if (index >= 0) images[index] = image
      else images.push(image)
      const skipped = (current.inlineImagesSkipped ?? []).filter(
        (item) =>
          typeof item.contentId === 'string' &&
          item.contentId.length > 0 &&
          item.contentId.toLowerCase() !== image.contentId.toLowerCase(),
      )
      const pending = (current.inlineImagesPending ?? []).filter(
        (item) =>
          typeof item.contentId === 'string' &&
          item.contentId.length > 0 &&
          item.contentId.toLowerCase() !== image.contentId.toLowerCase(),
      )
      const {
        inlineImagesSkipped: _skipped,
        inlineImagesPending: _pending,
        inlineImagesOmitted: _omitted,
        fetchedAt: _fetchedAt,
        ...rest
      } = current
      const fetchedAt = Date.now()
      const next: CachedBody = {
        ...rest,
        inlineImages: images,
        ...(pending.length > 0 ? { inlineImagesPending: pending } : {}),
        ...(skipped.length > 0
          ? { inlineImagesSkipped: skipped, inlineImagesOmitted: true }
          : {}),
        fetchedAt,
      }
      try {
        const bytes = await this.backend.bodyCache.write(ref, next)
        await this.backend.store
          .setBodyCache(ref, true, bytes)
          .catch((error: unknown) => {
            this.backend.log(
              `正文缓存标记写入失败：${describeError(error)}`,
            )
          })
        await this.recordInlineResource(ref, uidValidity, image, fetchedAt)
        return true
      } catch (error) {
        this.backend.log(
          `内嵌图片缓存写入失败：${describeError(error)}`,
        )
        await this.recordInlineFailure(
          ref,
          uidValidity,
          image,
          describeError(error),
        )
        return false
      }
    })
  }

  /** 同一封邮件的缓存读改写串行执行，前一次失败不阻塞后一次。 */
  private enqueueCacheWrite<T>(
    key: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.cacheWrites.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const guard = run.catch(() => undefined)
    this.cacheWrites.set(key, guard)
    void guard.finally(() => {
      if (this.cacheWrites.get(key) === guard) {
        this.cacheWrites.delete(key)
      }
    })
    return run
  }

  /**
   * 返回缓存文件是否写入成功；调用方据此决定是否需要抛错。
   * 与逐张写回共用同一封邮件的写队列，避免读改写互相覆盖。
   */
  private persist(
    accountId: string,
    folder: string,
    outcome: FetchOutcome,
  ): Promise<boolean> {
    const key = `${accountId}\u0000${folder}\u0000${outcome.summary.uid}`
    return this.enqueueCacheWrite(key, () =>
      this.persistOnce(accountId, folder, outcome),
    )
  }

  private async persistOnce(
    accountId: string,
    folder: string,
    outcome: FetchOutcome,
  ): Promise<boolean> {
    const { body, summary, structureUpdated } = outcome
    const ref: MailRef = { accountId, folder, uid: summary.uid }
    if (structureUpdated) {
      await this.backend.store
        .upsertMessages([summary])
        .catch((error: unknown) => {
          this.backend.log(
            `索引结构更新失败：${describeError(error)}`,
          )
        })
    }
    // 首屏路径可能与完整读取并发；中间态不能覆盖已有的完整缓存。
    const existing = await this.backend.bodyCache
      .read(ref, summary.uidValidity)
      .catch(() => null)
    if (
      existing &&
      !existing.inlineImagesPending?.length &&
      body.inlineImagesPending?.length
    ) {
      return true
    }
    const fetchedAt = Date.now()
    const cached: CachedBody = {
      schema: 3,
      uidValidity: summary.uidValidity,
      text: body.text,
      ...(body.html ? { html: body.html } : {}),
      ...(body.inlineImages ? { inlineImages: body.inlineImages } : {}),
      ...(body.inlineImagesPending?.length
        ? { inlineImagesPending: body.inlineImagesPending }
        : {}),
      ...(body.inlineImagesSkipped
        ? { inlineImagesSkipped: body.inlineImagesSkipped }
        : {}),
      textTruncated: body.textTruncated,
      htmlTruncated: body.htmlTruncated,
      ...(body.htmlOmitted ? { htmlOmitted: body.htmlOmitted } : {}),
      ...(body.inlineImagesOmitted ? { inlineImagesOmitted: true } : {}),
      fetchedAt,
    }
    let bytes: number
    try {
      bytes = await this.backend.bodyCache.write(ref, cached)
    } catch (error) {
      // 缓存写失败不影响本次打开；下次会重新拉取。
      this.backend.log(`正文缓存写入失败：${describeError(error)}`)
      return false
    }
    await this.backend.store
      .setBodyCache(ref, true, bytes)
      .catch((error: unknown) => {
        this.backend.log(`正文缓存标记写入失败：${describeError(error)}`)
      })
    await this.syncBodyResources(
      ref,
      summary.uidValidity,
      cached,
      summary.attachments,
    )
    try {
      await this.backend.store.setBodyText(ref, body.text)
    } catch (error) {
      this.backend.log(`正文摘要写入失败：${describeError(error)}`)
    }
    return true
  }

  /**
   * 把正文缓存里的内嵌图、远程图与超大附件登记到 message_resources。
   * 内嵌图以磁盘缓存为准同步 cache_state；远程图/超大附件只补元数据，
   * 不覆盖已有缓存状态与保存路径。所有失败只记日志，不阻断正文链路。
   */
  private async syncBodyResources(
    ref: MailRef,
    uidValidity: number,
    body: BodyResourcesSource,
    attachments: AttachmentMeta[],
  ): Promise<void> {
    const syncKey = `${ref.accountId}\u0000${ref.folder}\u0000${ref.uid}\u0000${uidValidity}\u0000${body.fetchedAt ?? 0}`
    if (this.resourcesSynced.has(syncKey)) return
    try {
      const items = await this.buildBodyResourceInputs(
        ref,
        uidValidity,
        body,
        attachments,
      )
      if (items.length > 0) {
        await this.backend.store.upsertResources(ref, items)
      }
      this.resourcesSynced.add(syncKey)
    } catch (error) {
      this.backend.log(
        `正文资源状态登记失败：UID ${ref.uid} ${describeError(error)}`,
      )
    }
  }

  private async buildBodyResourceInputs(
    ref: MailRef,
    uidValidity: number,
    body: BodyResourcesSource,
    attachments: AttachmentMeta[],
  ): Promise<MessageResourceInput[]> {
    const items: MessageResourceInput[] = []
    const existing = await this.backend.store.listResources(ref, 'inline')
    const inlineMeta = new Map<string, AttachmentMeta>()
    for (const attachment of attachments) {
      if (!attachment.isInline || !attachment.contentId) continue
      const contentId = normalizeContentId(attachment.contentId)
      if (!contentId) continue
      inlineMeta.set(inlineResourceKey(contentId), attachment)
    }
    const touchedInline = new Set<string>()
    for (const image of body.inlineImages ?? []) {
      const contentId = normalizeContentId(image.contentId ?? '')
      if (!contentId) continue
      const key = inlineResourceKey(contentId)
      if (touchedInline.has(key)) continue
      touchedInline.add(key)
      const meta = inlineMeta.get(key)
      items.push({
        resourceKey: key,
        kind: 'inline',
        contentId,
        contentType: image.contentType,
        size: image.size,
        ...(meta?.part ? { part: meta.part } : {}),
        ...(meta?.filename ? { filename: meta.filename } : {}),
        ...(meta?.disposition ? { disposition: meta.disposition } : {}),
        ...(meta?.encoding ? { encoding: meta.encoding } : {}),
        cachePath: inlineImageCacheRelativePath(ref, contentId),
        cacheState: 'cached',
        uidValidity,
        fetchedAt: body.fetchedAt ?? Date.now(),
        lastError: null,
      })
    }
    const markNotLoaded = (
      contentIdInput: string,
      details: {
        part?: string
        contentType?: string
        size?: number
        encoding?: string
      },
    ): void => {
      const contentId = normalizeContentId(contentIdInput)
      if (!contentId) return
      const key = inlineResourceKey(contentId)
      if (touchedInline.has(key)) return
      touchedInline.add(key)
      items.push({
        resourceKey: key,
        kind: 'inline',
        contentId,
        ...(details.part ? { part: details.part } : {}),
        ...(details.contentType ? { contentType: details.contentType } : {}),
        ...(details.size !== undefined ? { size: details.size } : {}),
        ...(details.encoding ? { encoding: details.encoding } : {}),
        cachePath: null,
        cacheState: 'none',
        uidValidity: null,
        fetchedAt: null,
        lastError: null,
      })
    }
    for (const pending of body.inlineImagesPending ?? []) {
      markNotLoaded(pending.contentId, {
        part: pending.part,
        contentType: pending.contentType,
        size: pending.reportedSize,
        encoding: pending.encoding,
      })
    }
    for (const skipped of body.inlineImagesSkipped ?? []) {
      markNotLoaded(skipped.contentId, {
        ...(skipped.part ? { part: skipped.part } : {}),
        contentType: skipped.contentType,
        size: skipped.size,
      })
    }
    // 磁盘上不再保留的内嵌图清掉缓存路径与状态，保留附件元数据。
    for (const row of existing) {
      if (touchedInline.has(row.resourceKey)) continue
      touchedInline.add(row.resourceKey)
      items.push({
        resourceKey: row.resourceKey,
        kind: 'inline',
        cachePath: null,
        cacheState: 'none',
        uidValidity: null,
        fetchedAt: null,
        lastError: null,
      })
    }
    if (body.html) {
      const pending = body.inlineImagesPending ?? []
      const sanitized = sanitizeEmailHtml(body.html, {
        inlineImages: body.inlineImages ?? [],
        inlineImagesSkipped: body.inlineImagesSkipped ?? [],
        ...(pending.length > 0 ? { inlineImagesPending: pending } : {}),
        stripLargeAttachments: true,
      })
      const remoteSeen = new Set<string>()
      for (const image of sanitized.remoteImages) {
        const url = image.src
        if (!url || remoteSeen.has(url)) continue
        remoteSeen.add(url)
        items.push({
          resourceKey: remoteResourceKey(url),
          kind: 'remote',
          url,
        })
      }
      const largeSeen = new Set<string>()
      for (const entry of sanitized.largeAttachments) {
        const { itemId } = parseLargeAttachmentUrl(entry.url)
        if (!itemId || largeSeen.has(itemId)) continue
        largeSeen.add(itemId)
        items.push({
          resourceKey: largeResourceKey(itemId),
          kind: 'large',
          itemId,
          filename: entry.filename,
          url: entry.url,
        })
      }
    }
    return items
  }

  private async recordInlineResource(
    ref: MailRef,
    uidValidity: number,
    image: EmailInlineImage,
    fetchedAt: number,
  ): Promise<void> {
    const contentId = normalizeContentId(image.contentId)
    if (!contentId) return
    try {
      await this.backend.store.upsertResources(ref, [
        {
          resourceKey: inlineResourceKey(contentId),
          kind: 'inline',
          contentId,
          contentType: image.contentType,
          size: image.size,
          cachePath: inlineImageCacheRelativePath(ref, contentId),
          cacheState: 'cached',
          uidValidity,
          fetchedAt,
          lastError: null,
        },
      ])
    } catch (error) {
      this.backend.log(
        `内嵌图片资源状态写入失败：UID ${ref.uid} ${describeError(error)}`,
      )
    }
  }

  private async recordInlineFailure(
    ref: MailRef,
    uidValidity: number,
    image: EmailInlineImage,
    message: string,
  ): Promise<void> {
    const contentId = normalizeContentId(image.contentId)
    if (!contentId) return
    const key = inlineResourceKey(contentId)
    try {
      const existing = await this.backend.store
        .listResources(ref, 'inline')
        .catch(() => [])
      if (existing.some((row) => row.resourceKey === key && row.cacheState === 'cached')) {
        return
      }
      await this.backend.store.upsertResources(ref, [
        {
          resourceKey: key,
          kind: 'inline',
          contentId,
          contentType: image.contentType,
          size: image.size,
          cachePath: null,
          cacheState: 'failed',
          uidValidity,
          fetchedAt: null,
          lastError: message,
        },
      ])
    } catch (error) {
      this.backend.log(
        `内嵌图片资源状态写入失败：UID ${ref.uid} ${describeError(error)}`,
      )
    }
  }

  // ─── 本地草稿 ────────────────────────────────────────────────────

  /**
   * 草稿根与单条草稿的分流；非草稿引用返回 undefined。
   * 必须在账号解析之前调用，否则 `email://drafts` 会被当成账号 id。
   */
  private draftTargetOf(ref: string): { id: string | null } | undefined {
    if (!isDraftsRef(ref)) return undefined
    const parsed = parseDraftsRef(ref)
    if (!parsed) throw new Error('无效的本地草稿引用')
    return parsed
  }

  private draftsOf(): DraftsStore {
    const drafts = this.backend.drafts
    if (!drafts) throw new Error('本地草稿不可用')
    return drafts
  }

  /** 草稿列表条目：只给主题、时间与引用，正文按需 read。 */
  private draftItem(row: DraftRow): Item {
    const ref = draftRef(row.id)
    const account = this.backend.account(row.accountId)
    return {
      locator: ref,
      ref,
      type: 'draft',
      title: row.subject || '(无主题)',
      to: row.to.map(formatAddress),
      cc: row.cc.map(formatAddress),
      bcc: row.bcc.map(formatAddress),
      date: row.updatedAt,
      ...(account ? { account: account.label || account.email } : {}),
      ...(row.bodyText ? { text: truncateText(row.bodyText) } : {}),
    }
  }

  /**
   * 单条本地草稿：正文纯文本按阅读流分页，内嵌图只返回通过字节校验的
   * 位图，附件只给可读文件的 file:// 引用；不暴露 HTML、data URL 与磁盘路径。
   */
  private async readDraft(
    id: string,
    options?: ReadOptions,
  ): Promise<Item[]> {
    const row = await this.draftsOf().getDraft(id)
    if (!row) throw new Error('本地草稿不存在或已删除')
    const ref = draftRef(row.id)
    const text =
      row.bodyHtml && row.bodyHtml.trim()
        ? textOfHtml(row.bodyHtml)
        : (row.bodyText ?? '')
    const page = pageOf(
      { text, images: [], tokens: [] },
      { offset: options?.offset, limit: options?.limit },
    )
    const images = readDraftImages(row.bodyHtml)
    const attachments = await draftAttachmentItems(row.attachments)
    const account = this.backend.account(row.accountId)
    const notes: string[] = []
    if (images.length > 0) {
      notes.push(`正文含 ${images.length} 张内嵌图片`)
    }
    if (page.total > 0 && page.start >= page.total) {
      notes.push('已到正文末尾')
    }
    return [
      {
        locator: ref,
        ref,
        type: 'draft',
        title: row.subject || '(无主题)',
        to: row.to.map(formatAddress),
        cc: row.cc.map(formatAddress),
        bcc: row.bcc.map(formatAddress),
        date: row.updatedAt,
        ...(account ? { account: account.label || account.email } : {}),
        text: page.text,
        textOffset: page.start,
        textTotal: page.total,
        ...(page.nextOffset !== undefined
          ? { nextOffset: page.nextOffset }
          : {}),
        ...(notes.length > 0 ? { note: notes.join('；') } : {}),
        ...(images.length > 0
          ? { images: images.map(readImageMetaOf) }
          : {}),
        attachments,
      },
      ...images.flatMap((image) => {
        const item = readImageItem(ref, image)
        return item ? [item] : []
      }),
    ]
  }

  // ─── 引用与账号 ──────────────────────────────────────────────────

  private parseRef(ref: string) {
    const parsed = parseEmailRef(ref)
    if (!parsed) throw new Error('无效的邮件引用')
    return parsed
  }

  private accountOf(accountId: string): MailAccount {
    const account = this.backend.account(accountId)
    if (!account) throw new Error('邮件账号不存在或已删除')
    return account
  }

  private async messageOf(
    accountId: string,
    folder: string,
    uid: number,
  ): Promise<MessageRow> {
    this.accountOf(accountId)
    const ref: MailRef = { accountId, folder, uid }
    const summary = await this.backend.store.getMessage(ref)
    if (!summary) throw new Error('邮件不存在或尚未同步')
    return summary
  }
}

interface FetchOutcome {
  body: EmailBody
  summary: MessageRow
  structureUpdated: boolean
}

interface StructureRefresh extends NormalizedBody {
  summary: MessageRow
}

// ─── 引用与条目投影 ─────────────────────────────────────────────────

/** `email://`（可带尾斜杠）：资源根。 */
function isRootRef(ref: string): boolean {
  return /^email:\/\/?$/i.test(ref.trim())
}

/** `email://<accountId>`：账号层；文件夹与邮件引用不会匹配。 */
function parseAccountRef(ref: string): string | null {
  const match = /^email:\/\/([^/]+)\/?$/i.exec(ref.trim())
  if (!match) return null
  try {
    return decodeURIComponent(match[1] ?? '') || null
  } catch {
    return null
  }
}

function accountRef(accountId: string): string {
  return `email://${accountId}`
}

function summaryItem(row: MessageRow): Item {
  const ref = messageRef(row.accountId, row.folder, row.uid)
  return {
    locator: ref,
    ref,
    type: 'email',
    title: row.subject || '(无主题)',
    from: formatAddress(row.from[0]),
    to: row.to.map(formatAddress),
    cc: row.cc.map(formatAddress),
    date: row.date,
    unread: row.unread,
    flagged: row.flags.includes('\\Flagged'),
    hasAttachment: row.hasAttachment,
    ...(row.bodyText ? { text: truncateText(row.bodyText) } : {}),
  }
}

function summaryItemFromSummary(row: MailSummary): Item {
  return {
    locator: row.ref,
    ref: row.ref,
    type: 'email',
    title: row.subject || '(无主题)',
    from: formatAddress(row.from),
    date: row.date,
    unread: row.unread,
    flagged: row.flagged,
    hasAttachment: row.hasAttachment,
    ...(row.snippet ? { text: truncateText(row.snippet) } : {}),
  }
}

interface ReadImageResult extends ReadImage {
  /** 已取到的 data URL；缺省表示这张图没有随本页发送。 */
  dataUrl?: string
  mimeType?: string
}

/**
 * 阅读流单封条目：本页正文 + 本页图片清单 + 下一页 offset。
 * 图片条目紧跟其后，正文里的 `[[图片 N]]` 与图片条目标题一一对应。
 * 不含 HTML、附件字节；路径只以 file:// 引用形式出现。
 */
function readMessageItem(
  payload: EmailBodyPayload,
  refs: Map<string, string>,
  page: ReadPage,
  images: ReadImageResult[],
  largeSaves: Map<string, { path: string; size: number }>,
): Item {
  const ref = messageRef(payload.accountId, payload.folder, payload.uid)
  const attachments = payload.attachments.map((item) => {
    const readable = item.isInline ? undefined : refs.get(item.part)
    return {
      name: item.filename,
      size: item.size,
      contentType: item.contentType,
      inline: item.isInline,
      part: item.part,
      ...(readable ? { ref: readable } : {}),
    }
  })
  // 未保存的普通附件数：整理、总结邮件时提示模型先下载读取，避免只读
  // 正文就交付。内嵌图随正文返回，不计入。
  const pending = attachments.filter(
    (item) => !item.inline && !item.ref,
  ).length
  // 超大附件在服务商网盘，read 阶段不下载；只给序号、名称与展示大小，
  // 已保存且文件可读时附真实大小与 file:// 引用；其余让助手按序号调用
  // attachment.fetchLarge。下载地址是凭证，不能进入模型上下文。
  const largeAttachments = payload.body.html
    ? extractLargeAttachments(payload.body.html).map((item, index) => {
        const { itemId } = parseLargeAttachmentUrl(item.url)
        const saved = itemId ? largeSaves.get(itemId) : undefined
        return {
          index,
          name: item.filename,
          ...(item.sizeLabel ? { sizeLabel: item.sizeLabel } : {}),
          ...(saved ? { size: saved.size } : {}),
          ...(saved ? { ref: pathToFileURL(saved.path).href } : {}),
        }
      })
    : []
  // 只把没有可读副本的条目算作待下载；0 也输出，便于助手判断无需再调
  // fetchLarge。
  const pendingLarge = largeAttachments.filter((item) => !item.ref).length
  return {
    locator: ref,
    ref,
    type: 'email',
    title: payload.header.subject || '(无主题)',
    from: formatAddress(payload.header.from[0]),
    to: payload.header.to.map(formatAddress),
    cc: payload.header.cc.map(formatAddress),
    date: payload.header.date,
    flags: payload.flags,
    text: page.text,
    textOffset: page.start,
    textTotal: page.total,
    ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
    ...(page.total > 0 && page.start >= page.total
      ? { note: '已到正文末尾' }
      : {}),
    ...(images.length > 0
      ? { images: images.map(readImageMetaOf) }
      : {}),
    ...(payload.body.textTruncated || payload.body.htmlTruncated
      ? { truncated: true }
      : {}),
    attachments,
    ...(pending > 0 ? { pendingAttachments: pending } : {}),
    ...(largeAttachments.length > 0
      ? {
          largeAttachments,
          pendingLargeAttachments: pendingLarge,
        }
      : {}),
  }
}

function readImageMetaOf(image: ReadImageResult): Record<string, unknown> {
  return {
    index: image.index,
    ...(image.alt ? { alt: image.alt } : {}),
    ...(image.contentType ? { contentType: image.contentType } : {}),
    ...(image.size !== undefined ? { size: image.size } : {}),
    status: image.dataUrl ? 'attached' : 'unavailable',
    ...(image.dataUrl ? {} : { reason: image.reason ?? '图片暂不可用' }),
  }
}

/** 内嵌图条目：只有真的取到字节才生成，宿主据此附上图像块。 */
function readImageItem(ref: string, image: ReadImageResult): Item | null {
  if (!image.dataUrl) return null
  const block = imageBlockOf(image.dataUrl)
  if (!block) return null
  return {
    locator: ref,
    ref,
    type: 'image',
    title: `图片 ${image.index}${image.alt ? `：${image.alt}` : ''}`,
    mimeType: block.mimeType,
    ...(image.size !== undefined ? { size: image.size } : {}),
    image: { data: block.data, mimeType: block.mimeType },
  }
}

/** data URL → 宿主 image 字段；只接受逻辑层自己构造的 base64 形式。 */
function imageBlockOf(
  dataUrl: string,
): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl)
  if (!match?.[1] || !match[2]) return null
  return { mimeType: match[1], data: match[2].replace(/\s+/g, '') }
}

/** 单页图片共享单封 20MB 预算；单张超过 5MB 或超总量时不附带字节。 */
function attachWithinReadBudget(
  result: ReadImageResult,
  budget: { used: number },
): ReadImageResult {
  if (!result.dataUrl) return result
  const size = result.size ?? dataUrlByteLength(result.dataUrl)
  if (size > MAX_INLINE_IMAGE_BYTES) {
    const stripped: ReadImageResult = {
      ...result,
      size,
      reason: '图片超过 5 MB，未发送',
    }
    delete stripped.dataUrl
    delete stripped.mimeType
    return stripped
  }
  if (budget.used + size > MAX_INLINE_TOTAL_BYTES) {
    const stripped: ReadImageResult = {
      ...result,
      size,
      reason: readOverTotalReason(),
    }
    delete stripped.dataUrl
    delete stripped.mimeType
    return stripped
  }
  budget.used += size
  return { ...result, size }
}

function readOverTotalReason(): string {
  return `超过单封 ${MAX_INLINE_TOTAL_BYTES / 1024 / 1024} MB 图片总量上限，未发送`
}

function dataUrlByteLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return 0
  const header = dataUrl.slice(0, comma)
  const body = dataUrl.slice(comma + 1)
  if (/;base64/i.test(header)) {
    return Buffer.from(body.replace(/\s+/g, ''), 'base64').byteLength
  }
  return Buffer.byteLength(body, 'utf8')
}

/** 单张草稿图片上限，与编辑器插图上限一致。 */
const MAX_DRAFT_READ_IMAGE_BYTES = MAX_INLINE_IMAGE_BYTES
/** 草稿图片总量上限，与编辑器插图总量上限一致。 */
const MAX_DRAFT_READ_IMAGE_TOTAL_BYTES = MAX_INLINE_TOTAL_BYTES

/**
 * 草稿正文里的内嵌图：草稿存的是 data URL，这里逐张做真实字节校验，
 * 只把安全的位图交给宿主；SVG、伪造类型与超大图按不可用条目返回。
 * 远程图片不随草稿返回。
 */
function readDraftImages(html: string | undefined): ReadImageResult[] {
  if (!html) return []
  const images: ReadImageResult[] = []
  let total = 0
  let attached = 0
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const src = imgAttributeOf(tag, 'src')
    if (!src || !/^data:image\//i.test(src)) continue
    const index = images.length + 1
    const alt = imgAttributeOf(tag, 'alt')
    const base: ReadImageResult = {
      index,
      contentId: '',
      loadable: true,
      ...(alt ? { alt } : {}),
    }
    const block = imageBlockOf(src)
    if (!block) {
      images.push({ ...base, reason: '图片数据格式无法识别' })
      continue
    }
    const bytes = Buffer.from(block.data, 'base64')
    const checked = checkImage(bytes, block.mimeType)
    if (checked.type === 'unsafe') {
      images.push({ ...base, reason: '图片格式不受支持或与内容不符' })
      continue
    }
    if (checked.type === 'bomb') {
      images.push({ ...base, reason: '图片尺寸异常' })
      continue
    }
    if (
      bytes.byteLength > MAX_DRAFT_READ_IMAGE_BYTES ||
      total + bytes.byteLength > MAX_DRAFT_READ_IMAGE_TOTAL_BYTES
    ) {
      images.push({
        ...base,
        contentType: checked.contentType,
        size: bytes.byteLength,
        reason: '图片超过读取上限',
      })
      continue
    }
    // 宿主的 read 结果一次最多带 6 张图；多出的明确标记为未返回。
    if (attached >= MAX_READ_IMAGES) {
      images.push({
        ...base,
        contentType: checked.contentType,
        size: bytes.byteLength,
        reason: `超过单次读取的 ${MAX_READ_IMAGES} 张图片上限`,
      })
      continue
    }
    attached += 1
    total += bytes.byteLength
    images.push({
      ...base,
      contentType: checked.contentType,
      size: bytes.byteLength,
      dataUrl: `data:${checked.contentType};base64,${block.data}`,
    })
  }
  return images
}

/** 从 img 标签取属性值；只处理双引号、单引号与裸值。 */
function imgAttributeOf(tag: string, name: string): string | undefined {
  const pattern = new RegExp(
    `\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  )
  const match = pattern.exec(tag)
  return match?.[1] ?? match?.[2] ?? match?.[3]
}

/** 草稿附件：可读文件给 file:// 引用，缺失文件明确标记，不暴露磁盘路径。 */
async function draftAttachmentItems(
  attachments: DraftAttachment[],
): Promise<Array<Record<string, unknown>>> {
  return Promise.all(
    attachments.map(async (item) => {
      const name =
        item.name ||
        (isAbsolute(item.path) ? basename(item.path) : '') ||
        '附件'
      const readable = await readableFilePath(item.path)
      return {
        name,
        ...(item.size !== undefined ? { size: item.size } : {}),
        ...(readable
          ? { ref: pathToFileURL(readable).href }
          : { error: '附件文件已不存在' }),
      }
    }),
  )
}

/** 已保存附件：只认绝对路径、普通文件、非空且当前用户可读。 */
async function readableAttachmentRefs(
  rows: AttachmentRow[],
): Promise<Map<string, string>> {
  const entries = await Promise.all(
    rows
      .filter((row) => !row.isInline)
      .map(async (row): Promise<[string, string] | null> => {
        const path = await readableFilePath(row.savedPath)
        return path ? [row.part, pathToFileURL(path).href] : null
      }),
  )
  return new Map(
    entries.filter((entry): entry is [string, string] => entry !== null),
  )
}

/** 可读副本：绝对路径、普通文件、非空且当前用户可读。 */
async function readableFileInfo(
  path: string | undefined,
): Promise<{ path: string; size: number } | null> {
  if (!path || !isAbsolute(path)) return null
  const info = await stat(path).catch(() => null)
  if (!info?.isFile() || info.size === 0) return null
  try {
    await access(path, constants.R_OK)
    return { path, size: info.size }
  } catch {
    return null
  }
}

async function readableFilePath(
  path: string | undefined,
): Promise<string | null> {
  const info = await readableFileInfo(path)
  return info ? info.path : null
}

/**
 * 超大附件下载页 URL → 稳定身份（查询参数 id）。
 * 正文静态、过期不变；解析失败时 validUrl 为 false，由调用方给文案。
 */
function parseLargeAttachmentUrl(url: string): {
  validUrl: boolean
  itemId: string
} {
  try {
    return { validUrl: true, itemId: new URL(url).searchParams.get('id') ?? '' }
  } catch {
    return { validUrl: false, itemId: '' }
  }
}

/** 字节原子写入指定路径：临时文件 + rename，避免留下半截文件。 */
async function writeBytesToPath(
  destination: string,
  data: Uint8Array,
): Promise<number> {
  const existing = await stat(destination).catch(() => null)
  if (existing?.isDirectory()) throw new Error('保存路径是目录')
  const temporary = `${destination}.part-${randomBytes(6).toString('hex')}`
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
    await rename(temporary, destination)
    return data.byteLength
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

/** 本地副本原子复制到指定路径，返回复制后的实际大小。 */
async function copyToPath(
  source: string,
  destination: string,
): Promise<number> {
  const temporary = `${destination}.part-${randomBytes(6).toString('hex')}`
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL)
    await rename(temporary, destination)
    const copied = await stat(destination)
    return copied.size
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

async function isDirectory(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null)
  return info?.isDirectory() === true
}

/** 默认目录里按精确文件名查一次；find 的 query 是 glob，必须再过滤。 */
async function findWorkspaceFile(
  ctx: FetchContext,
  name: string,
): Promise<{ ref: string; size: number } | null> {
  const entries = await ctx.access.find(DEFAULT_ATTACHMENT_DIR, name)
  const entry = entries.find(
    (item) => item.type === 'file' && item.name === name,
  )
  if (!entry) return null
  return { ref: entry.ref, size: entry.size ?? 0 }
}

function fetchedItem(
  attachment: AttachmentMeta,
  ref: string,
): FetchedAttachment {
  return {
    name: attachment.filename,
    part: attachment.part,
    size: attachment.size,
    contentType: attachment.contentType,
    ref,
  }
}

function fetchedIssue(
  attachment: AttachmentMeta,
  error: string,
): FetchedAttachment {
  return {
    name: attachment.filename,
    part: attachment.part,
    size: attachment.size,
    contentType: attachment.contentType,
    error,
  }
}

function largeAttachmentResult(
  index: number,
  attachment: AttachmentMeta,
  size: number,
  ref: string,
): FetchLargeAttachmentsResult {
  return {
    attachments: [
      {
        index,
        name: attachment.filename,
        size,
        contentType: attachment.contentType,
        ref,
      },
    ],
  }
}

/** 文件流响应带 Content-Disposition；HTML 登录/错误页没有。 */
function isLargeAttachmentResponse(response: Response): boolean {
  if (response.headers.get('content-disposition')) return true
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  return !type.startsWith('text/html')
}

/**
 * 落盘文件名：取 basename，去掉路径分隔符、Windows 非法字符、控制字符
 * 与连续点，压缩空白；按 UTF-8 字节截断但尽量保留扩展名。
 */
function sanitizeAttachmentName(filename: string): string {
  const base = basename(filename || 'attachment')
    .replace(/[\\/:*?"<>|]/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!base) return 'attachment'

  const dot = base.lastIndexOf('.')
  const extension = dot > 0 && dot < base.length - 1 ? base.slice(dot) : ''
  const stem = extension ? base.slice(0, dot) : base
  const extensionBytes = Math.min(
    Buffer.byteLength(extension, 'utf8'),
    32,
  )
  const safeExtension = truncateUtf8(extension, 32)
  const safeStem =
    truncateUtf8(
      stem,
      MAX_ATTACHMENT_NAME_BYTES - extensionBytes,
    ) || 'attachment'
  return safeStem + safeExtension
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let result = ''
  let bytes = 0
  for (const char of value) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    result += char
    bytes += size
  }
  return result
}

/** 同名避让顺序：原名 → uid-part-原名 → uid-part-hash-原名。 */
function attachmentNameCandidates(
  attachment: AttachmentMeta,
  uid: number,
): string[] {
  const name = sanitizeAttachmentName(attachment.filename)
  const digest = createHash('sha256')
    .update(attachment.filename || 'attachment')
    .digest('hex')
    .slice(0, 8)
  return [
    name,
    `${uid}-${attachment.part}-${name}`,
    `${uid}-${attachment.part}-${digest}-${name}`,
  ]
}

function formatAddress(address: EmailAddress | undefined): string {
  if (!address) return ''
  return address.name ? `${address.name} <${address.addr}>` : address.addr
}

/** 保存路径输入规范化：裸绝对路径或 file:// 地址，统一成 resolve 后的路径。 */
function normalizeSavedFilePath(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new Error('缺少本地文件路径')
  let path = trimmed
  if (/^file:/i.test(trimmed)) {
    try {
      path = fileURLToPath(trimmed)
    } catch {
      throw new Error('文件地址格式不正确')
    }
  }
  if (!isAbsolute(path)) {
    throw new Error('请提供保存文件的绝对路径或 file:// 地址')
  }
  return resolve(path)
}

function savedResourceNameOf(kind: MessageResourceKind): string {
  switch (kind) {
    case 'inline':
      return '内嵌图片'
    case 'remote':
      return '远程图片'
    case 'large':
      return '超大附件'
    default:
      return '附件'
  }
}

function truncateText(text: string): string {
  return text.length > MAX_GRAB_TEXT ? `${text.slice(0, MAX_GRAB_TEXT)}…` : text
}

/** 每种正文类型只取第一个叶子。 */
function pickBodyParts(parts: BodyPartRef[]): BodyPartRef[] {
  const picked: BodyPartRef[] = []
  const plain = parts.find((part) => part.type === 'text/plain')
  const html = parts.find((part) => part.type === 'text/html')
  if (plain) picked.push(plain)
  if (html) picked.push(html)
  return picked
}

/** 单 part 邮件的正文在 IMAP 里用 TEXT，而不是 part 1。 */
function fetchKeyOf(part: BodyPartRef, singlePart: boolean): string {
  if (singlePart && part.part === '1') return 'TEXT'
  return part.part
}

function requestOf(
  part: BodyPartRef,
  singlePart: boolean,
): FetchBodyPartQuery {
  const key = fetchKeyOf(part, singlePart)
  if (part.size > MAX_PART_FETCH_BYTES) {
    return { key, maxLength: MAX_PART_FETCH_BYTES }
  }
  return { key }
}

function bufferOf(
  map: Map<string, Buffer> | null | undefined,
  key: string,
): Buffer | undefined {
  if (!map) return undefined
  return (
    map.get(key) ?? map.get(key.toUpperCase()) ?? map.get(key.toLowerCase())
  )
}

/**
 * 缓存缺图自愈：缓存里的内嵌图被删除后，正文中的 cid 仍可能对应服务器
 * 结构里的内嵌附件。重新选一遍缺失的 cid 放回待加载队列，首屏可继续
 * 逐张加载；完整读取则走 completeCachedBody 直接补齐。
 */
function repairCachedInline(
  cached: CachedBody,
  attachments: AttachmentMeta[],
): CachedBody {
  // contentId 与 dataUrl 都有效的条目才算已加载；手动编辑缓存留下的
  // 半截条目按缺失处理，重新拉取。
  const validImages = (cached.inlineImages ?? []).filter(
    (image) =>
      typeof image.contentId === 'string' &&
      image.contentId.length > 0 &&
      typeof image.dataUrl === 'string' &&
      image.dataUrl.length > 0,
  )
  const cachedSkipped = (cached.inlineImagesSkipped ?? []).filter(
    (item) => typeof item.contentId === 'string' && item.contentId.length > 0,
  )
  const cachedPending = (cached.inlineImagesPending ?? []).filter(
    (item) => typeof item.contentId === 'string' && item.contentId.length > 0,
  )
  const base: CachedBody = { ...cached }
  if (validImages.length > 0) base.inlineImages = validImages
  else delete base.inlineImages
  if (cachedSkipped.length > 0) base.inlineImagesSkipped = cachedSkipped
  else delete base.inlineImagesSkipped
  if (cachedPending.length > 0) base.inlineImagesPending = cachedPending
  else delete base.inlineImagesPending
  if (!cached.html || attachments.length === 0) return base

  // cid 的源头是正文 HTML（<img src="cid:...">）；缓存图片条目只记录
  // 已下载结果，删掉条目里的 contentId 也不影响重新识别。
  const known = new Set<string>()
  for (const image of validImages) {
    known.add(image.contentId.toLowerCase())
  }
  for (const item of cachedSkipped) {
    known.add(item.contentId.toLowerCase())
  }
  for (const item of cachedPending) {
    known.add(item.contentId.toLowerCase())
  }

  const selection = selectInlineImages(cached.html, attachments)
  const pending = selection.candidates.filter(
    (item) => !known.has(item.contentId.toLowerCase()),
  )
  const skipped = selection.skipped.filter(
    (item) => !known.has(item.contentId.toLowerCase()),
  )
  if (pending.length === 0 && skipped.length === 0) return base

  const nextPending = [
    ...cachedPending,
    ...pending.map(pendingInlineImageOf),
  ]
  const nextSkipped = dedupeSkipped([...cachedSkipped, ...skipped])
  return {
    ...base,
    ...(nextPending.length > 0 ? { inlineImagesPending: nextPending } : {}),
    ...(nextSkipped.length > 0 ? { inlineImagesSkipped: nextSkipped } : {}),
    inlineImagesOmitted: true,
  }
}

function bodyOfCache(cached: CachedBody): EmailBody {
  const inlineImagesSkipped = cached.inlineImagesSkipped ?? []
  const inlineImagesPending = cached.inlineImagesPending ?? []
  return {
    text: cached.text,
    ...(cached.html ? { html: cached.html } : {}),
    ...(cached.inlineImages?.length
      ? { inlineImages: cached.inlineImages }
      : {}),
    ...(inlineImagesPending.length
      ? { inlineImagesPending }
      : {}),
    ...(inlineImagesSkipped.length ? { inlineImagesSkipped } : {}),
    textTruncated: cached.textTruncated,
    htmlTruncated: cached.htmlTruncated,
    ...(cached.htmlOmitted ? { htmlOmitted: cached.htmlOmitted } : {}),
    ...(cached.inlineImagesOmitted ||
    inlineImagesSkipped.length ||
    inlineImagesPending.length
      ? { inlineImagesOmitted: true }
      : {}),
  }
}

/** 合并已加载图片，同一 contentId 后到的覆盖先到的。 */
function mergeInlineImages(
  current: EmailInlineImage[],
  incoming: EmailInlineImage[],
): EmailInlineImage[] {
  const byId = new Map<string, EmailInlineImage>()
  for (const image of [...current, ...incoming]) {
    byId.set(image.contentId.toLowerCase(), image)
  }
  return [...byId.values()]
}

/** 跳过条目按 contentId 去重，同一张图只保留一条原因。 */
function dedupeSkipped(
  items: EmailInlineImageSkipped[],
): EmailInlineImageSkipped[] {
  const seen = new Set<string>()
  const result: EmailInlineImageSkipped[] = []
  for (const item of items) {
    const key = item.contentId.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}

function skipOf(
  candidate: InlineCandidate,
  reason: InlineImageSkipReason,
  actualSize = 0,
): EmailInlineImageSkipped {
  return {
    contentId: candidate.contentId,
    // 只有可点击加载的 over_budget / over_total 条目带 part，
    // 供预览/保存入口使用。
    ...(reason === 'over_budget' || reason === 'over_total'
      ? { part: candidate.part }
      : {}),
    contentType: candidate.contentType,
    size: Math.max(candidate.reportedSize, actualSize),
    ...(candidate.alt ? { alt: candidate.alt } : {}),
    reason,
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}

/** base64 传输字节上限：4/3 膨胀，外加换行与头部余量。 */
function encodedInlineImageLimit(decoded: number): number {
  return Math.ceil(decoded / 3) * 4 + Math.ceil(decoded / 57) * 2 + 4096
}

function findInlineAttachment(
  attachments: AttachmentMeta[],
  contentId: string,
): AttachmentMeta | undefined {
  const key = contentId.toLowerCase()
  return attachments.find(
    (item) =>
      item.isInline &&
      item.contentId !== undefined &&
      normalizeContentId(item.contentId).toLowerCase() === key,
  )
}

function findCachedInlineImage(
  cached: CachedBody | null,
  contentId: string,
): EmailInlineImage | undefined {
  const key = contentId.toLowerCase()
  return cached?.inlineImages?.find(
    (item) =>
      typeof item.contentId === 'string' &&
      item.contentId.toLowerCase() === key,
  )
}
