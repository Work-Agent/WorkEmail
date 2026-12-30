import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { ImapFlow } from 'imapflow'
import type {
  AttachmentMeta,
  BodySyncScope,
  EmailBodyPayload,
  MailAccount,
} from '../src/shared/types'
import type { FolderState, MessageRow } from '../src/logic/store/store'
import type {
  ContactInput,
  ContactRow,
  DraftInput,
  DraftRow,
} from '../src/logic/store/local-store'
import type { ImapConnection } from '../src/logic/sync/connection'
import { EmailFiles } from '../src/logic/files'
import {
  createEmailPageApi,
  type EmailListChangedEvent,
  type EmailPageApiDeps,
} from '../src/logic/page-api'
import { messageRef } from '../src/logic/ref'
import {
  inlineResourceKey,
  remoteResourceKey,
} from '../src/logic/resource-keys'
import { sha256Hex } from '../src/logic/content-hash'
import { MemoryStore } from './memory-store'
import {
  accountOf,
  bodyOf,
  payloadOf,
  PNG_BASE64,
  PNG_BYTES,
  summaryOf,
} from './fixtures'

const REF = messageRef('acc-1', 'INBOX', 1)

class FakeClient {
  readonly calls: string[] = []
  readonly flagsAdds: Array<{ range: string; flags: string[] }> = []
  readonly flagsRemoves: Array<{ range: string; flags: string[] }> = []
  readonly moves: Array<{ range: string; destination: string }> = []
  readonly deletes: string[] = []
  closes = 0
  downloads: Array<{ uid: number; part: string }> = []
  fetchLengths: number[] = []
  downloadBytes: Buffer = Buffer.from('attachment-bytes')
  /** fetchOne 返回的是 IMAP 原始编码字节（base64 文本），不是解码后的图。 */
  fetchBytes: Buffer = Buffer.from(PNG_BASE64)
  /** withMailbox 打开后的邮箱信息；测试可改 uidValidity 模拟重建。 */
  mailbox: { uidValidity: number } = { uidValidity: 100 }
  /** 服务器未读 UID 集合；+FLAGS (\Seen) 后移除成功标记的 UID。 */
  unseenUids: number[] = []
  /** 这些 UID 的已读标记始终不生效（模拟单批失败或操作期间新到）。 */
  readonly stickyUnseen = new Set<number>()
  /** 按调用顺序覆盖 search 返回值；用完后回落到 unseenUids。 */
  readonly searchOverrides: Array<number[] | false> = []
  readonly searchCalls: Array<{
    query: Record<string, unknown>
    uid: boolean
  }> = []
  mailboxOpens = 0

  async mailboxOpen(
    _path: string,
    _options?: { readOnly?: boolean },
  ): Promise<{ uidValidity: number }> {
    this.mailboxOpens += 1
    return this.mailbox
  }

  async search(
    query: Record<string, unknown>,
    options: { uid?: boolean } = {},
  ): Promise<number[] | false> {
    this.searchCalls.push({ query, uid: options.uid === true })
    const override = this.searchOverrides.shift()
    if (override !== undefined) return override
    if (query['seen'] === false) {
      return [...this.unseenUids].sort((left, right) => left - right)
    }
    return []
  }

  async messageFlagsAdd(
    range: string,
    flags: string[],
  ): Promise<boolean> {
    this.flagsAdds.push({ range, flags })
    if (flags.includes('\\Seen')) {
      const marked = new Set(range.split(',').map(Number))
      const keep = (uid: number): boolean =>
        !marked.has(uid) || this.stickyUnseen.has(uid)
      this.unseenUids = this.unseenUids.filter(keep)
    }
    return true
  }

  async messageFlagsRemove(
    range: string,
    flags: string[],
  ): Promise<boolean> {
    this.flagsRemoves.push({ range, flags })
    return true
  }

  /** 测试可覆盖 MOVE 返回的 uidMap/uidValidity，默认空映射走旧清理逻辑。 */
  moveResult: object = { uidMap: new Map(), uidValidity: 100 }

  async messageMove(range: string, destination: string): Promise<object> {
    this.moves.push({ range, destination })
    return this.moveResult
  }

  async messageDelete(range: string): Promise<boolean> {
    this.deletes.push(range)
    return true
  }

  async mailboxClose(): Promise<boolean> {
    this.closes += 1
    return true
  }

  async download(
    uid: number,
    part: string,
  ): Promise<{ content: Readable }> {
    this.downloads.push({ uid, part })
    return { content: Readable.from([this.downloadBytes]) }
  }

  async fetchOne(
    _uid: number,
    query: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parts = query['bodyParts'] as Array<{ maxLength?: number }>
    if (parts[0]?.maxLength !== undefined) {
      this.fetchLengths.push(parts[0].maxLength)
    }
    return { bodyParts: new Map([['2', this.fetchBytes]]) }
  }
}

class FakeConnection {
  readonly client = new FakeClient()
  readonly mailboxes: Array<{ folder: string; readOnly: boolean }> = []
  readonly appends: Array<{
    folder: string
    raw: Buffer
    flags?: string[]
  }> = []
  listEntries: Array<{
    path: string
    name: string
    specialUse?: string
    flags: Set<string>
    status?: {
      messages?: number
      unseen?: number
      uidValidity?: bigint
      uidNext?: number
    }
  }> = [
    {
      path: 'INBOX',
      name: 'INBOX',
      flags: new Set(),
      status: {
        messages: 3,
        unseen: 1,
        uidValidity: 100n,
        uidNext: 4,
      },
    },
    {
      path: 'Sent',
      name: 'Sent',
      specialUse: '\\Sent',
      flags: new Set(),
      status: {
        messages: 2,
        unseen: 0,
        uidValidity: 100n,
        uidNext: 3,
      },
    },
  ]
  appendResult: object | false = { uid: 1, uidValidity: 100 }

  async run<T>(task: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = {
      list: async () => this.listEntries,
      // 写操作后校准文件夹计数时调用；值来自 listEntries 的 STATUS。
      status: async (folder: string) => {
        const entry = this.listEntries.find((item) => item.path === folder)
        if (!entry?.status) return false
        return {
          messages: entry.status.messages ?? 0,
          unseen: entry.status.unseen ?? 0,
        }
      },
      append: async (
        folder: string,
        raw: Buffer,
        flags?: string[],
      ): Promise<object | false> => {
        this.appends.push({ folder, raw, ...(flags ? { flags } : {}) })
        return this.appendResult
      },
    }
    return task(client as unknown as ImapFlow)
  }

  async withMailbox<T>(
    folder: string,
    task: (client: ImapFlow) => Promise<T>,
    options: { readOnly?: boolean } = {},
  ): Promise<T> {
    this.mailboxes.push({
      folder,
      readOnly: options.readOnly !== false,
    })
    return task(this.client as unknown as ImapFlow)
  }
}

interface Harness {
  api: Record<string, (input?: unknown) => Promise<unknown>>
  store: MemoryStore
  engine: FakeEngine
  connection: FakeConnection
  settings: FakeSettings
  secrets: FakeSecrets
  local: FakeLocal
  payload: EmailBodyPayload
  dataDir: string
  /** 插件临时区：tmp: token 的根。 */
  tempDir: string
  files: EmailFiles
  /** 模拟宿主签发 in: 导入 token。 */
  inputToken(path: string): string
  /** 模拟宿主签发 save: 写出 token。 */
  saveToken(path: string): string
  deliveries: Array<{
    smtp: unknown
    password: string
    account: MailAccount
    raw: Buffer
    envelope: { from: string; to: string[] }
  }>
  logs: string[]
}

class FakeEngine {
  readonly events: string[] = []
  readonly syncs: Array<{ accountId?: string; folder: string }> = []
  readonly bodySyncs: Array<{
    accountId: string
    folder: string
    scope: BodySyncScope
  }> = []
  readonly bodyCancels: string[] = []
  /** 模拟正在同步正文的账号；清理缓存时应被拒绝。 */
  readonly bodySyncing = new Set<string>()
  readonly accounts = new Map<string, MailAccount>()
  readonly connectionValue = new FakeConnection()
  reloads = 0

  constructor(accounts: MailAccount[]) {
    for (const account of accounts) this.accounts.set(account.id, account)
  }

  account(accountId: string): MailAccount | null {
    return this.accounts.get(accountId) ?? null
  }

  accountsList(): MailAccount[] {
    return [...this.accounts.values()]
  }

  async ready(): Promise<void> {}

  async state(): Promise<unknown> {
    return {
      accounts: [],
      folders: {},
      syncing: [],
      syncIntervalMs: 1,
      bodySync: [],
      bodySyncSeq: 0,
    }
  }

  async syncBodies(
    accountId: string,
    folder: string,
    scope: BodySyncScope,
  ): Promise<{ total: number }> {
    this.bodySyncs.push({ accountId, folder, scope })
    return { total: 2 }
  }

  cancelBodySync(accountId: string): { cancelled: boolean } {
    this.bodyCancels.push(accountId)
    return { cancelled: false }
  }

  bodySyncingOf(accountId: string): boolean {
    return this.bodySyncing.has(accountId)
  }

  async reload(): Promise<void> {
    this.reloads += 1
    this.events.push('reload')
  }

  stopAccount(accountId: string): void {
    this.events.push(`stop:${accountId}`)
  }

  async sync(
    accountId?: string,
    folder = 'INBOX',
  ): Promise<unknown[]> {
    this.syncs.push({
      ...(accountId ? { accountId } : {}),
      folder,
    })
    return []
  }

  /** 页面“加载更多”调用记录；测试可定制返回值。 */
  readonly loadMores: Array<{ accountId: string; folder: string }> = []
  loadMoreResult: { added: number; hasMore: boolean } = {
    added: 0,
    hasMore: false,
  }

  async loadMoreHistory(
    accountId: string,
    folder: string,
  ): Promise<{ added: number; hasMore: boolean }> {
    this.loadMores.push({ accountId, folder })
    return this.loadMoreResult
  }

  async connection(): Promise<ImapConnection> {
    return this.connectionValue as unknown as ImapConnection
  }
}

class FakeSettings {
  readonly data = new Map<string, unknown>()
  readonly events = new Array<string>()

  async get<T>(key: string, fallback: T): Promise<T> {
    return this.data.has(key) ? (this.data.get(key) as T) : fallback
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value)
    this.events.push(`set:${key}`)
  }
}

class FakeSecrets {
  readonly data = new Map<string, string>()

  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null
  }

  async set(key: string, value: string | null): Promise<void> {
    if (value === null) this.data.delete(key)
    else this.data.set(key, value)
  }

  status(): { available: boolean; backend?: string; reason?: string } {
    return { available: true, backend: 'keychain' }
  }
}

class FakeLocal {
  readonly contacts = new Map<string, ContactRow>()
  readonly drafts = new Map<string, DraftRow>()
  private sequence = 0

  async list(accountId: string | null): Promise<ContactRow[]> {
    return [...this.contacts.values()].filter(
      (row) => !accountId || !row.accountId || row.accountId === accountId,
    )
  }

  async search(
    accountId: string | null,
    text: string,
  ): Promise<ContactRow[]> {
    const needle = text.toLowerCase()
    return (await this.list(accountId)).filter(
      (row) =>
        row.email.toLowerCase().includes(needle) ||
        (row.name ?? '').toLowerCase().includes(needle),
    )
  }

  async save(input: ContactInput): Promise<ContactRow> {
    const id = input.id ?? `contact-${++this.sequence}`
    const previous = this.contacts.get(id)
    const now = Date.now()
    const row: ContactRow = {
      id,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.name ? { name: input.name } : {}),
      email: input.email,
      ...(input.org ? { org: input.org } : {}),
      ...(input.note ? { note: input.note } : {}),
      useCount: previous?.useCount ?? 0,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    this.contacts.set(id, row)
    return row
  }

  async remove(id: string): Promise<void> {
    this.contacts.delete(id)
  }

  async touch(id: string): Promise<void> {
    const row = this.contacts.get(id)
    if (row) {
      row.useCount += 1
      row.lastUsedAt = Date.now()
    }
  }

  async saveDraft(input: DraftInput): Promise<DraftRow> {
    const id = input.id ?? `draft-${++this.sequence}`
    const row: DraftRow = {
      id,
      accountId: input.accountId,
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      references: input.references ?? [],
      to: input.to ?? [],
      cc: input.cc ?? [],
      bcc: input.bcc ?? [],
      subject: input.subject ?? '',
      ...(input.bodyText !== undefined ? { bodyText: input.bodyText } : {}),
      ...(input.bodyHtml !== undefined ? { bodyHtml: input.bodyHtml } : {}),
      attachments: input.attachments ?? [],
      updatedAt: Date.now(),
    }
    this.drafts.set(id, row)
    return row
  }

  async listDrafts(accountId: string | null): Promise<DraftRow[]> {
    return [...this.drafts.values()].filter(
      (row) => !accountId || row.accountId === accountId,
    )
  }

  async getDraft(id: string): Promise<DraftRow | null> {
    return this.drafts.get(id) ?? null
  }

  async removeDraft(id: string): Promise<void> {
    this.drafts.delete(id)
  }
}

/** 助手写草稿时宿主打开页面的入参。 */
type OpenPageInput = Parameters<
  NonNullable<EmailPageApiDeps['openSelfPage']>
>[0]

async function setup(
  options: {
    payload?: EmailBodyPayload
    folders?: FolderState[]
    rows?: MessageRow[]
    accounts?: MailAccount[]
    settings?: FakeSettings
    secrets?: FakeSecrets
    deliver?: EmailPageApiDeps['deliver']
    onListChanged?: EmailPageApiDeps['notifyListChanged']
    onDraftsChanged?: EmailPageApiDeps['notifyDraftsChanged']
    onOpenSelfPage?: EmailPageApiDeps['openSelfPage']
    onReplyRequested?: EmailPageApiDeps['notifyReplyRequested']
    largeAttachment?: EmailPageApiDeps['largeAttachment']
  } = {},
): Promise<Harness> {
  const store = new MemoryStore()
  const rows = options.rows ?? [summaryOf()]
  await store.upsertMessages(rows)
  for (const folder of options.folders ?? []) {
    await store.upsertFolder(folder)
  }
  const accounts = options.accounts ?? [accountOf()]
  const engine = new FakeEngine(accounts)
  const settings = options.settings ?? new FakeSettings()
  const secrets = options.secrets ?? new FakeSecrets()
  const payload =
    options.payload ?? payloadOf(bodyOf(), { attachments: [] })
  const dataDir = await mkdtemp(join(tmpdir(), 'email-page-data-'))
  const tempDir = await mkdtemp(join(tmpdir(), 'email-page-tmp-'))
  const local = new FakeLocal()
  const deliveries: Harness['deliveries'] = []
  const logs: string[] = []
  // 测试等价于宿主文件服务：把测试签发的 token 映射到真实路径。
  const inputs = new Map<string, string>()
  const saves = new Map<string, string>()
  let fileSeq = 0
  const files = new EmailFiles({
    tempDir,
    resolveInput(token) {
      const path = inputs.get(token)
      if (!path) throw new Error('文件 token 无效')
      return path
    },
    resolveSave(token) {
      const path = saves.get(token)
      if (!path) throw new Error('文件 token 已过期')
      return path
    },
  })
  const deps: EmailPageApiDeps = {
    engine: engine as unknown as EmailPageApiDeps['engine'],
    store,
    local,
    body: {
      payload: async () => payload,
      payloadFast: async () => payload,
      loadInlineImage: async () => {
        throw new Error('测试未实现内嵌图片按需加载')
      },
    },
    bodyCache: store,
    dataDir,
    tempDir,
    files,
    largeAttachment: options.largeAttachment ?? {
      saveTo: async () => {
        throw new Error('测试未实现超大附件下载')
      },
    },
    settings,
    secrets,
    log: (message) => logs.push(message),
    ...(options.onListChanged
      ? { notifyListChanged: options.onListChanged }
      : {}),
    ...(options.onDraftsChanged
      ? { notifyDraftsChanged: options.onDraftsChanged }
      : {}),
    ...(options.onOpenSelfPage
      ? { openSelfPage: options.onOpenSelfPage }
      : {}),
    ...(options.onReplyRequested
      ? { notifyReplyRequested: options.onReplyRequested }
      : {}),
    deliver:
      options.deliver ??
      (async (delivery) => {
        deliveries.push(delivery)
        return '<sent@example.com>'
      }),
  }
  return {
    api: createEmailPageApi(deps) as unknown as Harness['api'],
    store,
    engine,
    connection: engine.connectionValue,
    settings,
    secrets,
    local,
    payload,
    dataDir,
    tempDir,
    files,
    inputToken(path: string) {
      const token = `in:test-${++fileSeq}`
      inputs.set(token, path)
      return token
    },
    saveToken(path: string) {
      const token = `save:test-${++fileSeq}`
      saves.set(token, path)
      return token
    },
    deliveries,
    logs,
  }
}

function folderState(name: string): FolderState {
  return {
    accountId: 'acc-1',
    name,
    uidValidity: 100,
    uidNext: 10,
    totalCount: 0,
    unreadCount: 0,
  }
}

function attachmentOf(
  overrides: Partial<AttachmentMeta> = {},
): AttachmentMeta {
  return {
    part: '2',
    filename: 'report.bin',
    contentType: 'application/octet-stream',
    size: 16,
    encoding: 'base64',
    disposition: 'attachment',
    isInline: false,
    ...overrides,
  }
}

async function cleanup(harness: Harness): Promise<void> {
  await rm(harness.dataDir, { recursive: true, force: true })
  await rm(harness.tempDir, { recursive: true, force: true })
}

test('mail.list 与 mail.search 校验账号并只返回摘要', async () => {
  const harness = await setup()
  try {
    const page = (await harness.api['mail.list']!({
      accountId: 'acc-1',
      folder: 'INBOX',
      limit: 10,
    })) as { items: Array<{ ref: string; subject: string }> }
    assert.equal(page.items.length, 1)
    assert.equal(page.items[0]!.ref, REF)
    assert.equal(page.items[0]!.subject, '测试邮件')

    await assert.rejects(
      async () =>
        harness.api['mail.list']!({ accountId: 'missing', folder: 'INBOX' }),
      /账号不存在/,
    )

    const found = (await harness.api['mail.search']!({
      text: '测试',
      accountIds: ['acc-1'],
    })) as { items: Array<{ ref: string }> }
    assert.equal(found.items.length, 1)

    await assert.rejects(
      async () =>
        harness.api['mail.search']!({ accountIds: ['missing'] }),
      /账号不存在/,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.markRead 与 markFlagged 写服务器后更新本地 flags', async () => {
  const changes: EmailListChangedEvent[] = []
  const harness = await setup({
    onListChanged: (event) => changes.push(event),
  })
  try {
    await harness.api['mail.markRead']!({ refs: [REF] })
    assert.deepEqual(harness.connection.client.flagsAdds, [
      { range: '1', flags: ['\\Seen'] },
    ])
    const row = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.ok(row?.flags.includes('\\Seen'))
    assert.equal(row?.unread, false)

    // 缺省 flagged 为 true：加星标后本地 flags 同步包含 \Flagged。
    await harness.api['mail.markFlagged']!({ refs: [REF] })
    assert.deepEqual(harness.connection.client.flagsAdds[1], {
      range: '1',
      flags: ['\\Flagged'],
    })
    const flaggedRow = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.ok(flaggedRow?.flags.includes('\\Flagged'))

    await harness.api['mail.markFlagged']!({ refs: [REF], flagged: false })
    assert.deepEqual(harness.connection.client.flagsRemoves, [
      { range: '1', flags: ['\\Flagged'] },
    ])
    const unflaggedRow = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.ok(!unflaggedRow?.flags.includes('\\Flagged'))
    assert.deepEqual(changes, [
      { reason: 'messages', accountId: 'acc-1' },
      { reason: 'messages', accountId: 'acc-1' },
      { reason: 'messages', accountId: 'acc-1' },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('mail.markRead 后用服务器 STATUS 校准文件夹计数', async () => {
  const harness = await setup({ folders: [folderState('INBOX')] })
  try {
    // 本地窗口只有 1 封；服务器 INBOX 全量 900 封、未读 716。
    // 标记已读后必须把 folders 计数校准回服务器值，而不是窗口值。
    harness.connection.listEntries[0]!.status = {
      messages: 900,
      unseen: 716,
      uidValidity: 100n,
      uidNext: 4,
    }
    await harness.api['mail.markRead']!({ refs: [REF] })

    const folder = await harness.store.getFolder('acc-1', 'INBOX')
    assert.equal(folder?.totalCount, 900)
    assert.equal(folder?.unreadCount, 716)
  } finally {
    await cleanup(harness)
  }
})

test('mail.markAllRead 分批标已读并按复查结果一次性同步本地已读状态', async () => {
  const changes: EmailListChangedEvent[] = []
  const inbox = folderState('INBOX')
  inbox.totalCount = 900
  inbox.unreadCount = 500
  const harness = await setup({
    folders: [inbox, folderState('Sent')],
    rows: [
      // 本地未读，服务器未读：本次标记成功。
      summaryOf({ uid: 1, flags: ['\\Flagged'] }),
      // 本地已读：保持已读。
      summaryOf({ uid: 2, flags: ['\\Seen'] }),
      // 本地未读但服务器早已已读：按复查结果校准为已读。
      summaryOf({ uid: 3 }),
      // 本地未读，服务器未读：本次标记成功。
      summaryOf({ uid: 4 }),
      // 其他文件夹的同 UID 行不受影响。
      summaryOf({ uid: 1, folder: 'Sent' }),
    ],
    onListChanged: (event) => changes.push(event),
  })
  try {
    harness.connection.client.unseenUids = [4, 1]
    const result = await harness.api['mail.markAllRead']!({
      accountId: 'acc-1',
      folder: 'INBOX',
    })
    assert.deepEqual(result, { marked: 2, remaining: 0 })
    // 开头一次未读查询 + 全部批次后一次复查。
    assert.deepEqual(harness.connection.client.searchCalls, [
      { query: { seen: false }, uid: true },
      { query: { seen: false }, uid: true },
    ])
    assert.deepEqual(harness.connection.client.flagsAdds, [
      { range: '1,4', flags: ['\\Seen'] },
    ])
    assert.equal(
      harness.connection.mailboxes[0]?.readOnly,
      false,
      '写操作应以读写方式打开邮箱',
    )

    const row1 = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.equal(row1?.unread, false)
    assert.deepEqual(row1?.flags, ['\\Flagged', '\\Seen'])
    const row2 = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 2,
    })
    assert.equal(row2?.unread, false)
    const row3 = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 3,
    })
    assert.equal(row3?.unread, false)
    assert.ok(row3?.flags.includes('\\Seen'))
    const row4 = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 4,
    })
    assert.equal(row4?.unread, false)
    const sentRow = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'Sent',
      uid: 1,
    })
    assert.equal(sentRow?.unread, true)
    assert.deepEqual(changes, [{ reason: 'messages', accountId: 'acc-1' }])

    // 未读数以复查 SEARCH 的空结果为准清零，totalCount 保持原值；
    // FakeConnection 默认 STATUS 仍报 unseen 1（模拟 STORE 后的过期旧值），不得覆盖。
    const folder = await harness.store.getFolder('acc-1', 'INBOX')
    assert.equal(folder?.totalCount, 900)
    assert.equal(folder?.unreadCount, 0)
  } finally {
    await cleanup(harness)
  }
})

test('mail.markAllRead 未读超过 500 封时分批执行，全部完成后才复查', async () => {
  const harness = await setup({ folders: [folderState('INBOX')] })
  try {
    harness.connection.client.unseenUids = Array.from(
      { length: 1001 },
      (_, index) => index + 1,
    )
    const result = await harness.api['mail.markAllRead']!({
      accountId: 'acc-1',
      folder: 'INBOX',
    })
    assert.deepEqual(result, { marked: 1001, remaining: 0 })
    const adds = harness.connection.client.flagsAdds
    assert.equal(adds.length, 3)
    const batches = adds.map((item) => item.range.split(','))
    assert.deepEqual(
      batches.map((uids) => uids.length),
      [500, 500, 1],
    )
    assert.equal(batches[0]![0], '1')
    assert.equal(batches[0]![499], '500')
    assert.equal(batches[1]![0], '501')
    assert.equal(batches[1]![499], '1000')
    assert.equal(batches[2]![0], '1001')
    // 只在全部批次完成后复查一次。
    assert.equal(harness.connection.client.searchCalls.length, 2)
    // 本地窗口行也按复查结果（全部已读）同步。
    const row = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.equal(row?.unread, false)
  } finally {
    await cleanup(harness)
  }
})

test('mail.markAllRead 以复查结果为准：剩余未读保留在本地并计入 remaining', async () => {
  const changes: EmailListChangedEvent[] = []
  const inbox = folderState('INBOX')
  inbox.totalCount = 3
  inbox.unreadCount = 3
  const harness = await setup({
    folders: [inbox],
    rows: [
      summaryOf({ uid: 1 }),
      // 本地已读但服务器复查仍排在未读集合中：按复查结果改回未读。
      summaryOf({ uid: 2, flags: ['\\Seen'] }),
      // 本地未读但服务器早已已读：按复查结果校准为已读。
      summaryOf({ uid: 3 }),
    ],
    onListChanged: (event) => changes.push(event),
  })
  try {
    harness.connection.client.unseenUids = [1, 2, 3]
    // UID 2 的标记不生效：模拟单批失败或操作期间状态变化。
    harness.connection.client.stickyUnseen.add(2)
    const result = await harness.api['mail.markAllRead']!({
      accountId: 'acc-1',
      folder: 'INBOX',
    })
    assert.deepEqual(result, { marked: 2, remaining: 1 })
    const row1 = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.equal(row1?.unread, false)
    const row2 = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 2,
    })
    assert.equal(row2?.unread, true)
    assert.ok(!row2?.flags.includes('\\Seen'))
    const row3 = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 3,
    })
    assert.equal(row3?.unread, false)
    assert.deepEqual(changes, [{ reason: 'messages', accountId: 'acc-1' }])
    // 文件夹未读数取复查结果的未读封数（1），totalCount 保持原值。
    const folder = await harness.store.getFolder('acc-1', 'INBOX')
    assert.equal(folder?.totalCount, 3)
    assert.equal(folder?.unreadCount, 1)
  } finally {
    await cleanup(harness)
  }
})

test('mail.markAllRead SEARCH 看不到未读但服务器计数非零时保留服务器计数', async () => {
  const changes: EmailListChangedEvent[] = []
  const inbox = folderState('INBOX')
  inbox.totalCount = 1710
  inbox.unreadCount = 2
  const harness = await setup({
    folders: [inbox],
    rows: [summaryOf({ uid: 1, flags: ['\\Seen'] })],
    onListChanged: (event) => changes.push(event),
  })
  try {
    // 官方客户端刚改未读：SEARCH 尚未同步返回 0，LIST-STATUS 已报 2。
    harness.connection.client.unseenUids = []
    harness.connection.listEntries[0]!.status = {
      messages: 1710,
      unseen: 2,
      uidValidity: 100n,
      uidNext: 8,
    }
    const result = await harness.api['mail.markAllRead']!({
      accountId: 'acc-1',
      folder: 'INBOX',
    })
    assert.deepEqual(result, { marked: 0, remaining: 2 })
    assert.equal(harness.connection.client.flagsAdds.length, 0)
    // 不把服务器未读数 2 覆盖成 0。
    const folder = await harness.store.getFolder('acc-1', 'INBOX')
    assert.equal(folder?.totalCount, 1710)
    assert.equal(folder?.unreadCount, 2)
    assert.deepEqual(changes, [{ reason: 'messages', accountId: 'acc-1' }])
    assert.ok(
      harness.logs.some(
        (line) =>
          line.includes('SEARCH 未读 0 封') &&
          line.includes('LIST-STATUS 未读 2') &&
          line.includes('最终剩余 2'),
      ),
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.markAllRead 复查失败时报错且不改动本地数据库', async () => {
  const changes: EmailListChangedEvent[] = []
  const harness = await setup({
    folders: [folderState('INBOX')],
    onListChanged: (event) => changes.push(event),
  })
  try {
    // 首次 SEARCH 成功，全部批次后的复查返回 false。
    harness.connection.client.searchOverrides.push([1], false)
    await assert.rejects(
      async () =>
        harness.api['mail.markAllRead']!({
          accountId: 'acc-1',
          folder: 'INBOX',
        }),
      /未读 SEARCH 未返回 UID 列表/,
    )
    assert.equal(harness.connection.client.flagsAdds.length, 1)
    const row = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.equal(row?.unread, true)
    assert.deepEqual(changes, [])
  } finally {
    await cleanup(harness)
  }
})

test('mail.markAllRead 首次未读查询失败时不执行标记也不动本地', async () => {
  const harness = await setup({ folders: [folderState('INBOX')] })
  try {
    harness.connection.client.searchOverrides.push(false)
    await assert.rejects(
      async () =>
        harness.api['mail.markAllRead']!({
          accountId: 'acc-1',
          folder: 'INBOX',
        }),
      /未读 SEARCH 未返回 UID 列表/,
    )
    assert.equal(harness.connection.client.flagsAdds.length, 0)
    const row = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.equal(row?.unread, true)
  } finally {
    await cleanup(harness)
  }
})

test('mail.markAllRead UIDVALIDITY 变化时跳过本地同步但仍刷新计数', async () => {
  const inbox = folderState('INBOX')
  inbox.totalCount = 1710
  inbox.unreadCount = 500
  const harness = await setup({
    folders: [inbox],
    rows: [summaryOf({ uid: 1 })],
  })
  try {
    harness.connection.client.mailbox = { uidValidity: 200 }
    harness.connection.client.unseenUids = [1]
    const result = await harness.api['mail.markAllRead']!({
      accountId: 'acc-1',
      folder: 'INBOX',
    })
    assert.deepEqual(result, { marked: 1, remaining: 0 })
    const row = await harness.store.getMessage({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 1,
    })
    assert.equal(row?.unread, true)
    assert.ok(
      harness.logs.some((line) => line.includes('UIDVALIDITY 已变化')),
    )
    // 本地行未改，但 folders 未读数仍按服务器复查结果（已清零）刷新。
    const folder = await harness.store.getFolder('acc-1', 'INBOX')
    assert.equal(folder?.totalCount, 1710)
    assert.equal(folder?.unreadCount, 0)
  } finally {
    await cleanup(harness)
  }
})

test('mail.move 校验目标文件夹并在成功后清理源行与正文缓存', async () => {
  const changes: EmailListChangedEvent[] = []
  const harness = await setup({
    folders: [folderState('Archive')],
    onListChanged: (event) => changes.push(event),
  })
  try {
    await harness.store.write(
      { accountId: 'acc-1', folder: 'INBOX', uid: 1 },
      {
        schema: 3,
        uidValidity: 100,
        text: '正文',
        textTruncated: false,
        htmlTruncated: false,
        fetchedAt: Date.now(),
      },
    )
    await assert.rejects(
      async () =>
        harness.api['mail.move']!({ refs: [REF], folder: 'Missing' }),
      /目标文件夹不存在/,
    )
    // 校验阶段失败不能通知列表。
    assert.deepEqual(changes, [])

    await harness.api['mail.move']!({
      refs: [REF],
      folder: 'Archive',
    })
    assert.deepEqual(changes, [{ reason: 'messages', accountId: 'acc-1' }])
    assert.deepEqual(harness.connection.client.moves, [
      { range: '1', destination: 'Archive' },
    ])
    assert.equal(
      await harness.store.getMessage({
        accountId: 'acc-1',
        folder: 'INBOX',
        uid: 1,
      }),
      null,
    )
    assert.equal(harness.store.bodies.size, 0)
    assert.ok(
      harness.logs.some((line) =>
        line.includes('移动后未取得目标 UID 映射'),
      ),
    )
    assert.deepEqual(harness.engine.syncs, [
      { accountId: 'acc-1', folder: 'Archive' },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('mail.delete 先软删，有回收站时移动，无回收站/永久删除调用 EXPUNGE', async () => {
  const softChanges: EmailListChangedEvent[] = []
  const soft = await setup({
    onListChanged: (event) => softChanges.push(event),
  })
  try {
    const result = (await soft.api['mail.delete']!({ refs: [REF] })) as {
      deleted: number
      permanent: boolean
    }
    assert.equal(result.deleted, 1)
    // 无回收站时实际执行了永久删除，返回值需如实标记，页面才能正确提示。
    assert.equal(result.permanent, true)
    // 无回收站：服务器 STORE \Deleted + EXPUNGE，本地随后硬删。
    assert.deepEqual(soft.connection.client.deletes, ['1'])
    assert.equal(soft.connection.client.closes, 1)
    assert.equal(
      (await soft.store.listFolder('acc-1', 'INBOX')).items.length,
      0,
    )
    assert.deepEqual(softChanges, [
      { reason: 'messages', accountId: 'acc-1' },
    ])
  } finally {
    await cleanup(soft)
  }

  const trashedChanges: EmailListChangedEvent[] = []
  const trashed = await setup({
    folders: [folderState('Trash')],
    onListChanged: (event) => trashedChanges.push(event),
  })
  try {
    const result = (await trashed.api['mail.delete']!({ refs: [REF] })) as {
      deleted: number
      folder: string
    }
    assert.equal(result.folder, 'Trash')
    assert.deepEqual(trashed.connection.client.moves, [
      { range: '1', destination: 'Trash' },
    ])
    assert.deepEqual(trashedChanges, [
      { reason: 'messages', accountId: 'acc-1' },
    ])
  } finally {
    await cleanup(trashed)
  }

  const permanentChanges: EmailListChangedEvent[] = []
  const permanent = await setup({
    onListChanged: (event) => permanentChanges.push(event),
  })
  try {
    await permanent.api['mail.delete']!({ refs: [REF], permanent: true })
    assert.deepEqual(permanent.connection.client.deletes, ['1'])
    assert.equal(permanent.connection.client.closes, 1)
    assert.equal(
      await permanent.store.getMessage({
        accountId: 'acc-1',
        folder: 'INBOX',
        uid: 1,
      }),
      null,
    )
    assert.deepEqual(permanentChanges, [
      { reason: 'messages', accountId: 'acc-1' },
    ])
  } finally {
    await cleanup(permanent)
  }
})

test('mail.delete 从回收站删除时永久删除，不移动到其他回收站文件夹', async () => {
  const trashRef = messageRef('acc-1', 'Trash', 1)
  const hash = sha256Hex('回收站附件')
  const harness = await setup({
    rows: [
      summaryOf({
        folder: 'Trash',
        hasAttachment: true,
        attachments: [
          attachmentOf({
            part: '2',
            filename: 'trash-report.bin',
            contentType: 'application/octet-stream',
            size: 16,
          }),
        ],
      }),
    ],
    folders: [
      folderState('Trash'),
      { ...folderState('Deleted Items'), specialUse: '\\Trash' },
    ],
  })
  try {
    await harness.store.setAttachmentSaved(
      { accountId: 'acc-1', folder: 'Trash', uid: 1 },
      '2',
      '/saved/trash-report.bin',
      hash,
    )
    const result = (await harness.api['mail.delete']!({
      refs: [trashRef],
    })) as { deleted: number; permanent: boolean; folder?: string }
    assert.equal(result.deleted, 1)
    assert.equal(result.permanent, true)
    assert.equal(result.folder, undefined)
    assert.deepEqual(harness.connection.client.deletes, ['1'])
    assert.equal(harness.connection.client.moves.length, 0)
    // 永久删除级联清理资源保存路径与内容哈希。
    assert.deepEqual(
      await harness.store.listResourcesBySavedPath('/saved/trash-report.bin'),
      [],
    )
    assert.deepEqual(
      await harness.store.listResourcesByContentHash(hash),
      [],
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.delete 支持按 SPECIAL-USE 识别非标准命名的回收站文件夹', async () => {
  const harness = await setup({
    folders: [
      { ...folderState('Remove Me'), specialUse: '\\Trash' },
    ],
  })
  try {
    const result = (await harness.api['mail.delete']!({ refs: [REF] })) as {
      folder?: string
    }
    assert.equal(result.folder, 'Remove Me')
    assert.deepEqual(harness.connection.client.moves, [
      { range: '1', destination: 'Remove Me' },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('mail.delete 服务器失败保留软删，重试成功后才硬删', async () => {
  const harness = await setup()
  try {
    const client = harness.connection.client
    client.messageDelete = async () => false
    await assert.rejects(
      () => harness.api['mail.delete']!({ refs: [REF] }),
      /服务器拒绝删除邮件/,
    )
    // 列表已过滤，但软删行仍在；重试同一 ref 必须能加载到。
    assert.equal(
      (await harness.store.listFolder('acc-1', 'INBOX')).items.length,
      0,
    )
    assert.ok(
      await harness.store.getDeletedMessage({
        accountId: 'acc-1',
        folder: 'INBOX',
        uid: 1,
      }),
    )

    client.messageDelete = async () => true
    const retry = (await harness.api['mail.delete']!({ refs: [REF] })) as {
      deleted: number
    }
    assert.equal(retry.deleted, 1)
    assert.equal(
      await harness.store.getDeletedMessage({
        accountId: 'acc-1',
        folder: 'INBOX',
        uid: 1,
      }),
      null,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.account.save 先写密码再落配置并 reload', async () => {
  const settings = new FakeSettings()
  const secrets = new FakeSecrets()
  const changes: EmailListChangedEvent[] = []
  const harness = await setup({
    settings,
    secrets,
    accounts: [],
    onListChanged: (event) => changes.push(event),
  })
  try {
    const result = (await harness.api['mail.account.save']!({
      email: 'new@example.com',
      label: '新账号',
      imap: {
        host: 'imap.example.com',
        port: 993,
        secure: true,
        login: 'new@example.com',
      },
      smtp: {
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        login: 'new@example.com',
      },
      password: 'imap-secret',
      smtpPassword: 'smtp-secret',
    })) as { id: string; passwordSaved: boolean }

    assert.ok(result.id)
    assert.equal(result.passwordSaved, true)
    assert.equal(secrets.data.get(`account:${result.id}:imap`), 'imap-secret')
    assert.equal(secrets.data.get(`account:${result.id}:smtp`), 'smtp-secret')
    const saved = settings.data.get('accounts') as MailAccount[]
    assert.equal(saved.length, 1)
    assert.equal(saved[0]!.email, 'new@example.com')
    assert.equal((saved[0] as unknown as Record<string, unknown>)['password'], undefined)
    assert.equal(harness.engine.reloads, 1)
    assert.deepEqual(changes, [
      { reason: 'account-save', accountId: result.id },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('mail.account.remove 停连接、删配置、reload 后删 secrets', async () => {
  const settings = new FakeSettings()
  const secrets = new FakeSecrets()
  const changes: EmailListChangedEvent[] = []
  const harness = await setup({
    settings,
    secrets,
    accounts: [accountOf()],
    onListChanged: (event) => changes.push(event),
  })
  try {
    settings.data.set('accounts', [accountOf()])
    secrets.data.set('account:acc-1:imap', 'imap-secret')
    secrets.data.set('account:acc-1:smtp', 'smtp-secret')

    await harness.api['mail.account.remove']!({ id: 'acc-1' })

    assert.deepEqual(harness.engine.events, ['stop:acc-1', 'reload'])
    assert.deepEqual(settings.data.get('accounts'), [])
    assert.equal(secrets.data.has('account:acc-1:imap'), false)
    assert.equal(secrets.data.has('account:acc-1:smtp'), false)
    assert.deepEqual(changes, [
      { reason: 'account-remove', accountId: 'acc-1' },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('mail.attachment.saveTo 只允许附件或预算跳过的内嵌图，并原子落盘', async () => {
  const attachments = [
    attachmentOf(),
    attachmentOf({
      part: '3',
      isInline: true,
      contentId: 'inline-1',
      disposition: 'inline',
    }),
  ]
  const payload = payloadOf(bodyOf(), { attachments })
  const harness = await setup({
    payload,
    rows: [
      summaryOf({ hasAttachment: true, attachments }),
    ],
  })
  const targetDir = await mkdtemp(join(tmpdir(), 'email-attach-'))
  try {
    const target = join(targetDir, 'saved.bin')
    const result = (await harness.api['mail.attachment.saveTo']!({
      ref: REF,
      part: '2',
      token: harness.saveToken(target),
    })) as { saved: boolean; name: string; size: number }

    assert.equal(result.saved, true)
    assert.equal(result.name, 'report.bin')
    assert.equal(await readFile(target, 'utf-8'), 'attachment-bytes')
    assert.equal(result.size, 16)
    assert.deepEqual(harness.connection.client.downloads, [
      { uid: 1, part: '2' },
    ])
    assert.deepEqual(await readdir(targetDir), ['saved.bin'])
    assert.equal(
      harness.store.saved.get(`acc-1\u0000INBOX\u00001\u00002`),
      target,
    )
    const savedRows = await harness.store.listResources(
      { accountId: 'acc-1', folder: 'INBOX', uid: 1 },
      'attachment',
    )
    assert.equal(savedRows.length, 1)
    assert.equal(savedRows[0]?.savedPath, target)
    assert.equal(
      savedRows[0]?.contentSha256,
      sha256Hex('attachment-bytes'),
    )

    await assert.rejects(
      async () =>
        harness.api['mail.attachment.saveTo']!({
          ref: REF,
          part: '3',
          token: harness.saveToken(join(targetDir, 'inline.bin')),
        }),
      /已在正文中显示/,
    )
    await assert.rejects(
      async () =>
        harness.api['mail.attachment.saveTo']!({
          ref: REF,
          part: '2',
          token: harness.saveToken(join(harness.dataDir, 'blocked.bin')),
        }),
      /不能保存到插件数据目录/,
    )
  } finally {
    await cleanup(harness)
    await rm(targetDir, { recursive: true, force: true })
  }
})

test('mail.attachment.preview 返回 data URL，超限与类型不符拒绝', async () => {
  const payload = payloadOf(bodyOf(), {
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'pixel.png',
        contentType: 'image/png',
        size: PNG_BYTES.length,
        encoding: 'base64',
      }),
    ],
  })
  const harness = await setup({ payload })
  try {
    const result = (await harness.api['mail.attachment.preview']!({
      ref: REF,
      part: '2',
    })) as { contentType: string; size: number; dataUrl: string }

    assert.equal(result.contentType, 'image/png')
    assert.equal(result.size, PNG_BYTES.length)
    assert.ok(result.dataUrl.startsWith('data:image/png;base64,'))

    const tooLarge = await setup({
      payload: payloadOf(bodyOf(), {
        attachments: [
          attachmentOf({
            part: '2',
            contentType: 'image/png',
            size: 3 * 1024 * 1024,
          }),
        ],
      }),
    })
    try {
      await assert.rejects(
        async () =>
          tooLarge.api['mail.attachment.preview']!({
            ref: REF,
            part: '2',
          }),
        /预览大小上限/,
      )
    } finally {
      await cleanup(tooLarge)
    }

    harness.connection.client.fetchBytes = Buffer.from('not-an-image')
    await assert.rejects(
      async () =>
        harness.api['mail.attachment.preview']!({ ref: REF, part: '2' }),
      /声明类型不符/,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.attachment.saveLargeTo 校验序号与落点，下载交给 transport', async () => {
  const calls: Array<{ ref: string; index: number; destination: string }> = []
  const harness = await setup({
    largeAttachment: {
      async saveTo(ref, index, destination) {
        calls.push({ ref, index, destination })
        return { name: '超大文件.bin', size: 2048 }
      },
    },
  })
  const targetDir = await mkdtemp(join(tmpdir(), 'email-large-'))
  try {
    const target = join(targetDir, 'big.bin')
    const result = (await harness.api['mail.attachment.saveLargeTo']!({
      ref: REF,
      index: 0,
      token: harness.saveToken(target),
    })) as { saved: boolean; name: string; size: number }

    assert.deepEqual(result, { saved: true, name: '超大文件.bin', size: 2048 })
    assert.deepEqual(calls, [{ ref: REF, index: 0, destination: target }])

    await assert.rejects(
      async () =>
        harness.api['mail.attachment.saveLargeTo']!({
          ref: REF,
          index: -1,
          token: harness.saveToken(join(targetDir, 'a.bin')),
        }),
      /序号不正确/,
    )
    await assert.rejects(
      async () =>
        harness.api['mail.attachment.saveLargeTo']!({
          ref: REF,
          index: 1,
          token: harness.saveToken(join(harness.dataDir, 'blocked.bin')),
        }),
      /不能保存到插件数据目录/,
    )
    // 校验失败时不应该触达下载。
    assert.equal(calls.length, 1)
  } finally {
    await cleanup(harness)
    await rm(targetDir, { recursive: true, force: true })
  }
})

test('mail.inlineImage.saveTo 用正文里的 base64 落盘，不重新联网', async () => {
  const dataUrl = `data:image/png;base64,${PNG_BASE64}`
  const payload = payloadOf(
    bodyOf({
      html: '<p>hi</p><img src="cid:inline-1" alt="小图">',
      inlineImages: [
        {
          contentId: 'inline-1',
          contentType: 'image/png',
          size: PNG_BYTES.length,
          alt: '小图',
          dataUrl,
        },
      ],
    }),
    {
      attachments: [
        attachmentOf({
          part: '3',
          filename: '小图.png',
          contentType: 'image/png',
          size: PNG_BYTES.length,
          isInline: true,
          contentId: 'inline-1',
          disposition: 'inline',
        }),
      ],
    },
  )
  const harness = await setup({ payload })
  const targetDir = await mkdtemp(join(tmpdir(), 'email-image-'))
  try {
    const target = join(targetDir, 'saved.png')
    const result = (await harness.api['mail.inlineImage.saveTo']!({
      ref: REF,
      // 大小写不同也要命中同一条内嵌图（与清洗时的匹配规则一致）。
      contentId: 'INLINE-1',
      token: harness.saveToken(target),
    })) as { saved: boolean; name: string; size: number }

    assert.equal(result.saved, true)
    assert.equal(result.name, '小图.png')
    assert.equal(result.size, PNG_BYTES.length)
    assert.deepEqual(await readFile(target), PNG_BYTES)
    // 本地 base64 直接落盘，不触发 IMAP 下载。
    assert.deepEqual(harness.connection.client.downloads, [])
    assert.deepEqual(await readdir(targetDir), ['saved.png'])
    // 保存路径写入 message_resources，供按路径反查来源邮件。
    const rows = await harness.store.listResources(
      { accountId: 'acc-1', folder: 'INBOX', uid: 1 },
      'inline',
    )
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.savedPath, target)
    assert.equal(typeof rows[0]?.savedAt, 'number')
    assert.equal(rows[0]?.filename, '小图.png')
    assert.equal(rows[0]?.contentType, 'image/png')
    assert.equal(rows[0]?.size, PNG_BYTES.length)
    assert.equal(rows[0]?.contentId, 'inline-1')
    assert.equal(rows[0]?.contentSha256, sha256Hex(PNG_BYTES))
    const inlineHashRows = await harness.store.listResourcesByContentHash(
      sha256Hex(PNG_BYTES),
    )
    assert.equal(inlineHashRows.length, 1)
    assert.equal(inlineHashRows[0]?.savedPath, target)

    await assert.rejects(
      async () =>
        harness.api['mail.inlineImage.saveTo']!({
          ref: REF,
          contentId: 'missing',
          token: harness.saveToken(join(targetDir, 'missing.png')),
        }),
      /不在当前邮件的内嵌图片中/,
    )
    await assert.rejects(
      async () =>
        harness.api['mail.inlineImage.saveTo']!({
          ref: REF,
          contentId: 'inline-1',
          token: harness.saveToken(join(harness.dataDir, 'blocked.png')),
        }),
      /不能保存到插件数据目录/,
    )
  } finally {
    await cleanup(harness)
    await rm(targetDir, { recursive: true, force: true })
  }
})

test('mail.remoteImage.saveTo 只写页面已加载的图片，不再联网', async () => {
  const url = 'https://example.com/pics/photo.png'
  const dataUrl = `data:image/png;base64,${PNG_BASE64}`
  const payload = payloadOf(
    bodyOf({ html: `<p>hi</p><img src="${url}" alt="远程">` }),
    { attachments: [] },
  )
  const harness = await setup({ payload })
  const targetDir = await mkdtemp(join(tmpdir(), 'email-rimage-'))
  try {
    const target = join(targetDir, 'remote.png')
    const result = (await harness.api['mail.remoteImage.saveTo']!({
      ref: REF,
      url,
      dataUrl,
      token: harness.saveToken(target),
    })) as { saved: boolean; name: string; size: number }

    assert.equal(result.saved, true)
    assert.equal(result.name, 'photo.png')
    assert.equal(result.size, PNG_BYTES.length)
    assert.deepEqual(await readFile(target), PNG_BYTES)
    assert.deepEqual(harness.connection.client.downloads, [])
    const rows = await harness.store.listResources(
      { accountId: 'acc-1', folder: 'INBOX', uid: 1 },
      'remote',
    )
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.url, url)
    assert.equal(rows[0]?.savedPath, target)
    assert.equal(typeof rows[0]?.savedAt, 'number')
    assert.equal(rows[0]?.filename, 'photo.png')
    assert.equal(rows[0]?.contentType, 'image/png')
    assert.equal(rows[0]?.size, PNG_BYTES.length)
    assert.equal(rows[0]?.contentSha256, sha256Hex(PNG_BYTES))
    const remoteHashRows = await harness.store.listResourcesByContentHash(
      sha256Hex(PNG_BYTES),
    )
    assert.equal(remoteHashRows.length, 1)
    assert.equal(remoteHashRows[0]?.savedPath, target)

    await assert.rejects(
      async () =>
        harness.api['mail.remoteImage.saveTo']!({
          ref: REF,
          url: 'https://example.com/other.png',
          dataUrl,
          token: harness.saveToken(join(targetDir, 'other.png')),
        }),
      /不在当前邮件正文中/,
    )
    await assert.rejects(
      async () =>
        harness.api['mail.remoteImage.saveTo']!({
          ref: REF,
          url,
          dataUrl: 'data:text/plain;base64,aGVsbG8=',
          token: harness.saveToken(join(targetDir, 'bad.png')),
        }),
      /只支持/,
    )
    assert.deepEqual(await readdir(targetDir), ['remote.png'])
  } finally {
    await cleanup(harness)
    await rm(targetDir, { recursive: true, force: true })
  }
})

test('mail.inlineImage/remoteImage.saveTo：保存路径登记失败不影响文件保存', async () => {
  const inlineUrl = 'https://example.com/pics/state.png'
  const dataUrl = `data:image/png;base64,${PNG_BASE64}`
  const payload = payloadOf(
    bodyOf({
      html: `<p>hi</p><img src="cid:inline-fail"><img src="${inlineUrl}">`,
      inlineImages: [
        {
          contentId: 'inline-fail',
          contentType: 'image/png',
          size: PNG_BYTES.length,
          dataUrl,
        },
      ],
    }),
    { attachments: [] },
  )
  const harness = await setup({ payload })
  const targetDir = await mkdtemp(join(tmpdir(), 'email-image-save-fail-'))
  try {
    harness.store.upsertResources = async () => {
      throw new Error('资源表不可写')
    }
    const inlineTarget = join(targetDir, 'inline.png')
    const inline = (await harness.api['mail.inlineImage.saveTo']!({
      ref: REF,
      contentId: 'inline-fail',
      token: harness.saveToken(inlineTarget),
    })) as { saved: boolean; size: number }
    assert.equal(inline.saved, true)
    assert.deepEqual(await readFile(inlineTarget), PNG_BYTES)
    assert.ok(
      harness.logs.some((line) =>
        line.includes('内嵌图片保存路径写入失败'),
      ),
    )

    const remoteTarget = join(targetDir, 'remote.png')
    const remote = (await harness.api['mail.remoteImage.saveTo']!({
      ref: REF,
      url: inlineUrl,
      dataUrl,
      token: harness.saveToken(remoteTarget),
    })) as { saved: boolean; size: number }
    assert.equal(remote.saved, true)
    assert.deepEqual(await readFile(remoteTarget), PNG_BYTES)
    assert.ok(
      harness.logs.some((line) =>
        line.includes('远程图片保存路径写入失败'),
      ),
    )
  } finally {
    await cleanup(harness)
    await rm(targetDir, { recursive: true, force: true })
  }
})

test('mail.remoteImages.load 只允许正文中的地址且默认不联网', async () => {
  const url = 'http://127.0.0.1/remote.png'
  const payload = payloadOf(
    bodyOf({ html: `<p>hi</p><img src="${url}" alt="远程">` }),
    { attachments: [] },
  )
  const harness = await setup({ payload })
  try {
    const result = (await harness.api['mail.remoteImages.load']!({
      ref: REF,
      urls: [url],
    })) as { images: Array<{ url: string; dataUrl?: string; error?: string }> }

    assert.equal(result.images.length, 1)
    assert.equal(result.images[0]!.url, url)
    assert.equal(result.images[0]!.dataUrl, undefined)
    // 环回地址在 DNS 校验阶段就被拒绝，不会发起连接。
    assert.match(result.images[0]!.error ?? '', /不可访问/)

    const unknown = (await harness.api['mail.remoteImages.load']!({
      ref: REF,
      urls: ['https://example.com/not-in-body.png'],
    })) as { images: Array<{ error?: string }> }
    assert.equal(unknown.images[0]!.error, '图片地址不在正文中')

    const auto = (await harness.api['mail.remoteImages.load']!({
      ref: REF,
    })) as { images: Array<{ url: string }> }
    assert.equal(auto.images[0]!.url, url)
  } finally {
    await cleanup(harness)
  }
})

test('mail.remoteImages.load：cachedOnly 只读缓存，未命中不联网并返回 cached:false', async () => {
  const cachedUrl = 'https://cdn.example/cached.png'
  const uncachedUrl = 'https://cdn.example/uncached.png'
  const payload = payloadOf(
    bodyOf({
      html:
        `<p>hi</p><img src="${cachedUrl}" alt="已缓存">` +
        `<img src="${uncachedUrl}" alt="未缓存">`,
    }),
    { attachments: [] },
  )
  const harness = await setup({ payload })
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  try {
    assert.equal(
      await harness.store.writeRemoteImage(ref, 100, {
        url: cachedUrl,
        contentType: 'image/png',
        size: PNG_BYTES.length,
        dataUrl: `data:image/png;base64,${PNG_BASE64}`,
      }),
      true,
    )
    const result = (await harness.api['mail.remoteImages.load']!({
      ref: REF,
      urls: [cachedUrl, uncachedUrl],
      cachedOnly: true,
    })) as {
      images: Array<{
        url: string
        dataUrl?: string
        contentType?: string
        size?: number
        cached?: boolean
        error?: string
      }>
    }
    assert.equal(result.images.length, 2)
    assert.equal(result.images[0]?.url, cachedUrl)
    assert.equal(result.images[0]?.cached, true)
    assert.equal(result.images[0]?.dataUrl, `data:image/png;base64,${PNG_BASE64}`)
    assert.equal(result.images[0]?.contentType, 'image/png')
    assert.equal(result.images[0]?.size, PNG_BYTES.length)
    assert.equal(result.images[0]?.error, undefined)
    assert.deepEqual(result.images[1], { url: uncachedUrl, cached: false })
    assert.deepEqual(harness.connection.client.downloads, [])
  } finally {
    await cleanup(harness)
  }
})

test('mail.remoteImages.load：取消批量上限，可一次返回全部正文远程图', async () => {
  const urls = Array.from(
    { length: 25 },
    (_, index) => `https://cdn.example/gallery/${index + 1}.png`,
  )
  const payload = payloadOf(
    bodyOf({
      html: urls.map((url) => `<img src="${url}">`).join(''),
    }),
    { attachments: [] },
  )
  const harness = await setup({ payload })
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  try {
    for (const url of urls) {
      await harness.store.writeRemoteImage(ref, 100, {
        url,
        contentType: 'image/png',
        size: PNG_BYTES.length,
        dataUrl: `data:image/png;base64,${PNG_BASE64}`,
      })
    }
    const result = (await harness.api['mail.remoteImages.load']!({
      ref: REF,
      cachedOnly: true,
    })) as { images: Array<{ url: string; cached?: boolean; dataUrl?: string }> }
    assert.equal(result.images.length, 25)
    assert.deepEqual(
      result.images.map((item) => item.url),
      urls,
    )
    assert.ok(result.images.every((item) => item.cached === true && item.dataUrl))
  } finally {
    await cleanup(harness)
  }
})

test('mail.cache.*：远程图片缓存计入占用并随清理接口一起删除', async () => {
  const harness = await setup()
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  const url = 'https://cdn.example/cached.png'
  try {
    await harness.store.writeRemoteImage(ref, 100, {
      url,
      contentType: 'image/png',
      size: PNG_BYTES.length,
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
    })
    const stats = (await harness.api['mail.cache.stats']!({})) as {
      totalBytes: number
      totalFiles: number
      accounts: Array<{ accountId: string; bytes: number; files: number }>
    }
    assert.ok(stats.totalBytes > PNG_BYTES.length)
    assert.equal(stats.totalFiles, 0)
    assert.ok((stats.accounts[0]?.bytes ?? 0) > PNG_BYTES.length)

    const cleared = (await harness.api['mail.cache.clear']!({
      accountId: 'acc-1',
    })) as { removedBytes: number; removedFiles: number }
    assert.ok(cleared.removedBytes > PNG_BYTES.length)
    assert.equal(
      await harness.store.readRemoteImage(ref, 100, url),
      null,
    )
    const after = (await harness.api['mail.cache.stats']!({})) as {
      totalBytes: number
    }
    assert.equal(after.totalBytes, 0)
  } finally {
    await cleanup(harness)
  }
})

test('mail.send：停用账号拒绝发送且不投递', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const harness = await setup({
    accounts: [accountOf({ enabled: false, smtp })],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  try {
    await assert.rejects(
      () =>
        harness.api['mail.send']!({
          accountId: 'acc-1',
          to: [{ addr: 'to@example.com' }],
          subject: '停用账号',
          text: '正文',
        }),
      /邮件账号已停用/,
    )
    // 在进入 SMTP 之前就被拦下，不会有任何投递。
    assert.equal(harness.deliveries.length, 0)
  } finally {
    await cleanup(harness)
  }
})

test('mail.send：SMTP 成功后 append 副本，Bcc 只进 envelope', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const harness = await setup({
    accounts: [accountOf({ smtp })],
  })
  const attachDir = await mkdtemp(join(tmpdir(), 'email-attach-'))
  const attachment = join(attachDir, 'report.txt')
  await writeFile(attachment, 'attachment-body')
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  try {
    const result = (await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: [{ name: '收件人', addr: 'to@example.com' }],
      cc: ['cc@example.com'],
      bcc: ['hidden@example.com'],
      subject: '测试发送',
      text: '正文内容',
      attachments: [{ token: harness.inputToken(attachment) }],
    })) as {
      sent: boolean
      messageId: string
      appended: boolean
      folder?: string
    }

    assert.equal(result.sent, true)
    assert.equal(result.messageId, '<sent@example.com>')
    assert.equal(result.appended, true)
    assert.equal(result.folder, 'Sent')

    assert.equal(harness.deliveries.length, 1)
    const delivery = harness.deliveries[0]!
    assert.equal(delivery.password, 'smtp-secret')
    assert.deepEqual(delivery.envelope.to.sort(), [
      'cc@example.com',
      'hidden@example.com',
      'to@example.com',
    ])
    const raw = delivery.raw.toString('utf8')
    assert.ok(!/^bcc:/im.test(raw), 'raw 中不能出现 Bcc header')
    assert.ok(/^to: /im.test(raw))
    assert.ok(raw.includes('Content-Disposition: attachment'))
    assert.ok(raw.includes('report.txt'))

    // 副本与 SMTP 投递使用完全相同的 raw 字节。
    assert.equal(harness.connection.appends.length, 1)
    assert.equal(harness.connection.appends[0]!.folder, 'Sent')
    assert.deepEqual(harness.connection.appends[0]!.flags, ['\\Seen'])
    assert.ok(harness.connection.appends[0]!.raw.equals(delivery.raw))
    assert.deepEqual(harness.engine.syncs, [
      { accountId: 'acc-1', folder: 'Sent' },
    ])
  } finally {
    await rm(attachDir, { recursive: true, force: true })
    await cleanup(harness)
  }
})

test('mail.send：只传 HTML 时生成纯文本备选部分', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const harness = await setup({
    accounts: [accountOf({ smtp })],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  try {
    await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      subject: 'HTML 正文',
      html: '<p>你好 <a href="https://example.com/x">链接</a></p>',
    })
    const raw = harness.deliveries[0]!.raw.toString('utf8')
    assert.ok(raw.includes('multipart/alternative'))
    assert.ok(raw.includes('text/plain'))
    assert.ok(raw.includes('text/html'))
    assert.ok(raw.includes('https://example.com/x'))
  } finally {
    await cleanup(harness)
  }
})

test('mail.send：header 注入、符号链接与数据目录附件都被拒绝', async () => {
  const harness = await setup({
    accounts: [
      accountOf({
        smtp: {
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          starttls: true,
          login: 'me@example.com',
        },
      }),
    ],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  const attachDir = await mkdtemp(join(tmpdir(), 'email-attach-'))
  try {
    await assert.rejects(
      async () =>
        harness.api['mail.send']!({
          accountId: 'acc-1',
          to: ['to@example.com'],
          subject: '标题\r\nBcc: evil@example.com',
          text: '正文',
        }),
      /主题不能包含换行/,
    )
    await assert.rejects(
      async () =>
        harness.api['mail.send']!({
          accountId: 'acc-1',
          to: ['to@example.com'],
          text: '正文',
          attachments: [
            { token: harness.inputToken(join(harness.dataDir, 'mail.db')) },
          ],
        }),
      /插件数据目录/,
    )

    const real = join(attachDir, 'real.txt')
    const link = join(attachDir, 'link.txt')
    await writeFile(real, 'x')
    await symlink(real, link)
    await assert.rejects(
      async () =>
        harness.api['mail.send']!({
          accountId: 'acc-1',
          to: ['to@example.com'],
          text: '正文',
          attachments: [{ token: harness.inputToken(link) }],
        }),
      /不是普通文件/,
    )
    assert.equal(harness.deliveries.length, 0)
  } finally {
    await rm(attachDir, { recursive: true, force: true })
    await cleanup(harness)
  }
})

test('mail.send：SMTP 失败不 append；副本失败仍返回已发送', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const failing = await setup({
    accounts: [accountOf({ smtp })],
    deliver: async () => {
      throw new Error('SMTP 认证失败')
    },
  })
  failing.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  try {
    await assert.rejects(
      async () =>
        failing.api['mail.send']!({
          accountId: 'acc-1',
          to: ['to@example.com'],
          text: '正文',
        }),
      /SMTP 认证失败/,
    )
    assert.equal(failing.connection.appends.length, 0)
  } finally {
    await cleanup(failing)
  }

  const harness = await setup({
    accounts: [accountOf({ smtp })],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  harness.connection.appendResult = false
  try {
    const result = (await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      text: '正文',
    })) as { sent: boolean; appended: boolean; warning?: string }
    assert.equal(result.sent, true)
    assert.equal(result.appended, false)
    assert.match(result.warning ?? '', /拒绝保存/)
    assert.equal(harness.deliveries.length, 1)
  } finally {
    await cleanup(harness)
  }
})

test('contacts.*：增删改查与账号校验', async () => {
  const harness = await setup()
  try {
    const saved = (await harness.api['contacts.save']!({
      accountId: 'acc-1',
      name: '张三',
      email: 'zhang@example.com',
      org: '示例公司',
    })) as { id: string; email: string; accountId?: string }
    assert.equal(saved.email, 'zhang@example.com')
    assert.equal(saved.accountId, 'acc-1')

    const list = (await harness.api['contacts.list']!({
      accountId: 'acc-1',
    })) as Array<{ id: string }>
    assert.equal(list.length, 1)

    const found = (await harness.api['contacts.search']!({
      accountId: 'acc-1',
      text: 'zhang',
      limit: 5,
    })) as Array<{ id: string }>
    assert.equal(found[0]!.id, saved.id)

    await harness.api['contacts.touch']!({ id: saved.id })
    assert.equal(harness.local.contacts.get(saved.id)!.useCount, 1)

    await harness.api['contacts.delete']!({ id: saved.id })
    assert.equal(harness.local.contacts.size, 0)

    await assert.rejects(
      async () =>
        harness.api['contacts.save']!({
          accountId: 'missing',
          email: 'a@example.com',
        }),
      /邮件账号不存在/,
    )
    await assert.rejects(
      async () =>
        harness.api['contacts.save']!({ email: 'not-an-email' }),
      /邮箱地址格式不正确/,
    )
  } finally {
    await cleanup(harness)
  }
})

test('drafts.*：保存、列出、读取与删除', async () => {
  const draftEvents: Array<{ openDraftId?: string } | undefined> = []
  const openedPages: OpenPageInput[] = []
  const harness = await setup({
    onDraftsChanged: (event) => {
      draftEvents.push(event)
    },
    onOpenSelfPage: async (input) => {
      openedPages.push(input)
    },
  })
  const attachDir = await mkdtemp(join(tmpdir(), 'email-draft-'))
  const attachment = join(attachDir, 'note.txt')
  await writeFile(attachment, 'draft-attachment')
  try {
    const saved = (await harness.api['drafts.save']!({
      accountId: 'acc-1',
      to: [{ name: '收件人', addr: 'to@example.com' }],
      subject: '草稿标题',
      bodyText: '草稿正文',
      attachments: [
        {
          token: harness.inputToken(attachment),
          name: 'note.txt',
          size: 16,
        },
      ],
    })) as { id: string; subject: string; attachments: unknown[] }
    assert.equal(saved.subject, '草稿标题')
    assert.equal(saved.attachments.length, 1)

    const list = (await harness.api['drafts.list']!({
      accountId: 'acc-1',
    })) as Array<{ id: string }>
    assert.equal(list.length, 1)

    const got = (await harness.api['drafts.get']!({
      id: saved.id,
    })) as { id: string; bodyText?: string } | null
    assert.equal(got?.bodyText, '草稿正文')

    await harness.api['drafts.delete']!({ id: saved.id })
    assert.equal(await harness.api['drafts.get']!({ id: saved.id }), null)

    await assert.rejects(
      async () =>
        harness.api['drafts.save']!({
          accountId: 'acc-1',
          bodyText: 'x',
          attachments: [
            { token: harness.inputToken(join(harness.dataDir, 'mail.db')) },
          ],
        }),
      /插件数据目录/,
    )
    await assert.rejects(
      async () =>
        harness.api['drafts.save']!({
          accountId: 'missing',
          bodyText: 'x',
        }),
      /邮件账号不存在/,
    )
    // 成功保存与删除各通知一次，详情页保存后主界面的草稿计数才能刷新。
    assert.equal(draftEvents.length, 2)
    // 页面自己的保存不自动打开写信视图，只有助手写草稿才带 openDraftId。
    assert.ok(draftEvents.every((event) => event?.openDraftId === undefined))
    // 页面路径也不会主动拉起主界面。
    assert.equal(openedPages.length, 0)
  } finally {
    await rm(attachDir, { recursive: true, force: true })
    await cleanup(harness)
  }
})

test('drafts.compose：助手用扁平字符串保存本地草稿', async () => {
  const draftEvents: Array<{ openDraftId?: string } | undefined> = []
  const openedPages: OpenPageInput[] = []
  const harness = await setup({
    onDraftsChanged: (event) => {
      draftEvents.push(event)
    },
    onOpenSelfPage: async (input) => {
      openedPages.push(input)
    },
  })
  try {
    const saved = (await harness.api['drafts.compose']!({
      account: 'acc-1',
      // 收件人只按换行分隔，姓名里的逗号必须原样保留。
      to: 'Doe, John <zhang@example.com>\nli@example.com\\nwang@example.com\nzhao@example.com',
      cc: 'cc@example.com',
      subject: '会议纪要',
      body: '第一行\n第二行',
    })) as {
      id: string
      accountId: string
      to: Array<{ name?: string; addr: string }>
      cc: Array<{ addr: string }>
      subject: string
    }
    assert.equal(saved.accountId, 'acc-1')
    assert.deepEqual(saved.to, [
      { name: 'Doe, John', addr: 'zhang@example.com' },
      { addr: 'li@example.com' },
      { addr: 'wang@example.com' },
      { addr: 'zhao@example.com' },
    ])
    assert.deepEqual(saved.cc, [{ addr: 'cc@example.com' }])
    assert.equal(saved.subject, '会议纪要')
    // 助手写完草稿要通知主界面载入这封草稿，用户才能立刻确认发送。
    assert.equal(draftEvents.length, 1)
    assert.equal(draftEvents[0]?.openDraftId, saved.id)
    // 主界面没打开时，事件没有接收者；由宿主打开页面并带上草稿 id。
    assert.deepEqual(openedPages[0], {
      surface: 'settings',
      query: { openDraft: saved.id },
    })

    const got = (await harness.api['drafts.get']!({ id: saved.id })) as {
      bodyText?: string
    }
    assert.equal(got.bodyText, '第一行\n第二行')

    // 助手通常把 ls email:// 返回的账号 ref 原样传回。
    const byRef = (await harness.api['drafts.compose']!({
      account: 'email://acc-1',
      subject: '按 ref 指定账号',
      text: 'x',
    })) as { accountId: string }
    assert.equal(byRef.accountId, 'acc-1')

    // 也接受邮箱地址定位账号，助手不必先记住 account id；
    // text 是 body 的同义别名。
    const byEmail = (await harness.api['drafts.compose']!({
      account: 'me@example.com',
      subject: '按邮箱指定账号',
      text: '别名正文',
    })) as { accountId: string; id: string }
    assert.equal(byEmail.accountId, 'acc-1')
    const alias = (await harness.api['drafts.get']!({ id: byEmail.id })) as {
      bodyText?: string
    }
    assert.equal(alias.bodyText, '别名正文')

    await assert.rejects(
      async () => harness.api['drafts.compose']!({ body: 'x' }),
      /缺少账号 id/,
    )
    // 未知参数必须报错：宿主会静默忽略未声明字段，不能让它存成空正文。
    await assert.rejects(
      async () =>
        harness.api['drafts.compose']!({
          account: 'acc-1',
          content: 'x',
        }),
      /未知参数：content/,
    )
    await assert.rejects(
      async () =>
        harness.api['drafts.compose']!({ account: 'missing', text: 'x' }),
      /邮件账号不存在/,
    )

    // 附件：命令层把工作区文件换成 tmp: token，草稿保存后仍能投影出 token。
    const attachment = await harness.files.stageBytes(
      'report.txt',
      new TextEncoder().encode('hello'),
    )
    const withAttachment = (await harness.api['drafts.compose']!({
      account: 'acc-1',
      subject: '带附件',
      text: '见附件',
      attachments: [{ token: attachment, name: 'report.txt', size: 5 }],
    })) as {
      attachments: Array<{ token: string; name?: string; size?: number }>
    }
    assert.equal(withAttachment.attachments.length, 1)
    assert.equal(withAttachment.attachments[0]?.name, 'report.txt')
    assert.equal(withAttachment.attachments[0]?.size, 5)
    assert.match(withAttachment.attachments[0]?.token ?? '', /^tmp:/)

    // 附件必须是 token 数组；命令行字符串在命令层转换，不能直接进 page-api。
    await assert.rejects(
      async () =>
        harness.api['drafts.compose']!({
          account: 'acc-1',
          text: 'x',
          attachments: 'file:///tmp/report.txt',
        }),
      /附件参数不正确/,
    )
  } finally {
    await cleanup(harness)
  }
})

test('drafts.reply：打开原邮件详情页并生成带预填内容的回复请求', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const openedPages: OpenPageInput[] = []
  const replyEvents: Array<{ requestId: string; ref: string }> = []
  const harness = await setup({
    accounts: [accountOf({ smtp })],
    onOpenSelfPage: async (input) => {
      openedPages.push(input)
    },
    onReplyRequested: (event) => {
      replyEvents.push(event)
    },
  })
  try {
    const result = await harness.api['drafts.reply']!({
      ref: REF,
      body: '收到，\n下午处理',
    })
    assert.deepEqual(result, { ref: REF, mode: 'reply', opened: true })
    assert.equal(openedPages.length, 1)
    const opened = openedPages[0]!
    assert.equal(opened.surface, 'content')
    assert.equal(opened.ref, REF)
    const requestId = opened.query?.['reply']
    assert.match(requestId ?? '', /^[0-9a-f-]{36}$/)
    assert.deepEqual(opened.query, { reply: requestId })
    assert.deepEqual(replyEvents, [{ requestId, ref: REF }])
    // 回复只打开界面，不保存本地草稿。
    assert.equal((await harness.local.listDrafts(null)).length, 0)

    const request = await harness.api['drafts.replyRequest']!({
      ref: REF,
      id: requestId,
    })
    assert.deepEqual(request, {
      id: requestId,
      ref: REF,
      mode: 'reply',
      bodyText: '收到，\n下午处理',
    })
    // 一次性消费；重复取返回空。
    assert.equal(
      await harness.api['drafts.replyRequest']!({
        ref: REF,
        id: requestId,
      }),
      null,
    )

    // 全部回复 + HTML；带错 ref 的详情页取不走也不消费。
    await harness.api['drafts.reply']!({
      ref: REF,
      mode: 'replyAll',
      text: '忽略我',
      html: '<p>全部回复</p>',
    })
    const secondId = openedPages[1]!.query?.['reply']
    assert.ok(secondId)
    assert.equal(
      await harness.api['drafts.replyRequest']!({
        ref: 'email://acc-1/INBOX/2',
        id: secondId,
      }),
      null,
    )
    const matched = await harness.api['drafts.replyRequest']!({
      ref: REF,
      id: secondId,
    })
    assert.deepEqual(matched, {
      id: secondId,
      ref: REF,
      mode: 'replyAll',
      bodyText: '忽略我',
      bodyHtml: '<p>全部回复</p>',
    })

    // 页面首开兜底：不传 id 时按源邮件取最新一条并消费。
    await harness.api['drafts.reply']!({
      ref: REF,
      body: '第一条',
    })
    const firstPending = openedPages[2]!.query?.['reply']
    await harness.api['drafts.reply']!({
      ref: REF,
      body: '第二条',
    })
    const secondPending = openedPages[3]!.query?.['reply']
    const latest = (await harness.api['drafts.replyRequest']!({
      ref: REF,
    })) as { id: string; bodyText?: string }
    assert.equal(latest.id, secondPending)
    assert.equal(latest.bodyText, '第二条')
    const earlier = await harness.api['drafts.replyRequest']!({
      ref: REF,
      id: firstPending,
    })
    assert.equal((earlier as { bodyText?: string }).bodyText, '第一条')
    assert.equal(
      await harness.api['drafts.replyRequest']!({ ref: REF }),
      null,
    )
  } finally {
    await cleanup(harness)
  }
})

test('drafts.reply：校验参数、发信账号与打开失败清理', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const openedPages: OpenPageInput[] = []
  const replyEvents: Array<{ requestId: string; ref: string }> = []
  const harness = await setup({
    accounts: [accountOf({ smtp })],
    onOpenSelfPage: async (input) => {
      openedPages.push(input)
    },
    onReplyRequested: (event) => {
      replyEvents.push(event)
    },
  })
  try {
    await assert.rejects(
      async () =>
        harness.api['drafts.reply']!({ ref: REF, content: 'x' }),
      /未知参数：content/,
    )
    await assert.rejects(
      async () => harness.api['drafts.reply']!({}),
      /缺少邮件引用/,
    )
    await assert.rejects(
      async () => harness.api['drafts.reply']!({ ref: 'email://acc-1/INBOX' }),
      /邮件引用格式不正确/,
    )
    await assert.rejects(
      async () =>
        harness.api['drafts.reply']!({
          ref: 'email://missing/INBOX/1',
          body: 'x',
        }),
      /邮件账号不存在/,
    )
    await assert.rejects(
      async () =>
        harness.api['drafts.reply']!({
          ref: 'email://acc-1/INBOX/99',
          body: 'x',
        }),
      /邮件不存在或尚未同步/,
    )
    await assert.rejects(
      async () =>
        harness.api['drafts.reply']!({
          ref: REF,
          mode: 'forward',
          body: 'x',
        }),
      /回复模式只能是 reply 或 replyAll/,
    )
    assert.equal(openedPages.length, 0)
    assert.equal(replyEvents.length, 0)

    await assert.rejects(
      async () => harness.api['drafts.replyRequest']!({}),
      /缺少回复请求参数/,
    )
    await assert.rejects(
      async () =>
        harness.api['drafts.replyRequest']!({ id: 'bad id!' }),
      /回复请求 id 不正确/,
    )
  } finally {
    await cleanup(harness)
  }

  // 没有启用的 SMTP 发信账号时不应打开页面。
  const noSmtp = await setup()
  try {
    await assert.rejects(
      async () => noSmtp.api['drafts.reply']!({ ref: REF, body: 'x' }),
      /SMTP 发信的账号/,
    )
  } finally {
    await cleanup(noSmtp)
  }

  // 宿主打开页面失败：回滚待处理请求，也不发通知事件。
  const failingEvents: Array<{ requestId: string; ref: string }> = []
  const failing = await setup({
    accounts: [accountOf({ smtp })],
    onOpenSelfPage: async () => {
      throw new Error('窗口不可用')
    },
    onReplyRequested: (event) => {
      failingEvents.push(event)
    },
  })
  try {
    await assert.rejects(
      async () => failing.api['drafts.reply']!({ ref: REF, body: 'x' }),
      /窗口不可用/,
    )
    assert.equal(
      await failing.api['drafts.replyRequest']!({ ref: REF }),
      null,
    )
    assert.equal(failingEvents.length, 0)
  } finally {
    await cleanup(failing)
  }

  // 宿主未提供页面能力时直接报错。
  const noPage = await setup({ accounts: [accountOf({ smtp })] })
  try {
    await assert.rejects(
      async () => noPage.api['drafts.reply']!({ ref: REF, body: 'x' }),
      /宿主未提供页面打开能力/,
    )
  } finally {
    await cleanup(noPage)
  }
})

test('drafts.replyRequest：过期请求不再返回', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const openedPages: OpenPageInput[] = []
  const harness = await setup({
    accounts: [accountOf({ smtp })],
    onOpenSelfPage: async (input) => {
      openedPages.push(input)
    },
  })
  const realNow = Date.now
  try {
    await harness.api['drafts.reply']!({ ref: REF, body: '过期内容' })
    const requestId = openedPages[0]!.query?.['reply']
    Date.now = () => realNow() + 6 * 60_000
    assert.equal(
      await harness.api['drafts.replyRequest']!({
        ref: REF,
        id: requestId,
      }),
      null,
    )
  } finally {
    Date.now = realNow
    await cleanup(harness)
  }
})

test('drafts.saveRemote：写入服务器草稿箱并保留 Bcc', async () => {
  const harness = await setup()
  // 服务器的草稿箱用 special-use 标记；Sent 已存在，不能误选。
  harness.connection.listEntries.push({
    path: 'Drafts',
    name: 'Drafts',
    specialUse: '\\Drafts',
    flags: new Set(),
  })
  try {
    const result = (await harness.api['drafts.saveRemote']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      bcc: ['hidden@example.com'],
      subject: 'draft in progress',
      bodyHtml: '<p>draft body</p>',
    })) as { folder: string; uid?: number }

    assert.equal(result.folder, 'Drafts')
    assert.equal(result.uid, 1)
    assert.equal(harness.connection.appends.length, 1)
    const appended = harness.connection.appends[0]!
    assert.equal(appended.folder, 'Drafts')
    assert.deepEqual(appended.flags, ['\\Draft', '\\Seen'])
    const raw = appended.raw.toString('utf8')
    // 草稿不会投递，密送地址必须保留，恢复草稿后才能继续编辑。
    assert.ok(/^bcc: hidden@example\.com$/im.test(raw))
    assert.ok(/^subject: draft in progress$/im.test(raw))
    // 写入后立即同步该文件夹，左侧文件夹计数才能更新。
    assert.deepEqual(harness.engine.syncs, [
      { accountId: 'acc-1', folder: 'Drafts' },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('drafts.saveRemote：没有草稿文件夹时明确报错且不 append', async () => {
  const harness = await setup()
  try {
    await assert.rejects(
      async () =>
        harness.api['drafts.saveRemote']!({
          accountId: 'acc-1',
          subject: 'no drafts folder',
          bodyHtml: '<p>x</p>',
        }),
      /没有草稿文件夹/,
    )
    assert.equal(harness.connection.appends.length, 0)
  } finally {
    await cleanup(harness)
  }
})

test('mail.message 只返回单封元数据，不含正文与内部 part', async () => {
  const harness = await setup({
    rows: [
      summaryOf({
        flags: ['\\Seen', '\\Flagged'],
        bodyText: '不应返回的正文',
        bcc: [{ addr: 'bcc@example.com' }],
        attachments: [
          {
            part: '2',
            filename: 'a.pdf',
            contentType: 'application/pdf',
            size: 10,
            disposition: 'attachment',
            isInline: false,
          },
        ],
        hasAttachment: true,
      }),
    ],
  })
  try {
    const meta = (await harness.api['mail.message']!({
      ref: REF,
    })) as Record<string, unknown>
    assert.equal(meta['ref'], REF)
    assert.equal(meta['messageId'], '<m1@example.com>')
    assert.equal(meta['flagged'], true)
    assert.equal(meta['unread'], false)
    assert.deepEqual(meta['bcc'], [{ addr: 'bcc@example.com' }])
    assert.equal((meta['attachments'] as unknown[]).length, 1)
    assert.equal(meta['bodyText'], undefined)
    assert.equal(meta['bodyParts'], undefined)
    assert.equal(meta['contentHash'], undefined)
    assert.equal(meta['snippet'], undefined)
    assert.equal(meta['bodyCached'], undefined)

    await assert.rejects(
      async () => harness.api['mail.message']!({ ref: 'email://acc-1/INBOX/99' }),
      /邮件不存在或尚未同步/,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.folders 枚举服务器文件夹并写入未读状态', async () => {
  const harness = await setup()
  try {
    const rows = (await harness.api['mail.folders']!({
      accountId: 'acc-1',
    })) as FolderState[]
    const byName = new Map(rows.map((row) => [row.name, row]))
    assert.equal(byName.size, 2)
    assert.equal(byName.get('INBOX')?.totalCount, 3)
    assert.equal(byName.get('INBOX')?.unreadCount, 1)
    assert.equal(byName.get('Sent')?.unreadCount, 0)

    const stored = await harness.store.getFolder('acc-1', 'INBOX')
    assert.equal(stored?.uidValidity, 100)
    // 新文件夹的游标留待首次同步推进，不直接采用服务器当前 UIDNEXT。
    assert.equal(stored?.uidNext, 0)
    assert.equal(stored?.lastSyncAt, undefined)
  } finally {
    await cleanup(harness)
  }
})

test('mail.loadMore 校验账号与文件夹后转发给引擎', async () => {
  const harness = await setup()
  try {
    harness.engine.loadMoreResult = { added: 50, hasMore: true }
    const result = await harness.api['mail.loadMore']!({
      accountId: 'acc-1',
      folder: '已发送',
    })
    assert.deepEqual(result, { added: 50, hasMore: true })
    assert.deepEqual(harness.engine.loadMores, [
      { accountId: 'acc-1', folder: '已发送' },
    ])

    await assert.rejects(
      harness.api['mail.loadMore']!({ accountId: 'missing' }),
      /邮件账号不存在/,
    )
    assert.equal(harness.engine.loadMores.length, 1)
  } finally {
    await cleanup(harness)
  }
})

test('mail.sync 与 mail.folders 后发出列表变更事件', async () => {
  const changes: EmailListChangedEvent[] = []
  const harness = await setup({
    onListChanged: (event) => changes.push(event),
  })
  try {
    await harness.api['mail.sync']!({ accountId: 'acc-1', folder: 'INBOX' })
    await harness.api['mail.folders']!({ accountId: 'acc-1' })
    assert.deepEqual(changes, [
      { reason: 'sync', accountId: 'acc-1' },
      { reason: 'folders', accountId: 'acc-1' },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('mail.folders 不覆盖已同步游标（避免跳过新邮件）', async () => {
  const harness = await setup({ folders: [folderState('INBOX')] })
  try {
    const rows = (await harness.api['mail.folders']!({
      accountId: 'acc-1',
    })) as FolderState[]
    assert.equal(rows.find((row) => row.name === 'INBOX')?.uidNext, 10)

    const stored = await harness.store.getFolder('acc-1', 'INBOX')
    // 服务器 STATUS 的 UIDNEXT 是 4，本地已同步到 10，游标不能被回写。
    assert.equal(stored?.uidNext, 10)
    // 未读数仍按服务器刷新。
    assert.equal(stored?.unreadCount, 1)
  } finally {
    await cleanup(harness)
  }
})

test('mail.folders 跳过 Noselect，UIDVALIDITY 变化时清空本地消息', async () => {
  const harness = await setup({
    rows: [summaryOf()],
    folders: [folderState('INBOX')],
  })
  try {
    harness.connection.listEntries = [
      {
        path: 'INBOX',
        name: 'INBOX',
        flags: new Set(),
        status: {
          messages: 0,
          unseen: 0,
          uidValidity: 200n,
          uidNext: 1,
        },
      },
      {
        path: 'Archive',
        name: 'Archive',
        flags: new Set(['\\Noselect']),
        status: {
          messages: 99,
          unseen: 9,
          uidValidity: 300n,
          uidNext: 100,
        },
      },
    ]
    const rows = (await harness.api['mail.folders']!({
      accountId: 'acc-1',
    })) as FolderState[]
    assert.deepEqual(rows.map((row) => row.name), ['INBOX'])
    // UIDVALIDITY 变化：旧 UID 全部失效，本地消息必须清空。
    assert.equal(
      (await harness.store.getFolder('acc-1', 'INBOX'))?.uidValidity,
      200,
    )
    assert.equal(
      (await harness.store.listMessages('acc-1', 'INBOX')).length,
      0,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.folders 拒绝不存在的账号', async () => {
  const harness = await setup()
  try {
    await assert.rejects(
      () => harness.api['mail.folders']!({ accountId: 'missing' }),
      /邮件账号不存在/,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.state 返回账号与同步状态', async () => {
  const harness = await setup()
  try {
    const state = (await harness.api['mail.state']!({})) as Record<
      string,
      unknown
    >
    assert.equal(state['syncIntervalMs'], 1)
    assert.deepEqual(state['syncing'], [])
    assert.deepEqual(state['bodySync'], [])
    assert.equal(state['bodySyncSeq'], 0)
  } finally {
    await cleanup(harness)
  }
})

test('mail.bodies.* 校验账号与范围，plan 使用窗口语义', async () => {
  const harness = await setup({
    rows: [
      summaryOf({ uid: 1, date: 1_000 }),
      summaryOf({ uid: 2, date: 2_000 }),
    ],
  })
  try {
    const plan = (await harness.api['mail.bodies.plan']!({
      accountId: 'acc-1',
      folder: 'INBOX',
    })) as Record<string, number>
    assert.deepEqual(plan, { recent50: 2, recent200: 2, all: 2 })

    // 未传 scope 之外的多余字段不影响；固定范围原样交给 engine。
    assert.deepEqual(
      await harness.api['mail.bodies.sync']!({
        accountId: 'acc-1',
        folder: 'INBOX',
        scope: 'recent200',
      }),
      { total: 2 },
    )
    assert.deepEqual(harness.engine.bodySyncs, [
      { accountId: 'acc-1', folder: 'INBOX', scope: 'recent200' },
    ])

    // 文件夹缺省为 INBOX；空闲取消返回 false 而不是抛错。
    assert.deepEqual(
      await harness.api['mail.bodies.cancel']!({ accountId: 'acc-1' }),
      { cancelled: false },
    )
    assert.deepEqual(harness.engine.bodyCancels, ['acc-1'])

    await assert.rejects(
      () =>
        harness.api['mail.bodies.plan']!({
          accountId: 'missing',
          folder: 'INBOX',
        }),
      /邮件账号不存在/,
    )
    await assert.rejects(
      () =>
        harness.api['mail.bodies.sync']!({
          accountId: 'acc-1',
          folder: 'INBOX',
          scope: 'week',
        }),
      /正文同步范围不正确/,
    )
    await assert.rejects(
      () =>
        harness.api['mail.bodies.sync']!({
          accountId: 'missing',
          folder: 'INBOX',
          scope: 'all',
        }),
      /邮件账号不存在/,
    )
    await assert.rejects(
      () => harness.api['mail.bodies.cancel']!({ accountId: 'missing' }),
      /邮件账号不存在/,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.cache.*：按账号统计占用，清理后重置标记；同步中拒绝清理', async () => {
  const harness = await setup()
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  try {
    await harness.store.write(ref, {
      schema: 3 as const,
      uidValidity: 100,
      text: '正文',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: 1,
    })
    await harness.store.setBodyCache(ref, true, 4096)

    const stats = (await harness.api['mail.cache.stats']!({})) as {
      totalBytes: number
      totalFiles: number
      accounts: Array<{
        accountId: string
        label: string
        bytes: number
        files: number
      }>
    }
    assert.equal(stats.totalFiles, 1)
    assert.ok(stats.totalBytes > 0)
    assert.equal(stats.accounts.length, 1)
    assert.equal(stats.accounts[0]?.accountId, 'acc-1')
    assert.equal(stats.accounts[0]?.label, '工作邮箱')
    assert.equal(stats.accounts[0]?.files, 1)

    // 同步中的账号（含清理全部）一律拒绝，避免清完又被写回来。
    harness.engine.bodySyncing.add('acc-1')
    await assert.rejects(
      () => harness.api['mail.cache.clear']!({ accountId: 'acc-1' }),
      /正在同步正文/,
    )
    await assert.rejects(
      () => harness.api['mail.cache.clear']!({}),
      /正在同步正文/,
    )
    harness.engine.bodySyncing.delete('acc-1')

    const result = (await harness.api['mail.cache.clear']!({})) as {
      removedBytes: number
      removedFiles: number
      clearedMessages: number
    }
    assert.equal(result.removedFiles, 1)
    assert.ok(result.removedBytes > 0)
    assert.equal(result.clearedMessages, 1)
    assert.equal(await harness.store.readBody('acc-1', 'INBOX', 1, 100), null)
    const message = await harness.store.messageOf('acc-1', 'INBOX', 1)
    assert.equal(message?.bodyCached, false)
    assert.equal(message?.bodyBytes, 0)
  } finally {
    await cleanup(harness)
  }
})

test('mail.tempImage：写入图片后可清理，clear 不碰目录外文件', async () => {
  const harness = await setup()
  const written: string[] = []
  try {
    const stored = (await harness.api['mail.tempImage.write']!({
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
      name: '截图',
    })) as {
      token: string
      name: string
      size: number
      contentType: string
    }
    written.push(stored.token)
    assert.equal(stored.contentType, 'image/png')
    assert.equal(stored.name, '截图.png')
    assert.equal(stored.size, PNG_BYTES.length)
    // 页面只拿不透明 token；实际文件落在插件临时区，不在数据目录内。
    assert.match(stored.token, /^tmp:/)
    const storedPath = harness.files.resolveReadToken(stored.token)
    assert.ok(storedPath.startsWith(`${harness.tempDir}/`))
    assert.ok(!storedPath.startsWith(`${harness.dataDir}/`))
    assert.deepEqual(await readFile(storedPath), PNG_BYTES)

    const insideFile = join(harness.dataDir, 'keep.txt')
    await writeFile(insideFile, 'keep')
    // 数据目录文件、逃逸相对路径、非 tmp: token 都不在清理范围内。
    const cleared = (await harness.api['mail.tempImage.clear']!({
      tokens: [
        stored.token,
        harness.inputToken(insideFile),
        'tmp:../keep.txt',
        '/etc/hostname',
      ],
    })) as { removed: number }
    assert.equal(cleared.removed, 1)
    await assert.rejects(readFile(storedPath))
    assert.equal(await readFile(insideFile, 'utf8'), 'keep')
  } finally {
    await harness.api['mail.tempImage.clear']!({ tokens: written }).catch(
      () => undefined,
    )
    await cleanup(harness)
  }
})

test('mail.tempImage：拒绝非图片或伪造格式的数据', async () => {
  const harness = await setup()
  try {
    await assert.rejects(
      () =>
        harness.api['mail.tempImage.write']!({
          dataUrl: 'data:text/plain;base64,AAAA',
        }),
      /只支持/,
    )
    await assert.rejects(
      () =>
        harness.api['mail.tempImage.write']!({
          dataUrl: `data:image/png;base64,${Buffer.from('not a png').toString('base64')}`,
        }),
      /图片内容与声明类型不符/,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.send：内嵌图片按 cid 内联，普通附件仍为 attachment', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const harness = await setup({
    accounts: [accountOf({ smtp })],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  const dir = await mkdtemp(join(tmpdir(), 'email-inline-'))
  const image = join(dir, 'logo.png')
  const attachment = join(dir, 'note.txt')
  await writeFile(image, PNG_BYTES)
  await writeFile(attachment, 'hello')
  try {
    await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      subject: '内嵌图',
      html: '<p><img src="cid:i-1@workstudio"></p>',
      inlineImages: [
        {
          token: harness.inputToken(image),
          cid: 'i-1@workstudio',
          name: 'logo.png',
          contentType: 'image/png',
        },
      ],
      attachments: [{ token: harness.inputToken(attachment) }],
    })
    const raw = harness.deliveries[0]!.raw.toString('utf8')
    assert.match(raw, /content-id: <i-1@workstudio>/i)
    assert.match(raw, /content-disposition: inline/i)
    assert.match(raw, /content-type: image\/png/i)
    // 普通附件不能因为内嵌图而变成 inline。
    assert.equal(
      (raw.match(/content-disposition: attachment/gi) ?? []).length,
      1,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
    await cleanup(harness)
  }
})

test('mail.send：内嵌图片路径、CID 与类型都受校验', async () => {
  const harness = await setup({
    accounts: [
      accountOf({
        smtp: {
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          starttls: true,
          login: 'me@example.com',
        },
      }),
    ],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  const dir = await mkdtemp(join(tmpdir(), 'email-inline-'))
  const image = join(dir, 'logo.png')
  await writeFile(image, PNG_BYTES)
  try {
    await assert.rejects(
      () =>
        harness.api['mail.send']!({
          accountId: 'acc-1',
          to: ['to@example.com'],
          html: '<p>x</p>',
          inlineImages: [
            { token: harness.inputToken(image), cid: 'bad cid' },
          ],
        }),
      /Content-ID 格式不正确/,
    )
    await assert.rejects(
      () =>
        harness.api['mail.send']!({
          accountId: 'acc-1',
          to: ['to@example.com'],
          html: '<p>x</p>',
          inlineImages: [
            { token: harness.inputToken(image), cid: 'dup@workstudio' },
            { token: harness.inputToken(image), cid: 'dup@workstudio' },
          ],
        }),
      /Content-ID 重复/,
    )
    await assert.rejects(
      () =>
        harness.api['mail.send']!({
          accountId: 'acc-1',
          to: ['to@example.com'],
          html: '<p>x</p>',
          inlineImages: [
            {
              token: harness.inputToken(image),
              cid: 'x@workstudio',
              contentType: 'text/html',
            },
          ],
        }),
      /内嵌图片类型不受支持/,
    )
    await assert.rejects(
      () =>
        harness.api['mail.send']!({
          accountId: 'acc-1',
          to: ['to@example.com'],
          html: '<p>x</p>',
          inlineImages: [
            {
              token: harness.inputToken(join(harness.dataDir, 'mail.db')),
              cid: 'x@workstudio',
            },
          ],
        }),
      /插件数据目录/,
    )
    assert.equal(harness.deliveries.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await cleanup(harness)
  }
})

test('mail.attachment.export 导出普通附件到临时目录，内嵌图拒绝', async () => {
  const payload = payloadOf(bodyOf(), {
    attachments: [
      attachmentOf({ filename: '../evil name.txt' }),
      attachmentOf({
        part: '3',
        isInline: true,
        contentId: 'inline-1',
        disposition: 'inline',
      }),
    ],
  })
  const harness = await setup({ payload })
  try {
    const exported = (await harness.api['mail.attachment.export']!({
      ref: REF,
      part: '2',
    })) as {
      token: string
      name: string
      size: number
      contentType: string
    }
    // 文件名中的路径分隔符被移除，导出的副本仍在临时目录内。
    assert.equal(exported.name, '..evil name.txt')
    assert.equal(exported.size, 16)
    assert.equal(exported.contentType, 'application/octet-stream')
    assert.match(exported.token, /^tmp:/)
    const exportedPath = harness.files.resolveReadToken(exported.token)
    assert.equal(await readFile(exportedPath, 'utf8'), 'attachment-bytes')
    assert.ok(!exportedPath.includes('/../'))

    await assert.rejects(
      async () =>
        harness.api['mail.attachment.export']!({ ref: REF, part: '3' }),
      /内嵌图片已随正文转发/,
    )

    const cleared = (await harness.api['mail.tempImage.clear']!({
      tokens: [exported.token],
    })) as { removed: number }
    assert.equal(cleared.removed, 1)
  } finally {
    await cleanup(harness)
  }
})

test('mail.send：deferCopy 在 SMTP 成功后立即返回，副本后台追加', async () => {
  const harness = await setup({
    accounts: [
      accountOf({
        smtp: {
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          starttls: true,
          login: 'me@example.com',
        },
      }),
    ],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  try {
    const result = (await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      subject: '后台副本',
      text: '正文',
      deferCopy: true,
    })) as {
      sent: boolean
      appended: boolean
      copyPending?: boolean
    }
    // SMTP 一结束就返回，不等 IMAP 上传与 Sent 同步。
    assert.equal(result.sent, true)
    assert.equal(result.appended, false)
    assert.equal(result.copyPending, true)
    assert.equal(harness.deliveries.length, 1)

    // 后台任务随后完成 append 与同步。
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(harness.connection.appends.length, 1)
    assert.deepEqual(harness.engine.syncs, [
      { accountId: 'acc-1', folder: 'Sent' },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('mail.remoteImages.load：缓存命中与加载失败更新 message_resources 状态', async () => {
  const cachedUrl = 'https://cdn.example/state-cached.png'
  const badUrl = 'http://127.0.0.1/state-bad.png'
  const missUrl = 'https://cdn.example/state-miss.png'
  const payload = payloadOf(
    bodyOf({
      html:
        `<p>hi</p><img src="${cachedUrl}">` +
        `<img src="${badUrl}"><img src="${missUrl}">`,
    }),
    { attachments: [] },
  )
  const harness = await setup({ payload })
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  try {
    await harness.store.writeRemoteImage(ref, 100, {
      url: cachedUrl,
      contentType: 'image/png',
      size: PNG_BYTES.length,
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
    })
    const result = (await harness.api['mail.remoteImages.load']!({
      ref: REF,
      urls: [cachedUrl, badUrl],
    })) as {
      images: Array<{
        url: string
        dataUrl?: string
        cached?: boolean
        error?: string
      }>
    }
    assert.equal(result.images[0]?.cached, true)
    assert.ok(result.images[0]?.dataUrl)
    assert.match(result.images[1]?.error ?? '', /不可访问/)

    const miss = (await harness.api['mail.remoteImages.load']!({
      ref: REF,
      urls: [missUrl],
      cachedOnly: true,
    })) as { images: Array<{ cached?: boolean }> }
    assert.equal(miss.images[0]?.cached, false)

    const rows = await harness.store.listResources(ref, 'remote')
    const cachedRow = rows.find(
      (row) => row.resourceKey === remoteResourceKey(cachedUrl),
    )
    assert.ok(cachedRow)
    assert.equal(cachedRow.kind, 'remote')
    assert.equal(cachedRow.cacheState, 'cached')
    assert.equal(cachedRow.contentType, 'image/png')
    assert.equal(cachedRow.size, PNG_BYTES.length)
    assert.equal(cachedRow.uidValidity, 100)
    assert.match(cachedRow.cachePath ?? '', /resources\/remote-/)
    assert.equal(typeof cachedRow.fetchedAt, 'number')

    const badRow = rows.find(
      (row) => row.resourceKey === remoteResourceKey(badUrl),
    )
    assert.ok(badRow)
    assert.equal(badRow.cacheState, 'failed')
    assert.equal(badRow.cachePath, undefined)
    assert.match(badRow.lastError ?? '', /不可访问/)
    // cachedOnly 未命中不联网，也不写资源状态。
    assert.equal(
      rows.some((row) => row.resourceKey === remoteResourceKey(missUrl)),
      false,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.remoteImages.load：资源状态写入失败不影响图片返回', async () => {
  const cachedUrl = 'https://cdn.example/state-write-fail.png'
  const payload = payloadOf(
    bodyOf({ html: `<p>hi</p><img src="${cachedUrl}">` }),
    { attachments: [] },
  )
  const harness = await setup({ payload })
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  try {
    await harness.store.writeRemoteImage(ref, 100, {
      url: cachedUrl,
      contentType: 'image/png',
      size: PNG_BYTES.length,
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
    })
    harness.store.upsertResources = async () => {
      throw new Error('资源表不可写')
    }
    const result = (await harness.api['mail.remoteImages.load']!({
      ref: REF,
      urls: [cachedUrl],
    })) as {
      images: Array<{ url: string; dataUrl?: string; cached?: boolean }>
    }
    assert.equal(result.images[0]?.cached, true)
    assert.equal(result.images[0]?.dataUrl, `data:image/png;base64,${PNG_BASE64}`)
  } finally {
    await cleanup(harness)
  }
})

test('mail.move 按 MOVE 返回的 uidMap 迁移消息、资源与正文缓存', async () => {
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  const toRef = { accountId: 'acc-1', folder: 'Archive', uid: 9 }
  const hashA = sha256Hex('report-bytes')
  const hashB = sha256Hex('inline-bytes')
  const hashC = sha256Hex('remote-bytes')
  const url = 'https://cdn.example/pic.png'
  const row = summaryOf({
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'report.bin',
        contentType: 'application/octet-stream',
        size: 16,
      }),
      attachmentOf({
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: 4,
        isInline: true,
        contentId: 'pic',
        disposition: 'inline',
      }),
    ],
  })
  const harness = await setup({
    rows: [row],
    folders: [{ ...folderState('Archive'), uidValidity: 200 }],
  })
  try {
    await harness.store.setAttachmentSaved(
      ref,
      '2',
      '/saved/report.bin',
      hashA,
    )
    await harness.store.upsertResources(ref, [
      {
        resourceKey: inlineResourceKey('pic'),
        kind: 'inline',
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: 4,
        contentId: 'pic',
        disposition: 'inline',
        savedPath: '/saved/pic.png',
        savedAt: 100,
        contentSha256: hashB,
        cacheState: 'cached',
        cachePath: 'cache/acc-1/folders/INBOX/bodies/1/resources/inline-pic.bin',
        uidValidity: 100,
        fetchedAt: 42,
      },
      {
        resourceKey: remoteResourceKey(url),
        kind: 'remote',
        url,
        filename: 'remote.png',
        contentType: 'image/png',
        size: 4,
        savedPath: '/saved/remote.png',
        savedAt: 60,
        contentSha256: hashC,
        cacheState: 'cached',
        cachePath: 'cache/acc-1/folders/INBOX/bodies/1/resources/remote-x.bin',
        uidValidity: 100,
        fetchedAt: 43,
      },
    ])
    await harness.store.write(ref, {
      schema: 3,
      uidValidity: 100,
      text: '迁移正文',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: Date.now(),
    })
    await harness.store.writeRemoteImage(ref, 100, {
      url,
      contentType: 'image/png',
      size: PNG_BYTES.length,
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
    })
    harness.connection.client.moveResult = {
      uidMap: new Map([[1, 9]]),
      uidValidity: 200n,
    }

    await harness.api['mail.move']!({
      refs: [REF],
      folder: 'Archive',
    })

    assert.deepEqual(harness.connection.client.moves, [
      { range: '1', destination: 'Archive' },
    ])
    assert.equal(await harness.store.getMessage(ref), null)
    assert.equal(await harness.store.getDeletedMessage(ref), null)
    const moved = await harness.store.getMessage(toRef)
    assert.ok(moved)
    assert.equal(moved?.subject, '测试邮件')

    const resources = await harness.store.listResources(toRef)
    const attachment = resources.find((item) => item.kind === 'attachment')
    assert.equal(attachment?.savedPath, '/saved/report.bin')
    assert.equal(attachment?.contentSha256, hashA)
    assert.equal(attachment?.filename, 'report.bin')
    assert.equal(attachment?.part, '2')
    assert.equal(attachment?.folder, 'Archive')
    assert.equal(attachment?.uid, 9)
    assert.equal(typeof attachment?.savedAt, 'number')
    const inline = resources.find((item) => item.kind === 'inline')
    assert.equal(inline?.savedPath, '/saved/pic.png')
    assert.equal(inline?.savedAt, 100)
    assert.equal(inline?.contentSha256, hashB)
    assert.equal(inline?.cacheState, 'cached')
    assert.equal(inline?.uidValidity, 200)
    assert.equal(inline?.fetchedAt, 42)
    const remote = resources.find((item) => item.kind === 'remote')
    assert.equal(remote?.url, url)
    assert.equal(remote?.savedPath, '/saved/remote.png')
    assert.equal(remote?.savedAt, 60)
    assert.equal(remote?.contentSha256, hashC)
    assert.equal(remote?.cacheState, 'cached')
    assert.equal(remote?.uidValidity, 200)
    assert.equal(remote?.fetchedAt, 43)

    const body = await harness.store.read(toRef, 200)
    assert.equal(body?.text, '迁移正文')
    assert.equal(body?.uidValidity, 200)
    assert.equal(await harness.store.read(ref, 100), null)
    assert.ok(await harness.store.readRemoteImage(toRef, 200, url))
    assert.equal(await harness.store.readRemoteImage(ref, 100, url), null)

    const byPath = await harness.store.listResourcesBySavedPath(
      '/saved/report.bin',
    )
    assert.equal(byPath.length, 1)
    assert.equal(byPath[0]?.folder, 'Archive')
    assert.equal(byPath[0]?.uid, 9)
    const byHash = await harness.store.listResourcesByContentHash(hashB)
    assert.equal(byHash.length, 1)
    assert.equal(byHash[0]?.folder, 'Archive')
    assert.equal(byHash[0]?.uid, 9)
  } finally {
    await cleanup(harness)
  }
})

test('mail.move 本地迁移失败时回退清理源数据并记日志', async () => {
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  const row = summaryOf({
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'report.bin',
        contentType: 'application/octet-stream',
        size: 16,
      }),
    ],
  })
  const harness = await setup({
    rows: [row],
    folders: [folderState('Archive')],
  })
  try {
    const hash = sha256Hex('fallback')
    await harness.store.setAttachmentSaved(
      ref,
      '2',
      '/saved/report.bin',
      hash,
    )
    await harness.store.write(ref, {
      schema: 3,
      uidValidity: 100,
      text: '回退正文',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: Date.now(),
    })
    harness.connection.client.moveResult = {
      uidMap: new Map([[1, 9]]),
      uidValidity: 200n,
    }
    harness.store.migrateMessage = async () => {
      throw new Error('数据库迁移失败')
    }

    await harness.api['mail.move']!({
      refs: [REF],
      folder: 'Archive',
    })

    assert.ok(
      harness.logs.some((line) =>
        line.includes('移动后迁移资源记录失败'),
      ),
    )
    assert.equal(await harness.store.getMessage(ref), null)
    assert.equal(
      await harness.store.getMessage({
        accountId: 'acc-1',
        folder: 'Archive',
        uid: 9,
      }),
      null,
    )
    assert.deepEqual(
      await harness.store.listResourcesBySavedPath('/saved/report.bin'),
      [],
    )
    assert.deepEqual(
      await harness.store.listResourcesByContentHash(hash),
      [],
    )
    assert.equal(await harness.store.read(ref, 100), null)
  } finally {
    await cleanup(harness)
  }
})

test('mail.move 正文缓存迁移失败只记日志，消息与资源仍迁移', async () => {
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  const toRef = { accountId: 'acc-1', folder: 'Archive', uid: 9 }
  const row = summaryOf({
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'report.bin',
        contentType: 'application/octet-stream',
        size: 16,
      }),
    ],
  })
  const harness = await setup({
    rows: [row],
    folders: [folderState('Archive')],
  })
  try {
    const hash = sha256Hex('cache-move-fail')
    await harness.store.setAttachmentSaved(
      ref,
      '2',
      '/saved/report.bin',
      hash,
    )
    await harness.store.write(ref, {
      schema: 3,
      uidValidity: 100,
      text: '缓存迁移失败',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: Date.now(),
    })
    harness.connection.client.moveResult = {
      uidMap: new Map([[1, 9]]),
      uidValidity: 200n,
    }
    harness.store.move = async () => {
      throw new Error('缓存目录不可移动')
    }

    await harness.api['mail.move']!({
      refs: [REF],
      folder: 'Archive',
    })

    assert.ok(
      harness.logs.some((line) =>
        line.includes('移动后迁移正文缓存失败'),
      ),
    )
    assert.ok(await harness.store.getMessage(toRef))
    const byPath = await harness.store.listResourcesBySavedPath(
      '/saved/report.bin',
    )
    assert.equal(byPath[0]?.folder, 'Archive')
    assert.equal(byPath[0]?.uid, 9)
    assert.equal(byPath[0]?.contentSha256, hash)
    // 正文缓存迁移失败只记日志，旧缓存暂留源位置等待后续清理。
    assert.ok(await harness.store.read(ref, 100))
  } finally {
    await cleanup(harness)
  }
})

test('mail.delete 移入回收站时按 uidMap 迁移消息、资源与缓存', async () => {
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  const trashRef = { accountId: 'acc-1', folder: 'Trash', uid: 5 }
  const row = summaryOf({
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'report.bin',
        contentType: 'application/octet-stream',
        size: 16,
      }),
    ],
  })
  const harness = await setup({
    rows: [row],
    folders: [{ ...folderState('Trash'), uidValidity: 200 }],
  })
  try {
    const hash = sha256Hex('trash-migrate')
    await harness.store.setAttachmentSaved(
      ref,
      '2',
      '/saved/report.bin',
      hash,
    )
    await harness.store.write(ref, {
      schema: 3,
      uidValidity: 100,
      text: '待删正文',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: Date.now(),
    })
    harness.connection.client.moveResult = {
      uidMap: new Map([[1, 5]]),
      uidValidity: 200n,
    }

    const result = (await harness.api['mail.delete']!({
      refs: [REF],
    })) as { deleted: number; permanent: boolean; folder?: string }

    assert.deepEqual(result, {
      deleted: 1,
      permanent: false,
      folder: 'Trash',
    })
    assert.deepEqual(harness.connection.client.moves, [
      { range: '1', destination: 'Trash' },
    ])
    assert.equal(await harness.store.getMessage(ref), null)
    assert.equal(await harness.store.getDeletedMessage(ref), null)
    // 迁移到回收站后清除软删标记，消息重新可见。
    assert.equal(await harness.store.getDeletedMessage(trashRef), null)
    const moved = await harness.store.getMessage(trashRef)
    assert.ok(moved)
    assert.equal(moved?.subject, '测试邮件')

    const resources = await harness.store.listResources(trashRef)
    assert.equal(resources[0]?.savedPath, '/saved/report.bin')
    assert.equal(resources[0]?.contentSha256, hash)
    assert.equal(resources[0]?.folder, 'Trash')
    assert.equal(resources[0]?.uid, 5)
    const byPath = await harness.store.listResourcesBySavedPath(
      '/saved/report.bin',
    )
    assert.equal(byPath[0]?.folder, 'Trash')
    assert.equal(byPath[0]?.uid, 5)
    assert.equal(byPath[0]?.contentSha256, hash)
    const body = await harness.store.read(trashRef, 200)
    assert.equal(body?.text, '待删正文')
    assert.equal(await harness.store.read(ref, 100), null)
    assert.deepEqual(harness.engine.syncs, [
      { accountId: 'acc-1', folder: 'Trash' },
    ])
  } finally {
    await cleanup(harness)
  }
})

test('mail.delete 永久删除级联清理全部资源保存路径、哈希与缓存', async () => {
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
  const url = 'https://cdn.example/perm.png'
  const row = summaryOf({
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'report.bin',
        contentType: 'application/octet-stream',
        size: 16,
      }),
      attachmentOf({
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: 4,
        isInline: true,
        contentId: 'pic',
        disposition: 'inline',
      }),
    ],
  })
  const harness = await setup({ rows: [row] })
  try {
    const hashA = sha256Hex('perm-attachment')
    const hashB = sha256Hex('perm-inline')
    const hashC = sha256Hex('perm-remote')
    const hashD = sha256Hex('perm-large')
    await harness.store.setAttachmentSaved(
      ref,
      '2',
      '/saved/report.bin',
      hashA,
    )
    await harness.store.upsertResources(ref, [
      {
        resourceKey: inlineResourceKey('pic'),
        kind: 'inline',
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: 4,
        contentId: 'pic',
        disposition: 'inline',
        savedPath: '/saved/pic.png',
        savedAt: 100,
        contentSha256: hashB,
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 42,
      },
      {
        resourceKey: remoteResourceKey(url),
        kind: 'remote',
        url,
        filename: 'perm.png',
        contentType: 'image/png',
        size: PNG_BYTES.length,
        savedPath: '/saved/remote.png',
        savedAt: 60,
        contentSha256: hashC,
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 43,
      },
      {
        resourceKey: 'large:big-1',
        kind: 'large',
        itemId: 'big-1',
        filename: 'big.bin',
        size: 10,
        savedPath: '/saved/big.bin',
        savedAt: 70,
        contentSha256: hashD,
      },
    ])
    await harness.store.write(ref, {
      schema: 3,
      uidValidity: 100,
      text: '永久删除正文',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: Date.now(),
    })
    await harness.store.writeRemoteImage(ref, 100, {
      url,
      contentType: 'image/png',
      size: PNG_BYTES.length,
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
    })

    const result = (await harness.api['mail.delete']!({
      refs: [REF],
      permanent: true,
    })) as { deleted: number; permanent: boolean }

    assert.equal(result.deleted, 1)
    assert.equal(result.permanent, true)
    assert.deepEqual(harness.connection.client.deletes, ['1'])
    assert.equal(await harness.store.getMessage(ref), null)
    assert.equal(await harness.store.getDeletedMessage(ref), null)
    assert.deepEqual(await harness.store.listResources(ref), [])
    for (const path of [
      '/saved/report.bin',
      '/saved/pic.png',
      '/saved/remote.png',
      '/saved/big.bin',
    ]) {
      assert.deepEqual(
        await harness.store.listResourcesBySavedPath(path),
        [],
        `${path} 不应再命中`,
      )
    }
    for (const hash of [hashA, hashB, hashC, hashD]) {
      assert.deepEqual(
        await harness.store.listResourcesByContentHash(hash),
        [],
        `${hash} 不应再命中`,
      )
    }
    assert.equal(await harness.store.read(ref, 100), null)
    assert.equal(
      await harness.store.readRemoteImage(ref, 100, url),
      null,
    )
  } finally {
    await cleanup(harness)
  }
})

test('mail.attachment.saveTo：保存路径登记失败不影响文件保存', async () => {
  const payload = payloadOf(bodyOf(), {
    attachments: [attachmentOf()],
  })
  const harness = await setup({ payload })
  const targetDir = await mkdtemp(join(tmpdir(), 'email-attach-fail-'))
  try {
    harness.store.setAttachmentSaved = async () => {
      throw new Error('资源表不可写')
    }
    const target = join(targetDir, 'saved.bin')
    const result = (await harness.api['mail.attachment.saveTo']!({
      ref: REF,
      part: '2',
      token: harness.saveToken(target),
    })) as { saved: boolean; name: string; size: number }

    assert.equal(result.saved, true)
    assert.equal(result.name, 'report.bin')
    assert.equal(result.size, 16)
    assert.equal(await readFile(target, 'utf8'), 'attachment-bytes')
    assert.ok(
      harness.logs.some((line) =>
        line.includes('附件保存路径写入失败'),
      ),
    )
  } finally {
    await cleanup(harness)
    await rm(targetDir, { recursive: true, force: true })
  }
})

test('mail.send：发送成功把外发附件与内嵌图内容哈希写入已发送副本资源', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const sentRow = summaryOf({
    folder: 'Sent',
    uid: 1,
    subject: '发送哈希',
    messageId: '<sent@example.com>',
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'note.txt',
        contentType: 'text/plain',
        size: 5,
      }),
      attachmentOf({
        part: '3',
        filename: 'logo.png',
        contentType: 'image/png',
        size: PNG_BYTES.length,
        isInline: true,
        contentId: 'i-1@workstudio',
        disposition: 'inline',
      }),
    ],
  })
  const harness = await setup({
    rows: [sentRow],
    accounts: [accountOf({ smtp })],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  const dir = await mkdtemp(join(tmpdir(), 'email-send-hash-'))
  const image = join(dir, 'logo.png')
  const attachment = join(dir, 'note.txt')
  await writeFile(image, PNG_BYTES)
  await writeFile(attachment, 'hello')
  try {
    const result = (await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      subject: '发送哈希',
      html: '<p><img src="cid:i-1@workstudio"></p>',
      inlineImages: [
        {
          token: harness.inputToken(image),
          cid: 'i-1@workstudio',
          name: 'logo.png',
          contentType: 'image/png',
        },
      ],
      attachments: [{ token: harness.inputToken(attachment) }],
    })) as { sent: boolean; appended: boolean }

    assert.equal(result.sent, true)
    assert.equal(result.appended, true)
    const ref = { accountId: 'acc-1', folder: 'Sent', uid: 1 }
    const rows = await harness.store.listResources(ref)
    const inline = rows.find(
      (item) => item.resourceKey === inlineResourceKey('i-1@workstudio'),
    )
    assert.ok(inline, '应存在内嵌图资源行')
    assert.equal(inline?.contentSha256, sha256Hex(PNG_BYTES))
    assert.equal(inline?.savedPath, undefined)
    assert.equal(inline?.savedAt, undefined)
    const note = rows.find(
      (item) => item.kind === 'attachment' && item.filename === 'note.txt',
    )
    assert.ok(note, '应存在普通附件资源行')
    assert.equal(note?.contentSha256, sha256Hex('hello'))
    assert.equal(note?.savedPath, undefined)
    assert.equal(note?.savedAt, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await cleanup(harness)
  }
})

test('mail.send：APPEND 未返回有效 UID 时按 Message-ID 匹配副本记录哈希', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const sentRow = summaryOf({
    folder: 'Sent',
    uid: 7,
    subject: '按 Message-ID 匹配',
    messageId: '<Sent@Example.com>',
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'note.txt',
        contentType: 'text/plain',
        size: 5,
      }),
    ],
  })
  const harness = await setup({
    rows: [sentRow],
    accounts: [accountOf({ smtp })],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  harness.connection.appendResult = { uid: 99, uidValidity: 100 }
  const dir = await mkdtemp(join(tmpdir(), 'email-send-fallback-'))
  const attachment = join(dir, 'note.txt')
  await writeFile(attachment, 'hello')
  try {
    const result = (await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      subject: '按 Message-ID 匹配',
      text: '正文',
      attachments: [{ token: harness.inputToken(attachment) }],
    })) as { sent: boolean; appended: boolean }

    assert.equal(result.sent, true)
    assert.equal(result.appended, true)
    const rows = await harness.store.listResources(
      { accountId: 'acc-1', folder: 'Sent', uid: 7 },
      'attachment',
    )
    assert.equal(rows[0]?.contentSha256, sha256Hex('hello'))
    assert.equal(rows[0]?.savedPath, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await cleanup(harness)
  }
})

test('mail.send：deferCopy 后台副本同样记录资源内容哈希', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const sentRow = summaryOf({
    folder: 'Sent',
    uid: 1,
    subject: '后台副本哈希',
    messageId: '<sent@example.com>',
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'note.txt',
        contentType: 'text/plain',
        size: 5,
      }),
    ],
  })
  const harness = await setup({
    rows: [sentRow],
    accounts: [accountOf({ smtp })],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  const dir = await mkdtemp(join(tmpdir(), 'email-send-defer-'))
  const attachment = join(dir, 'note.txt')
  await writeFile(attachment, 'later')
  try {
    const result = (await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      subject: '后台副本哈希',
      text: '正文',
      deferCopy: true,
      attachments: [{ token: harness.inputToken(attachment) }],
    })) as { sent: boolean; copyPending?: boolean }

    assert.equal(result.sent, true)
    assert.equal(result.copyPending, true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(harness.connection.appends.length, 1)
    const rows = await harness.store.listResources(
      { accountId: 'acc-1', folder: 'Sent', uid: 1 },
      'attachment',
    )
    assert.equal(rows[0]?.contentSha256, sha256Hex('later'))
    assert.equal(rows[0]?.savedPath, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await cleanup(harness)
  }
})

test('mail.send：资源哈希记录失败只记日志，不影响发送结果', async () => {
  const smtp = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    starttls: true,
    login: 'me@example.com',
  }
  const sentRow = summaryOf({
    folder: 'Sent',
    uid: 1,
    subject: '记录失败',
    messageId: '<sent@example.com>',
    hasAttachment: true,
    attachments: [
      attachmentOf({
        part: '2',
        filename: 'note.txt',
        contentType: 'text/plain',
        size: 5,
      }),
    ],
  })
  const harness = await setup({
    rows: [sentRow],
    accounts: [accountOf({ smtp })],
  })
  harness.secrets.data.set('account:acc-1:smtp', 'smtp-secret')
  const dir = await mkdtemp(join(tmpdir(), 'email-send-record-fail-'))
  const attachment = join(dir, 'note.txt')
  await writeFile(attachment, 'hello')
  try {
    harness.store.upsertResources = async () => {
      throw new Error('资源表不可写')
    }
    const result = (await harness.api['mail.send']!({
      accountId: 'acc-1',
      to: ['to@example.com'],
      subject: '记录失败',
      text: '正文',
      attachments: [{ token: harness.inputToken(attachment) }],
    })) as { sent: boolean; appended: boolean }

    assert.equal(result.sent, true)
    assert.equal(result.appended, true)
    assert.equal(harness.deliveries.length, 1)
    assert.ok(
      harness.logs.some((line) =>
        line.includes('已发送资源内容哈希记录失败'),
      ),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
    await cleanup(harness)
  }
})
