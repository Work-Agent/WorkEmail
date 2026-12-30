// ─── 测试用内存 MailStore ───────────────────────────────────────────
//
// 与 SQLite 版本共享同一套接口；同时实现 BodyCacheLike，方便 transport
// 测试直接注入，不启动 worker。

import type {
  AttachmentMeta,
  CachedBody,
  CachedRemoteImage,
  MailAccount,
  RemoteImageCacheInput,
} from '../src/shared/types'
import {
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_IMAGE_TOTAL_BYTES,
} from '../src/shared/limits'
import type {
  BodyCacheLike,
  BodyCacheUsage,
} from '../src/logic/store/body-cache'
import type {
  AttachmentRow,
  Cursor,
  FolderState,
  FolderSyncBatch,
  LargeAttachmentSaveRow,
  MailQuery,
  MailRef,
  MailSummary,
  MailStore,
  MessageResourceInput,
  MessageResourceKind,
  MessageResourceRow,
  MessageRow,
  Page,
  StoreStats,
} from '../src/logic/store/store'
import { clampLimit, snippetOf } from '../src/logic/store/store'
import { attachmentResourceKeys } from '../src/logic/resource-keys'

export function refKey(ref: MailRef): string {
  return `${ref.accountId}\u0000${ref.folder}\u0000${ref.uid}`
}

export class MemoryStore implements MailStore, BodyCacheLike {
  readonly accounts = new Map<string, MailAccount>()
  readonly folders = new Map<string, FolderState>()
  readonly rows = new Map<string, MessageRow>()
  readonly bodies = new Map<string, CachedBody>()
  readonly remoteImages = new Map<
    string,
    {
      refKey: string
      uidValidity: number
      url: string
      contentType: string
      size: number
      dataUrl: string
      fetchedAt: number
      lastAccess: number
    }
  >()
  readonly saved = new Map<string, string>()
  /** 附件/内嵌图保存时间，与 saved 路径成对维护。 */
  readonly savedAt = new Map<string, number>()
  readonly largeSaves = new Map<string, LargeAttachmentSaveRow>()
  /** 统一资源的瞬态覆盖字段（缓存状态、远程图注册等）。 */
  readonly resources = new Map<string, MessageResourceRow>()
  /** 资源内容 SHA-256：key 为 refKey\0resourceKey。 */
  readonly contentHashes = new Map<string, string>()

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async syncAccounts(accounts: MailAccount[]): Promise<void> {
    for (const account of accounts) this.accounts.set(account.id, account)
  }

  async upsertFolder(state: FolderState): Promise<void> {
    this.folders.set(`${state.accountId}\u0000${state.name}`, { ...state })
  }

  async getFolder(
    accountId: string,
    folder: string,
  ): Promise<FolderState | null> {
    const state = this.folders.get(`${accountId}\u0000${folder}`)
    return state ? { ...state } : null
  }

  async listFolders(accountId: string): Promise<FolderState[]> {
    return [...this.folders.values()].filter(
      (state) => state.accountId === accountId,
    )
  }

  async setFolderCounts(
    accountId: string,
    folder: string,
    counts: { totalCount: number; unreadCount: number },
  ): Promise<void> {
    const key = `${accountId}\u0000${folder}`
    const state = this.folders.get(key)
    if (!state) return
    this.folders.set(key, { ...state, ...counts })
  }

  async applyFolderSync(batch: FolderSyncBatch): Promise<void> {
    this.folders.set(`${batch.accountId}\u0000${batch.folder}`, {
      accountId: batch.accountId,
      name: batch.folder,
      uidValidity: batch.uidValidity,
      uidNext: batch.uidNext,
      ...(batch.highestModseq !== undefined
        ? { highestModseq: batch.highestModseq }
        : {}),
      lastSyncAt: batch.lastSyncAt,
      totalCount: 0,
      unreadCount: 0,
    })
    await this.upsertMessages(batch.messages)
    for (const uid of batch.removedUids) {
      const key = refKey({ accountId: batch.accountId, folder: batch.folder, uid })
      this.rows.delete(key)
      this.bodies.delete(key)
      this.clearRemoteForKey(key)
      this.clearResourcesForKey(key)
      for (const saveKey of [...this.largeSaves.keys()]) {
        if (saveKey.startsWith(`${key}\u0000`)) this.largeSaves.delete(saveKey)
      }
    }
    this.recount(batch.accountId, batch.folder)
  }

  async upsertMessages(rows: MessageRow[]): Promise<void> {
    for (const row of rows) {
      this.rows.set(refKey(row), { ...row })
    }
    const touched = new Set(rows.map((row) => `${row.accountId}\u0000${row.folder}`))
    for (const key of touched) {
      const [accountId, folder] = key.split('\u0000') as [string, string]
      this.recount(accountId, folder)
    }
  }

  async updateFlags(
    ref: MailRef,
    flags: string[],
    modseq?: number,
  ): Promise<void> {
    const row = this.rows.get(refKey(ref))
    if (!row) return
    row.flags = [...flags]
    row.unread = !flags.includes('\\Seen')
    if (modseq !== undefined) row.modseq = modseq
    this.recount(ref.accountId, ref.folder)
  }

  async syncReadState(
    accountId: string,
    folder: string,
    unreadUids: number[],
  ): Promise<number> {
    const unread = new Set(unreadUids)
    let changed = 0
    for (const row of this.rows.values()) {
      if (
        row.accountId !== accountId ||
        row.folder !== folder ||
        row.deletedAt !== undefined
      ) {
        continue
      }
      const shouldUnread = unread.has(row.uid)
      const hasSeen = row.flags.includes('\\Seen')
      if (shouldUnread === !hasSeen) continue
      row.flags = shouldUnread
        ? row.flags.filter((flag) => flag !== '\\Seen')
        : [...new Set([...row.flags, '\\Seen'])].sort()
      row.unread = shouldUnread
      changed += 1
    }
    // 不改 folders 计数：未读数以服务器复查结果为准，由调用方写入。
    return changed
  }

  async getMessage(ref: MailRef): Promise<MessageRow | null> {
    const row = this.rows.get(refKey(ref))
    return row && row.deletedAt === undefined ? { ...row } : null
  }

  async getDeletedMessage(ref: MailRef): Promise<MessageRow | null> {
    const row = this.rows.get(refKey(ref))
    return row && row.deletedAt !== undefined ? { ...row } : null
  }

  async listMessages(
    accountId: string,
    folder: string,
  ): Promise<MessageRow[]> {
    return [...this.rows.values()].filter(
      (row) =>
        row.accountId === accountId &&
        row.folder === folder &&
        row.deletedAt === undefined,
    )
  }

  /** 历史回填查重用；包含软删行，调用方据此跳过。 */
  async listMessagesByUids(
    accountId: string,
    folder: string,
    uids: number[],
  ): Promise<MessageRow[]> {
    const wanted = new Set(uids)
    return [...this.rows.values()].filter(
      (row) =>
        row.accountId === accountId &&
        row.folder === folder &&
        wanted.has(row.uid),
    )
  }

  async minUid(accountId: string, folder: string): Promise<number | null> {
    let min: number | null = null
    for (const row of this.rows.values()) {
      if (
        row.accountId !== accountId ||
        row.folder !== folder ||
        row.deletedAt !== undefined
      ) {
        continue
      }
      if (min === null || row.uid < min) min = row.uid
    }
    return min
  }

  async listMessagesMissingBodyText(limit: number): Promise<MessageRow[]> {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.bodyCached &&
          row.deletedAt === undefined &&
          !(row.bodyText ?? '').trim(),
      )
      .sort((a, b) => b.uid - a.uid)
      .slice(0, Math.max(1, Math.trunc(limit) || 1))
  }

  /** 与 SQLite 相同：先取最近窗口，再在窗口内过滤未缓存。 */
  async listUidsNeedingBody(
    accountId: string,
    folder: string,
    limit?: number,
  ): Promise<number[]> {
    const window = [...this.rows.values()]
      .filter(
        (row) =>
          row.accountId === accountId &&
          row.folder === folder &&
          row.deletedAt === undefined,
      )
      .sort((a, b) => b.date - a.date || b.uid - a.uid)
      .slice(0, limit === undefined ? undefined : Math.max(1, Math.trunc(limit)))
    return window.filter((row) => !row.bodyCached).map((row) => row.uid)
  }

  async bodySyncPlan(
    accountId: string,
    folder: string,
  ): Promise<{ recent50: number; recent200: number; all: number }> {
    const rows = [...this.rows.values()]
      .filter(
        (row) =>
          row.accountId === accountId &&
          row.folder === folder &&
          row.deletedAt === undefined,
      )
      .sort((a, b) => b.date - a.date || b.uid - a.uid)
    const missing = (window: typeof rows): number =>
      window.filter((row) => !row.bodyCached).length
    return {
      recent50: missing(rows.slice(0, 50)),
      recent200: missing(rows.slice(0, 200)),
      all: missing(rows),
    }
  }

  async listDeletedRefs(
    accountId: string,
    folder: string,
  ): Promise<MailRef[]> {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.accountId === accountId &&
          row.folder === folder &&
          row.deletedAt !== undefined,
      )
      .map((row) => ({
        accountId: row.accountId,
        folder: row.folder,
        uid: row.uid,
      }))
  }

  async listFolder(
    accountId: string,
    folder: string,
    cursor?: Cursor,
    limit?: number,
  ): Promise<Page<MailSummary>> {
    const size = clampLimit(limit, 50)
    const rows = [...this.rows.values()]
      .filter(
        (row) =>
          row.accountId === accountId &&
          row.folder === folder &&
          row.deletedAt === undefined,
      )
      .sort((a, b) => b.date - a.date || b.uid - a.uid)
    return this.pageOf(rows, size, cursor)
  }

  async search(query: MailQuery): Promise<Page<MailSummary>> {
    const text = query.text?.toLowerCase()
    const from = query.from?.toLowerCase()
    const subject = query.subject?.toLowerCase()
    const rows = [...this.rows.values()]
      .filter((row) => row.deletedAt === undefined)
      .filter(
        (row) =>
          !query.accountIds || query.accountIds.includes(row.accountId),
      )
      .filter((row) => !query.folders || query.folders.includes(row.folder))
      .filter(
        (row) =>
          !text ||
          [
            row.subject,
            ...(row.attachments ?? []).map((item) => item.filename),
            row.bodyText ?? '',
          ]
            .join('\n')
            .toLowerCase()
            .includes(text),
      )
      .filter(
        (row) =>
          !from ||
          row.from.some((item) =>
            `${item.name ?? ''} ${item.addr}`.toLowerCase().includes(from),
          ),
      )
      .filter((row) => !subject || row.subject.toLowerCase().includes(subject))
      .filter((row) => !query.unreadOnly || row.unread)
      .filter((row) => !query.hasAttachments || row.hasAttachment)
      .filter((row) => query.since === undefined || row.date >= query.since)
      .filter((row) => query.before === undefined || row.date < query.before)
      .sort((a, b) => b.date - a.date || b.uid - a.uid)
    return this.pageOf(rows, clampLimit(query.limit), query.cursor)
  }

  async removeMessages(
    refs: MailRef[],
    mode: 'soft' | 'expunge',
  ): Promise<void> {
    for (const ref of refs) {
      if (mode === 'soft') {
        const row = this.rows.get(refKey(ref))
        if (row) row.deletedAt = Date.now()
      } else {
        const key = refKey(ref)
        this.rows.delete(key)
        this.bodies.delete(key)
        this.clearRemoteForKey(key)
        this.clearResourcesForKey(key)
        for (const saveKey of [...this.largeSaves.keys()]) {
          if (saveKey.startsWith(`${key}\u0000`)) this.largeSaves.delete(saveKey)
        }
      }
    }
    const touched = new Set(refs.map((ref) => `${ref.accountId}\u0000${ref.folder}`))
    for (const key of touched) {
      const [accountId, folder] = key.split('\u0000') as [string, string]
      this.recount(accountId, folder)
    }
  }

  async resetFolder(
    accountId: string,
    folder: string,
    uidValidity: number,
  ): Promise<void> {
    for (const key of [...this.rows.keys()]) {
      const [rowAccount, rowFolder] = key.split('\u0000') as [string, string]
      if (rowAccount === accountId && rowFolder === folder) {
        this.rows.delete(key)
        this.bodies.delete(key)
      }
    }
    const prefix = `${accountId}\u0000${folder}\u0000`
    for (const saveKey of [...this.largeSaves.keys()]) {
      if (saveKey.startsWith(prefix)) this.largeSaves.delete(saveKey)
    }
    this.clearRemoteForPrefix(prefix)
    this.clearResourcesForPrefix(prefix)
    this.folders.set(`${accountId}\u0000${folder}`, {
      accountId,
      name: folder,
      uidValidity,
      uidNext: 0,
      totalCount: 0,
      unreadCount: 0,
    })
  }

  async removeAccount(accountId: string): Promise<void> {
    this.accounts.delete(accountId)
    for (const key of [...this.folders.keys()]) {
      if (key.startsWith(`${accountId}\u0000`)) this.folders.delete(key)
    }
    for (const key of [...this.rows.keys()]) {
      if (key.startsWith(`${accountId}\u0000`)) {
        this.rows.delete(key)
        this.bodies.delete(key)
      }
    }
    for (const saveKey of [...this.largeSaves.keys()]) {
      if (saveKey.startsWith(`${accountId}\u0000`)) {
        this.largeSaves.delete(saveKey)
      }
    }
    this.clearRemoteForPrefix(`${accountId}\u0000`)
    this.clearResourcesForPrefix(`${accountId}\u0000`)
  }

  async setBodyCache(
    ref: MailRef,
    cached: boolean,
    bytes: number,
  ): Promise<void> {
    const row = this.rows.get(refKey(ref))
    if (!row) return
    row.bodyCached = cached
    row.bodyBytes = cached ? bytes : 0
  }

  async reconcileBodyCache(
    accountId?: string,
    folder?: string,
  ): Promise<number> {
    let changed = 0
    for (const row of this.rows.values()) {
      if (accountId && row.accountId !== accountId) continue
      if (folder && row.folder !== folder) continue
      if (!row.bodyCached || row.deletedAt !== undefined) continue
      if (this.bodies.has(refKey(row))) continue
      row.bodyCached = false
      row.bodyBytes = 0
      changed += 1
    }
    return changed
  }

  async resetBodyCacheFlags(accountId?: string): Promise<number> {
    let changed = 0
    for (const row of this.rows.values()) {
      if (accountId && row.accountId !== accountId) continue
      if (!row.bodyCached) continue
      row.bodyCached = false
      row.bodyBytes = 0
      changed += 1
    }
    for (const resource of this.resources.values()) {
      if (accountId && resource.accountId !== accountId) continue
      if (resource.kind !== 'inline' && resource.kind !== 'remote') continue
      delete resource.cachePath
      resource.cacheState = 'none'
      delete resource.uidValidity
      delete resource.fetchedAt
      delete resource.lastError
    }
    return changed
  }

  async setBodyText(ref: MailRef, text: string): Promise<void> {
    const row = this.rows.get(refKey(ref))
    if (!row) return
    row.bodyText = text
    row.snippet = snippetOf(text)
  }

  async upsertAttachments(
    ref: MailRef,
    items: AttachmentRow[],
  ): Promise<void> {
    const row = this.rows.get(refKey(ref))
    if (!row) return
    const byPart = new Map(row.attachments.map((item) => [item.part, item]))
    for (const item of items) byPart.set(item.part, item)
    row.attachments = [...byPart.values()]
  }

  async listAttachments(ref: MailRef): Promise<AttachmentRow[]> {
    const row = this.rows.get(refKey(ref))
    if (!row) return []
    return row.attachments.map((item) => ({
      ...item,
      ...(this.saved.has(`${refKey(ref)}\u0000${item.part}`)
        ? { savedPath: this.saved.get(`${refKey(ref)}\u0000${item.part}`) }
        : {}),
    }))
  }

  async setAttachmentSaved(
    ref: MailRef,
    part: string,
    savedPath: string,
    contentSha256?: string,
  ): Promise<void> {
    const key = `${refKey(ref)}\u0000${part}`
    this.saved.set(key, savedPath)
    this.savedAt.set(key, Date.now())
    if (contentSha256) {
      const resourceKey = this.attachmentResourceKeyOf(ref, part)
      if (resourceKey) {
        this.contentHashes.set(
          `${refKey(ref)}\u0000${resourceKey}`,
          contentSha256,
        )
      }
    }
  }

  async listLargeAttachmentSaves(
    ref: MailRef,
  ): Promise<LargeAttachmentSaveRow[]> {
    const prefix = `${refKey(ref)}\u0000`
    return [...this.largeSaves.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, row]) => ({ ...row }))
      .sort((a, b) => a.itemId.localeCompare(b.itemId))
  }

  async setLargeAttachmentSaved(input: {
    ref: MailRef
    itemId: string
    filename: string
    size: number
    savedPath: string
    contentSha256?: string
  }): Promise<void> {
    this.largeSaves.set(`${refKey(input.ref)}\u0000${input.itemId}`, {
      accountId: input.ref.accountId,
      folder: input.ref.folder,
      uid: input.ref.uid,
      itemId: input.itemId,
      filename: input.filename,
      size: input.size,
      savedPath: input.savedPath,
      savedAt: Date.now(),
    })
    if (input.contentSha256) {
      this.contentHashes.set(
        `${refKey(input.ref)}\u0000large:${input.itemId}`,
        input.contentSha256,
      )
    }
  }

  async listResources(
    ref: MailRef,
    kind?: MessageResourceKind,
  ): Promise<MessageResourceRow[]> {
    const key = refKey(ref)
    const row = this.rows.get(key)
    const base = new Map<string, MessageResourceRow>()
    if (row) {
      const keys = attachmentResourceKeys(row.attachments ?? [])
      for (let index = 0; index < (row.attachments ?? []).length; index += 1) {
        const item = row.attachments[index]
        const resourceKey = keys[index]
        if (!item || !resourceKey) continue
        const saveKey = `${key}\u0000${item.part}`
        const savedPath = this.saved.get(saveKey)
        const savedAt = this.savedAt.get(saveKey)
        base.set(resourceKey, {
          accountId: ref.accountId,
          folder: ref.folder,
          uid: ref.uid,
          resourceKey,
          kind: item.isInline ? 'inline' : 'attachment',
          part: item.part,
          filename: item.filename,
          contentType: item.contentType,
          size: item.size,
          ...(item.contentId !== undefined ? { contentId: item.contentId } : {}),
          disposition: item.disposition,
          ...(item.encoding !== undefined ? { encoding: item.encoding } : {}),
          cacheState: 'none',
          ...(savedPath !== undefined ? { savedPath } : {}),
          ...(savedAt !== undefined ? { savedAt } : {}),
          createdAt: 0,
          updatedAt: 0,
        })
      }
    }
    const prefix = `${key}\u0000`
    for (const [saveKey, save] of this.largeSaves) {
      if (!saveKey.startsWith(prefix)) continue
      const resourceKey = `large:${save.itemId}`
      base.set(resourceKey, {
        accountId: ref.accountId,
        folder: ref.folder,
        uid: ref.uid,
        resourceKey,
        kind: 'large',
        itemId: save.itemId,
        filename: save.filename,
        size: save.size,
        cacheState: 'none',
        savedPath: save.savedPath,
        savedAt: save.savedAt,
        createdAt: 0,
        updatedAt: 0,
      })
    }
    for (const [resourceKey, override] of this.resources) {
      if (!resourceKey.startsWith(prefix)) continue
      const id = resourceKey.slice(prefix.length)
      const existing = base.get(id)
      base.set(id, existing ? mergeResourceRow(existing, override) : override)
    }
    const rows = [...base.values()]
    for (const row of rows) {
      const hash = this.contentHashes.get(`${key}\u0000${row.resourceKey}`)
      if (hash) row.contentSha256 = hash
    }
    return kind ? rows.filter((item) => item.kind === kind) : rows
  }

  async upsertResources(
    ref: MailRef,
    items: MessageResourceInput[],
  ): Promise<void> {
    const key = refKey(ref)
    if (!this.rows.has(key)) return
    for (const item of items) {
      if (
        !item ||
        typeof item.resourceKey !== 'string' ||
        !item.resourceKey ||
        !['attachment', 'inline', 'remote', 'large'].includes(item.kind)
      ) {
        continue
      }
      const id = `${key}\u0000${item.resourceKey}`
      const existing = this.resources.get(id)
      const next: MessageResourceRow = existing
        ? { ...existing }
        : {
            accountId: ref.accountId,
            folder: ref.folder,
            uid: ref.uid,
            resourceKey: item.resourceKey,
            kind: item.kind,
            cacheState: 'none',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }
      next.kind = item.kind
      const assign = <K extends keyof MessageResourceRow>(
        field: K,
        allowed: boolean,
      ): void => {
        if (!allowed) return
        const inputKey = field as keyof MessageResourceInput
        if (inputKey in item && item[inputKey] !== undefined) {
          const value = item[inputKey]
          if (value === null) delete next[field]
          else (next as unknown as Record<string, unknown>)[field] = value
        }
      }
      assign('part', true)
      assign('filename', true)
      assign('contentType', true)
      assign('size', true)
      assign('contentId', true)
      assign('disposition', true)
      assign('encoding', true)
      assign('url', true)
      assign('itemId', true)
      assign('cachePath', true)
      if (item.cacheState !== undefined) next.cacheState = item.cacheState
      assign('uidValidity', true)
      assign('fetchedAt', true)
      assign('lastError', true)
      assign('savedPath', true)
      assign('savedAt', true)
      assign('contentSha256', true)
      if (item.contentSha256 !== undefined) {
        const hashKey = `${key}\u0000${item.resourceKey}`
        if (item.contentSha256 === null) this.contentHashes.delete(hashKey)
        else this.contentHashes.set(hashKey, item.contentSha256)
      }
      if (item.savedPath !== undefined && item.savedAt === undefined) {
        next.savedAt = item.savedPath === null ? undefined : Date.now()
      }
      next.updatedAt = Date.now()
      this.resources.set(id, next)
      if (item.kind === 'large' && item.itemId && typeof item.savedPath === 'string') {
        const saveKey = `${key}\u0000${item.itemId}`
        const previous = this.largeSaves.get(saveKey)
        this.largeSaves.set(saveKey, {
          accountId: ref.accountId,
          folder: ref.folder,
          uid: ref.uid,
          itemId: item.itemId,
          filename: item.filename ?? previous?.filename ?? '',
          size: item.size ?? previous?.size ?? 0,
          savedPath: item.savedPath,
          savedAt: item.savedAt ?? Date.now(),
        })
      }
      if (
        (item.kind === 'attachment' || item.kind === 'inline') &&
        item.part
      ) {
        const saveKey = `${key}\u0000${item.part}`
        if (typeof item.savedPath === 'string') {
          this.saved.set(saveKey, item.savedPath)
          this.savedAt.set(
            saveKey,
            item.savedAt ?? next.savedAt ?? Date.now(),
          )
        } else if (item.savedPath === null) {
          this.saved.delete(saveKey)
          this.savedAt.delete(saveKey)
        }
      }
    }
  }

  async listResourcesBySavedPath(
    savedPath: string,
  ): Promise<MessageResourceRow[]> {
    const refs = new Map<string, MailRef>()
    for (const row of this.rows.values()) {
      const ref = {
        accountId: row.accountId,
        folder: row.folder,
        uid: row.uid,
      }
      refs.set(refKey(ref), ref)
    }
    const matches: MessageResourceRow[] = []
    for (const ref of refs.values()) {
      for (const row of await this.listResources(ref)) {
        if (row.savedPath === savedPath) matches.push(row)
      }
    }
    return matches.sort(
      (a, b) =>
        (b.savedAt ?? 0) - (a.savedAt ?? 0) ||
        (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
    )
  }

  async listResourcesByContentHash(
    contentSha256: string,
  ): Promise<MessageResourceRow[]> {
    const refs = new Map<string, MailRef>()
    for (const row of this.rows.values()) {
      const ref = {
        accountId: row.accountId,
        folder: row.folder,
        uid: row.uid,
      }
      refs.set(refKey(ref), ref)
    }
    const matches: MessageResourceRow[] = []
    for (const ref of refs.values()) {
      for (const row of await this.listResources(ref)) {
        if (row.contentSha256 === contentSha256) matches.push(row)
      }
    }
    return matches.sort(
      (a, b) =>
        (b.savedAt ?? 0) - (a.savedAt ?? 0) ||
        (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
    )
  }

  async migrateMessage(
    fromRef: MailRef,
    toRef: MailRef,
    uidValidity: number,
  ): Promise<void> {
    const oldKey = refKey(fromRef)
    const newKey = refKey(toRef)
    if (oldKey === newKey) return
    const oldRow = this.rows.get(oldKey)
    if (!oldRow) return
    this.rows.delete(oldKey)
    const nextRow: MessageRow = {
      ...oldRow,
      accountId: toRef.accountId,
      folder: toRef.folder,
      uid: toRef.uid,
    }
    delete nextRow.deletedAt
    this.rows.set(newKey, nextRow)
    // 迁移保存/大附件/资源覆盖/内容哈希等按源 ref 前缀绑定的数据。
    const movePrefix = <T>(
      map: Map<string, T>,
      transform?: (value: T) => T,
    ): void => {
      const prefix = `${oldKey}\u0000`
      for (const [key, value] of [...map.entries()]) {
        if (!key.startsWith(prefix)) continue
        map.delete(key)
        const nextKey = `${newKey}\u0000${key.slice(prefix.length)}`
        map.set(nextKey, transform ? transform(value) : value)
      }
    }
    movePrefix(this.saved)
    movePrefix(this.savedAt)
    movePrefix(this.largeSaves, (save) => ({
      ...save,
      accountId: toRef.accountId,
      folder: toRef.folder,
      uid: toRef.uid,
    }))
    movePrefix(this.resources, (resource) => {
      const next: MessageResourceRow = {
        ...resource,
        accountId: toRef.accountId,
        folder: toRef.folder,
        uid: toRef.uid,
      }
      if (next.uidValidity !== undefined) next.uidValidity = uidValidity
      return next
    })
    movePrefix(this.contentHashes)
    this.recount(fromRef.accountId, fromRef.folder)
    if (
      toRef.accountId !== fromRef.accountId ||
      toRef.folder !== fromRef.folder
    ) {
      this.recount(toRef.accountId, toRef.folder)
    }
  }

  async stats(): Promise<StoreStats> {
    const messages = [...this.rows.values()].filter(
      (row) => row.deletedAt === undefined,
    )
    return {
      accounts: this.accounts.size,
      folders: this.folders.size,
      messages: messages.length,
      unread: messages.filter((row) => row.unread).length,
      attachments: messages.reduce(
        (total, row) => total + row.attachments.length,
        0,
      ),
      bodyBytes: messages.reduce((total, row) => total + row.bodyBytes, 0),
      databaseBytes: 0,
      bodyCacheBytes: await this.size(),
    }
  }

  // ─── BodyCacheLike ─────────────────────────────────────────────

  async read(ref: MailRef, uidValidity: number): Promise<CachedBody | null> {
    const cached = this.bodies.get(refKey(ref))
    if (!cached || cached.uidValidity !== uidValidity) return null
    return cached
  }

  async write(ref: MailRef, body: CachedBody): Promise<number> {
    this.bodies.set(refKey(ref), body)
    return Buffer.byteLength(JSON.stringify(body), 'utf8')
  }

  async readRemoteImage(
    ref: MailRef,
    uidValidity: number,
    url: string,
  ): Promise<CachedRemoteImage | null> {
    const entry = this.remoteImages.get(`${refKey(ref)}\u0000${url}`)
    if (!entry || entry.uidValidity !== uidValidity) return null
    entry.lastAccess = Date.now()
    return {
      url: entry.url,
      contentType: entry.contentType,
      size: entry.size,
      dataUrl: entry.dataUrl,
      fetchedAt: entry.fetchedAt,
    }
  }

  async writeRemoteImage(
    ref: MailRef,
    uidValidity: number,
    image: RemoteImageCacheInput,
  ): Promise<boolean> {
    if (
      !image ||
      typeof image.url !== 'string' ||
      !/^https?:\/\//i.test(image.url)
    ) {
      return false
    }
    const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(image.dataUrl)
    if (!match?.[1] || !match[2]) return false
    const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
    if (bytes.length === 0 || bytes.length > MAX_INLINE_IMAGE_BYTES) {
      return false
    }
    const key = refKey(ref)
    const target = `${key}\u0000${image.url}`
    let total = 0
    for (const [entryKey, entry] of this.remoteImages) {
      if (entryKey === target) continue
      if (entry.refKey !== key || entry.uidValidity !== uidValidity) continue
      total += entry.size
    }
    if (total + bytes.length > MAX_INLINE_IMAGE_TOTAL_BYTES) return false
    this.remoteImages.set(target, {
      refKey: key,
      uidValidity,
      url: image.url,
      contentType: image.contentType || match[1],
      size: bytes.length,
      dataUrl: `data:${image.contentType || match[1]};base64,${bytes.toString('base64')}`,
      fetchedAt: Date.now(),
      lastAccess: Date.now(),
    })
    return true
  }

  async remove(ref: MailRef): Promise<void> {
    this.bodies.delete(refKey(ref))
    this.clearRemoteForKey(refKey(ref))
  }

  async removeMany(refs: MailRef[]): Promise<void> {
    for (const ref of refs) {
      this.bodies.delete(refKey(ref))
      this.clearRemoteForKey(refKey(ref))
    }
  }

  async move(
    fromRef: MailRef,
    toRef: MailRef,
    uidValidity: number,
  ): Promise<void> {
    const oldKey = refKey(fromRef)
    const newKey = refKey(toRef)
    if (oldKey === newKey) return
    const body = this.bodies.get(oldKey)
    if (body) {
      this.bodies.delete(oldKey)
      this.bodies.set(newKey, { ...body, uidValidity })
    }
    for (const [key, entry] of [...this.remoteImages.entries()]) {
      if (entry.refKey !== oldKey) continue
      this.remoteImages.delete(key)
      const nextKey = `${newKey}\u0000${entry.url}`
      this.remoteImages.set(nextKey, {
        ...entry,
        refKey: newKey,
        uidValidity,
      })
    }
  }

  async removeFolder(accountId: string, folder: string): Promise<void> {
    for (const key of [...this.bodies.keys()]) {
      const [rowAccount, rowFolder] = key.split('\u0000') as [string, string]
      if (rowAccount === accountId && rowFolder === folder) {
        this.bodies.delete(key)
      }
    }
    this.clearRemoteForPrefix(`${accountId}\u0000${folder}\u0000`)
  }

  private clearRemoteForKey(key: string): void {
    this.clearRemoteForPrefix(`${key}\u0000`)
  }

  private clearRemoteForPrefix(prefix: string): void {
    for (const key of [...this.remoteImages.keys()]) {
      if (key.startsWith(prefix)) this.remoteImages.delete(key)
    }
  }

  private clearResourcesForKey(key: string): void {
    this.clearResourcesForPrefix(`${key}\u0000`)
  }

  private clearResourcesForPrefix(prefix: string): void {
    for (const key of [...this.resources.keys()]) {
      if (key.startsWith(prefix)) this.resources.delete(key)
    }
    for (const key of [...this.contentHashes.keys()]) {
      if (key.startsWith(prefix)) this.contentHashes.delete(key)
    }
    for (const key of [...this.saved.keys()]) {
      if (key.startsWith(prefix)) this.saved.delete(key)
    }
    for (const key of [...this.savedAt.keys()]) {
      if (key.startsWith(prefix)) this.savedAt.delete(key)
    }
  }

  private attachmentResourceKeyOf(
    ref: MailRef,
    part: string,
  ): string | null {
    const row = this.rows.get(refKey(ref))
    if (!row) return null
    const items = row.attachments ?? []
    const keys = attachmentResourceKeys(items)
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      const resourceKey = keys[index]
      if (item?.part === part && resourceKey) return resourceKey
    }
    return null
  }

  async listBodyUids(
    accountId: string,
    folder: string,
  ): Promise<number[]> {
    const uids: number[] = []
    for (const key of this.bodies.keys()) {
      const [rowAccount, rowFolder, uid] = key.split('\u0000') as [
        string,
        string,
        string,
      ]
      if (rowAccount !== accountId || rowFolder !== folder) continue
      const parsed = Number(uid)
      if (Number.isInteger(parsed) && parsed > 0) uids.push(parsed)
    }
    return uids
  }

  async usage(): Promise<BodyCacheUsage[]> {
    const byAccount = new Map<string, BodyCacheUsage>()
    for (const [key, body] of this.bodies) {
      const [accountId] = key.split('\u0000') as [string, string]
      const item = byAccount.get(accountId) ?? {
        dir: accountId,
        bytes: 0,
        files: 0,
      }
      item.bytes += Buffer.byteLength(JSON.stringify(body), 'utf8')
      item.files += 1
      byAccount.set(accountId, item)
    }
    for (const [key, remote] of this.remoteImages) {
      const [accountId] = key.split('\u0000') as [string, string]
      const item = byAccount.get(accountId) ?? {
        dir: accountId,
        bytes: 0,
        files: 0,
      }
      item.bytes += remote.size + 128
      byAccount.set(accountId, item)
    }
    return [...byAccount.values()]
  }

  async size(): Promise<number> {
    const usage = await this.usage()
    return usage.reduce((total, item) => total + item.bytes, 0)
  }

  async clearAll(): Promise<void> {
    this.bodies.clear()
    this.remoteImages.clear()
  }

  // ─── 测试便利方法 ─────────────────────────────────────────────

  async readBody(
    accountId: string,
    folder: string,
    uid: number,
    uidValidity: number,
  ): Promise<CachedBody | null> {
    return this.read({ accountId, folder, uid }, uidValidity)
  }

  async messageOf(
    accountId: string,
    folder: string,
    uid: number,
  ): Promise<MessageRow | null> {
    return this.getMessage({ accountId, folder, uid })
  }

  private recount(accountId: string, folder: string): void {
    const state = this.folders.get(`${accountId}\u0000${folder}`)
    if (!state) return
    const rows = [...this.rows.values()].filter(
      (row) =>
        row.accountId === accountId &&
        row.folder === folder &&
        row.deletedAt === undefined,
    )
    state.totalCount = rows.length
    state.unreadCount = rows.filter((row) => row.unread).length
  }

  private pageOf(
    rows: MessageRow[],
    limit: number,
    cursor?: Cursor,
  ): Page<MailSummary> {
    const start = cursor
      ? rows.findIndex(
          (row) =>
            row.date < cursor.date ||
            (row.date === cursor.date && row.uid < cursor.uid),
        )
      : 0
    const slice = rows.slice(start < 0 ? rows.length : start)
    const items = slice.slice(0, limit).map((row) => summaryOfRow(row))
    const last = items[items.length - 1]
    return {
      items,
      ...(slice.length > limit && last
        ? { nextCursor: { date: last.date, uid: last.uid } }
        : {}),
    }
  }
}

function mergeResourceRow(
  base: MessageResourceRow,
  override: MessageResourceRow,
): MessageResourceRow {
  return {
    ...base,
    ...override,
    accountId: base.accountId,
    folder: base.folder,
    uid: base.uid,
    resourceKey: base.resourceKey,
    createdAt: base.createdAt,
    updatedAt: override.updatedAt,
  }
}

function summaryOfRow(row: MessageRow): MailSummary {
  return {
    ref: `email://${row.accountId}/${encodeURIComponent(row.folder)}/${row.uid}`,
    accountId: row.accountId,
    folder: row.folder,
    uid: row.uid,
    subject: row.subject,
    from: row.from[0] ?? { addr: '' },
    to: row.to,
    date: row.date,
    unread: row.unread,
    flagged: row.flags.includes('\\Flagged'),
    hasAttachment: row.hasAttachment,
    ...(row.snippet ? { snippet: row.snippet } : {}),
  }
}

/** 测试里常用的附件元数据。 */
export function attachmentOf(
  overrides: Partial<AttachmentMeta> = {},
): AttachmentMeta {
  return {
    part: '2',
    filename: 'file.pdf',
    contentType: 'application/pdf',
    size: 10,
    disposition: 'attachment',
    isInline: false,
    ...overrides,
  }
}
