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
  MailAccount,
} from '../shared/types'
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
    const payload = await this.payloadOf(ref)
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
