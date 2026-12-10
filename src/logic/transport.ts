// ─── email:// 资源适配器 ─────────────────────────────────────────────
//
// 对宿主暴露 ls / find / read / grep：结构是账号 → 文件夹 → 邮件，
// 内容只给纯文本与附件元数据（不含 HTML、base64、绝对路径）。
// 正文按需从 IMAP 取，普通附件 part 永不进入请求；正文与内嵌图片结果
// 写入本地 bodies/<uid>.json，同一封并发打开只发一次 FETCH。
//
// `payloadOf` 供页面 API 复用同一条下载/缓存链路，返回完整 payload。

import type {
  FetchBodyPartQuery,
  FetchMessageObject,
  ImapFlow,
} from 'imapflow'
import type {
  Entry,
  Item,
  ListOptions,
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
  LoadedInlineImage,
  MailAccount,
  PendingInlineImage,
} from '../shared/types'
import { textOfHtml } from './body-view'
import { decodePart, decodePartBytes } from './mime/body-decode'
import {
  normalizeBodyStructure,
  type NormalizedBody,
} from './mime/body-parts'
import {
  inlineCandidateOf,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_TOTAL_BYTES,
  normalizeContentId,
  pendingInlineImageOf,
  selectInlineImages,
  type InlineCandidate,
  type InlineSelection,
} from './mime/inline-image'
import { checkImage } from './mime/image-check'
import { sanitizeEmailHtml } from './mime/sanitize'
import { folderRef, messageRef, parseEmailRef } from './ref'
import type { BodyCacheLike } from './store/body-cache'
import type {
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

export interface MailBackend {
  readonly store: MailStore
  /** 正文缓存文件；DB 只记录标记与字节数。 */
  readonly bodyCache: BodyCacheLike
  /** 资源枚举用的账号清单（通常是已启用账号）。 */
  accounts(): MailAccount[]
  account(accountId: string): MailAccount | null
  /** 账号不存在、禁用或无密码时返回 null。 */
  connection(accountId: string): Promise<ImapConnection | null>
  log(message: string): void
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
        'read 单封返回纯文本与附件元数据。',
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

  /** 只返回纯文本与附件元数据；HTML、字节与本地路径留在逻辑层。 */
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
    // 资源 Item 只含正文纯文本、附件元数据与头信息，不含 HTML 或内嵌图
    // data URL；走首屏路径，避免宿主打开邮件时先完整下载全部内嵌图，
    // 把唯一的 IMAP 串行队列占住，拖慢详情页正文。
    const payload = await this.payloadFastOf(ref)
    return [messageItem(payload)]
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
   * 资源读取仍走 payloadOf，保证拿到完整内嵌图。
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
        // 渐进式缓存只拉了部分图片，或缓存图片被手动删除：完整读取
        // 先把缺失图片补齐再返回。
        const repaired = repairCachedInline(cached, summary.attachments)
        if (repaired.inlineImagesPending?.length) {
          return this.completeCachedBody(account, folder, summary, repaired)
        }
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
      const next: CachedBody = {
        ...rest,
        inlineImages: images,
        ...(pending.length > 0 ? { inlineImagesPending: pending } : {}),
        ...(skipped.length > 0
          ? { inlineImagesSkipped: skipped, inlineImagesOmitted: true }
          : {}),
        fetchedAt: Date.now(),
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
        return true
      } catch (error) {
        this.backend.log(
          `内嵌图片缓存写入失败：${describeError(error)}`,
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
    const cached: CachedBody = {
      schema: 2,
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

/** 单封完整条目：正文纯文本 + 附件元数据；不含 HTML、字节与路径。 */
function messageItem(payload: EmailBodyPayload): Item {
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
    attachments: payload.attachments.map((item) => ({
      name: item.filename,
      size: item.size,
      contentType: item.contentType,
      inline: item.isInline,
    })),
  }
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
