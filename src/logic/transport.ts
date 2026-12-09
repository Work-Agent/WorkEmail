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
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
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
  InlineImageSkipReason,
  MailAccount,
} from '../shared/types'
import { DEFAULT_ATTACHMENT_DIR } from '../shared/types'
import { textOfHtml } from './body-view'
import { decodePart, decodePartBytes } from './mime/body-decode'
import {
  normalizeBodyStructure,
  type NormalizedBody,
} from './mime/body-parts'
import {
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_TOTAL_BYTES,
  selectInlineImages,
  type InlineCandidate,
  type InlineSelection,
} from './mime/inline-image'
import { checkImage } from './mime/image-check'
import { sanitizeEmailHtml } from './mime/sanitize'
import { folderRef, messageRef, parseEmailRef } from './ref'
import type { BodyCacheLike } from './store/body-cache'
import type {
  AttachmentRow,
  MailQuery,
  MailRef,
  MailSummary,
  MailStore,
  MessageRow,
  Page,
} from './store/store'
import { contentHashOf } from './sync/sync'
import type { ImapConnection } from './sync/connection'

/** 单个正文 part 的编码字节上限。 */
const MAX_PART_FETCH_BYTES = 4 * 1024 * 1024
/** 内嵌图片每批 FETCH 数量。 */
const INLINE_BATCH_SIZE = 4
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
/** 单个附件的下载超时。 */
const ATTACHMENT_TIMEOUT_MS = 60_000
/** 落盘文件名上限（UTF-8 字节）；给候选前缀与文件系统留余量。 */
const MAX_ATTACHMENT_NAME_BYTES = 180

export interface MailBackend {
  readonly store: MailStore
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

/** 命令上下文里只依赖读文件与资源访问两件事。 */
type FetchContext = Pick<PluginContext, 'fs' | 'access'>

interface FetchedFile {
  path: string
  ref: string
}

export class EmailTransport implements ResourceAdapter {
  private readonly inflight = new Map<string, Promise<FetchOutcome>>()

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
        'grep 范围由 ref 决定：根=全部账号，账号=单账号，文件夹=单文件夹；' +
        'read 单封返回纯文本、附件元数据与可读附件的 file:// 引用。' +
        '带 ref 的附件可直接 read；不带 ref 的附件先调用 ' +
        'email.attachment.fetch（参数 ref、part），拿到返回的 ref 后再 read。' +
        '下载会保存到用户的附件下载目录；未设置时保存在当前工作区的 ' +
        `${DEFAULT_ATTACHMENT_DIR} 目录。docx/pptx 的资源 read 直接返回内容；` +
        'pdf/xlsx 只返回元数据，需要再调用 pdf.read / xlsx.read。' +
        'inline 内嵌图不参与下载。',
      examples: [
        'ls email://',
        'ls email://<account>',
        'read email://<account>/INBOX/<uid>',
        'grep email://<account>/INBOX <query>',
      ],
    }
  }

  /** 结构：email:// → 账号，email://<account> → 文件夹，…/<folder> → 邮件。 */
  async ls(ref: string, options?: ListOptions): Promise<Entry[]> {
    if (isRootRef(ref)) {
      return this.backend.accounts().map((account) => ({
        name: account.label || account.email,
        type: 'dir' as const,
        ref: accountRef(account.id),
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
   * 单封：纯文本 + 附件元数据；已保存且仍可读的附件带绝对 file:// 引用。
   * HTML、附件字节与数据库路径仍留在逻辑层。
   */
  async read(ref: string, options?: ReadOptions): Promise<Item[]> {
    if (isRootRef(ref)) {
      return this.backend.accounts().map((account) => ({
        locator: accountRef(account.id),
        ref: accountRef(account.id),
        type: 'account',
        title: account.label || account.email,
      }))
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
    const payload = await this.payloadOf(ref)
    const rows = await this.backend.store.listAttachments({
      accountId: payload.accountId,
      folder: payload.folder,
      uid: payload.uid,
    })
    return [messageItem(payload, await readableAttachmentRefs(rows))]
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
    const outcome = await this.bodyOf(account, parsed.folder, summary)
    return {
      schema: 1,
      accountId: parsed.accountId,
      folder: parsed.folder,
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
      flags: [...outcome.summary.flags],
      attachments: outcome.summary.attachments,
    }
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
   * 落点优先级：原 saved_path（文件缺失但目录可用）→ 设置目录 → 默认目录。
   * 目标目录写入失败直接报错，不静默改写到其他目录。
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
      if (target.isInline) {
        throw new Error('内嵌图片已随正文显示，不能作为附件下载')
      }
    }

    const candidates = attachments.filter(
      (item) => !item.isInline && (part === undefined || item.part === part),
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
        const file = await this.fetchOneAttachment(
          summary,
          attachment,
          saved.get(attachment.part),
          ctx,
        )
        results.push(fetchedItem(attachment, file.ref))
      } catch (error) {
        this.backend.log(
          `附件「${attachment.filename || attachment.part}」下载失败：${describeError(error)}`,
        )
        results.push(fetchedIssue(attachment, describeError(error)))
      }
    }
    return { attachments: results }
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

    // 1. 原路径文件已丢失、但目录仍可用：写回用户上次保存的位置。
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
            `附件写回原路径失败，改用下载目录：${describeError(error)}`,
          )
        }
      }
    }

    // 2. 用户设置的下载目录；写入失败直接报错，不静默换到工作区。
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
    const temporary = join(
      this.backend.tempDir,
      `attachment-${randomUUID()}.part`,
    )
    try {
      const bytes = await this.downloadTo(summary, attachment, temporary)
      const data = await readFile(temporary)
      if (data.byteLength !== bytes) throw new Error('附件临时文件不完整')

      for (const candidate of attachmentNameCandidates(
        attachment,
        summary.uid,
      )) {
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
    await this.backend.store
      .setAttachmentSaved(ref, part, path)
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
        return { body: bodyOfCache(cached), summary, structureUpdated: false }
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

  private async fetchBodyInMailbox(
    client: ImapFlow,
    summary: MessageRow,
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
    let inlineImagesSkipped: EmailInlineImageSkipped[] = []
    if (html) {
      const selection = selectInlineImages(html, attachments)
      const fetched = await this.fetchInlineImages(
        client,
        current.uid,
        selection,
      )
      inlineImages = fetched.images
      inlineImagesSkipped = fetched.skipped
    }

    // 只有 HTML 的邮件也要落一份纯文本：cache、DB 的 body_text、sidecar、
    // FTS 都直接用这份文本，不能只靠详情页的 htmlToText 兜底。
    if (!text.trim() && html) {
      const sanitized = sanitizeEmailHtml(html, {
        inlineImages,
        inlineImagesSkipped,
      })
      if (sanitized.html) text = textOfHtml(sanitized.html)
    }

    const body: EmailBody = {
      text,
      ...(html ? { html } : {}),
      ...(inlineImages.length > 0 ? { inlineImages } : {}),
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
          skipped.push(skipOf(candidate, 'over_budget'))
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
          skipped.push(skipOf(candidate, 'over_budget', raw.length))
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
          skipped.push(skipOf(rest, 'over_budget'))
        }
        break
      }
    }
    return { images, skipped }
  }

  /** 返回缓存文件是否写入成功；调用方据此决定是否需要抛错。 */
  private async persist(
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
    const cached: CachedBody = {
      schema: 2,
      uidValidity: summary.uidValidity,
      text: body.text,
      ...(body.html ? { html: body.html } : {}),
      ...(body.inlineImages ? { inlineImages: body.inlineImages } : {}),
      ...(body.inlineImagesSkipped
        ? { inlineImagesSkipped: body.inlineImagesSkipped }
        : {}),
      textTruncated: body.textTruncated,
      htmlTruncated: body.htmlTruncated,
      ...(body.htmlOmitted ? { htmlOmitted: body.htmlOmitted } : {}),
      ...(body.inlineImagesOmitted ? { inlineImagesOmitted: true } : {}),
      fetchedAt: Date.now(),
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
    try {
      await this.backend.store.setBodyText(ref, body.text)
    } catch (error) {
      this.backend.log(`正文摘要写入失败：${describeError(error)}`)
    }
    return true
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

/**
 * 单封完整条目：正文纯文本 + 附件元数据；已保存且可读的附件带绝对
 * file:// 引用。不含 HTML、附件字节；路径只以 file:// 引用形式出现。
 */
function messageItem(
  payload: EmailBodyPayload,
  refs: Map<string, string>,
): Item {
  const ref = messageRef(payload.accountId, payload.folder, payload.uid)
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
    text: payload.body.text,
    attachments: payload.attachments.map((item) => {
      const readable = item.isInline ? undefined : refs.get(item.part)
      return {
        name: item.filename,
        size: item.size,
        contentType: item.contentType,
        inline: item.isInline,
        part: item.part,
        ...(readable ? { ref: readable } : {}),
      }
    }),
  }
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

async function readableFilePath(
  path: string | undefined,
): Promise<string | null> {
  if (!path || !isAbsolute(path)) return null
  const info = await stat(path).catch(() => null)
  if (!info?.isFile() || info.size === 0) return null
  try {
    await access(path, constants.R_OK)
    return path
  } catch {
    return null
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

function bodyOfCache(cached: CachedBody): EmailBody {
  const inlineImagesSkipped = cached.inlineImagesSkipped ?? []
  return {
    text: cached.text,
    ...(cached.html ? { html: cached.html } : {}),
    ...(cached.inlineImages?.length
      ? { inlineImages: cached.inlineImages }
      : {}),
    ...(inlineImagesSkipped.length ? { inlineImagesSkipped } : {}),
    textTruncated: cached.textTruncated,
    htmlTruncated: cached.htmlTruncated,
    ...(cached.htmlOmitted ? { htmlOmitted: cached.htmlOmitted } : {}),
    ...(cached.inlineImagesOmitted || inlineImagesSkipped.length
      ? { inlineImagesOmitted: true }
      : {}),
  }
}

function skipOf(
  candidate: InlineCandidate,
  reason: InlineImageSkipReason,
  actualSize = 0,
): EmailInlineImageSkipped {
  return {
    contentId: candidate.contentId,
    // 只有 over_budget 条目带 part，供 P1 的预览/保存入口使用。
    ...(reason === 'over_budget' ? { part: candidate.part } : {}),
    contentType: candidate.contentType,
    size: Math.max(candidate.reportedSize, actualSize),
    ...(candidate.alt ? { alt: candidate.alt } : {}),
    reason,
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}
