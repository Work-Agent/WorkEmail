// ─── 测试用内存 MailStore ───────────────────────────────────────────
//
// 与 SQLite 版本共享同一套接口；同时实现 BodyCacheLike，方便 transport
// 测试直接注入，不启动 worker。

import type {
  AttachmentMeta,
  CachedBody,
  MailAccount,
} from '../src/shared/types'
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
  MessageRow,
  Page,
  StoreStats,
} from '../src/logic/store/store'
import { clampLimit, snippetOf } from '../src/logic/store/store'

export function refKey(ref: MailRef): string {
  return `${ref.accountId}\u0000${ref.folder}\u0000${ref.uid}`
}

export class MemoryStore implements MailStore, BodyCacheLike {
  readonly accounts = new Map<string, MailAccount>()
  readonly folders = new Map<string, FolderState>()
  readonly rows = new Map<string, MessageRow>()
  readonly bodies = new Map<string, CachedBody>()
  readonly saved = new Map<string, string>()
  readonly largeSaves = new Map<string, LargeAttachmentSaveRow>()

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
  ): Promise<void> {
    this.saved.set(`${refKey(ref)}\u0000${part}`, savedPath)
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

  async remove(ref: MailRef): Promise<void> {
    this.bodies.delete(refKey(ref))
  }

  async removeMany(refs: MailRef[]): Promise<void> {
    for (const ref of refs) this.bodies.delete(refKey(ref))
  }

  async removeFolder(accountId: string, folder: string): Promise<void> {
    for (const key of [...this.bodies.keys()]) {
      const [rowAccount, rowFolder] = key.split('\u0000') as [string, string]
      if (rowAccount === accountId && rowFolder === folder) {
        this.bodies.delete(key)
      }
    }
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
    return [...byAccount.values()]
  }

  async size(): Promise<number> {
    const usage = await this.usage()
    return usage.reduce((total, item) => total + item.bytes, 0)
  }

  async clearAll(): Promise<void> {
    this.bodies.clear()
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
