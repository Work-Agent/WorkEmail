import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { CachedBody } from '../src/shared/types'
import { BodyCache } from '../src/logic/store/body-cache'
import { LocalStore } from '../src/logic/store/local-store'
import { messageRef } from '../src/logic/ref'
import {
  SqliteMailStore,
  StoreTimeoutError,
  type SqliteMailStoreOptions,
} from '../src/logic/store/sqlite-store'
import type {
  AttachmentRow,
  FolderSyncBatch,
  MailRef,
  MessageRow,
} from '../src/logic/store/store'
import { accountOf, summaryOf } from './fixtures'

const WORKER_URL = new URL(
  '../src/logic/store/sqlite-worker.ts',
  import.meta.url,
)

function rowOf(uid: number, overrides: Partial<MessageRow> = {}): MessageRow {
  return summaryOf({
    uid,
    date: 1_000 + uid,
    messageId: `<m${uid}@example.com>`,
    ...overrides,
  })
}

function refOf(uid: number, accountId = 'acc-1', folder = 'INBOX'): MailRef {
  return { accountId, folder, uid }
}

function attachmentOf(
  overrides: Partial<AttachmentRow> = {},
): AttachmentRow {
  return {
    part: '2',
    filename: 'report.pdf',
    contentType: 'application/pdf',
    size: 2048,
    disposition: 'attachment',
    isInline: false,
    ...overrides,
  }
}

function batchOf(
  accountId: string,
  folder: string,
  messages: MessageRow[],
  overrides: Partial<FolderSyncBatch> = {},
): FolderSyncBatch {
  return {
    accountId,
    folder,
    uidValidity: 100,
    uidNext: 100,
    lastSyncAt: 1,
    messages,
    removedUids: [],
    ...overrides,
  }
}

interface StoreContext {
  store: SqliteMailStore
  cache: BodyCache
  dataDir: string
}

async function withStore(
  run: (ctx: StoreContext) => Promise<void>,
  options: Pick<SqliteMailStoreOptions, 'timeouts' | 'workerFactory'> = {},
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-'))
  const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL, ...options })
  const cache = new BodyCache({ root: dataDir })
  store.attachBodyCache(cache)
  await cache.init()
  await store.init()
  try {
    await run({ store, cache, dataDir })
  } finally {
    await store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
}

async function seedInbox(store: SqliteMailStore): Promise<void> {
  await store.syncAccounts([accountOf()])
  await store.applyFolderSync(
    batchOf('acc-1', 'INBOX', [rowOf(1), rowOf(2), rowOf(3)]),
  )
}

/** 搜索结果按 UID 排序，便于断言集合。 */
async function searchUids(
  store: SqliteMailStore,
  text: string,
): Promise<number[]> {
  return (await store.search({ text })).items
    .map((item) => item.uid)
    .sort((left, right) => left - right)
}

test('游标分页按日期倒序，不重复不丢；摘要含 ref 与未读', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    const first = await store.listFolder('acc-1', 'INBOX', undefined, 2)
    assert.deepEqual(
      first.items.map((item) => item.uid),
      [3, 2],
    )
    assert.deepEqual(first.nextCursor, { date: 1_002, uid: 2 })
    assert.equal(first.items[0]?.ref, messageRef('acc-1', 'INBOX', 3))
    assert.equal(first.items[0]?.unread, true)
    assert.equal(first.items[0]?.from.addr, 'from@example.com')

    const second = await store.listFolder(
      'acc-1',
      'INBOX',
      first.nextCursor,
      2,
    )
    assert.deepEqual(
      second.items.map((item) => item.uid),
      [1],
    )
    assert.equal(second.nextCursor, undefined)
  })
})

test('搜索覆盖主题/发件人/正文，LIKE 通配符按字面转义', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(4, {
          subject: '100%_done 报表',
          flags: ['\\Seen'],
          unread: false,
          from: [{ name: '财务', addr: 'finance@example.com' }],
        }),
      ]),
    )
    await store.setBodyText(refOf(1), '正文里有关键字：季度预算')

    assert.deepEqual(
      (await store.search({ text: '测试邮件' })).items.map((i) => i.uid),
      [3, 2, 1],
    )
    assert.deepEqual(
      (await store.search({ text: '100%_done' })).items.map((i) => i.uid),
      [4],
    )
    // `%` 与 `_` 不再作为通配符；只有真正包含字面字符的第 4 封命中。
    assert.deepEqual(
      (await store.search({ text: '%' })).items.map((i) => i.uid),
      [4],
    )
    assert.deepEqual(
      (await store.search({ text: '_' })).items.map((i) => i.uid),
      [4],
    )
    assert.deepEqual(
      (await store.search({ text: '季度预算' })).items.map((i) => i.uid),
      [1],
    )
    assert.deepEqual(
      (await store.search({ from: 'finance' })).items.map((i) => i.uid),
      [4],
    )
    assert.equal((await store.search({ text: '不存在' })).items.length, 0)
    assert.deepEqual(
      (await store.search({ unreadOnly: true })).items.map((i) => i.uid),
      [3, 2, 1],
    )
  })
})

test('updateFlags 同步 unread 与文件夹计数，列表投影正确', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    assert.equal((await store.getFolder('acc-1', 'INBOX'))?.unreadCount, 3)

    await store.updateFlags(refOf(1), ['\\Seen', '\\Flagged'])
    assert.equal((await store.getFolder('acc-1', 'INBOX'))?.unreadCount, 2)
    const message = await store.getMessage(refOf(1))
    assert.equal(message?.unread, false)
    assert.deepEqual(message?.flags, ['\\Flagged', '\\Seen'])
    assert.equal(message?.snippet, undefined)

    const page = await store.listFolder('acc-1', 'INBOX', undefined, 10)
    const first = page.items.find((item) => item.uid === 1)
    assert.equal(first?.unread, false)
    assert.equal(first?.flagged, true)
  })
})

test('syncReadState 按未读集合批量校准已读状态，保留其他 flags 且不改计数', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(1, { flags: ['\\Flagged'] }),
        rowOf(2, { flags: ['\\Seen'] }),
        rowOf(3),
      ]),
    )
    assert.equal((await store.getFolder('acc-1', 'INBOX'))?.unreadCount, 2)

    // 复查结果为 UID 2 未读：UID 1、3 置已读，UID 2 改回未读但保留其他 flags。
    await store.updateFlags(refOf(2), ['\\Seen', '\\Answered'])
    // 模拟服务器全量计数（本地只同步窗口时行数可能小于总数）。
    await store.setFolderCounts('acc-1', 'INBOX', {
      totalCount: 100,
      unreadCount: 2,
    })
    const changed = await store.syncReadState('acc-1', 'INBOX', [2])
    assert.equal(changed, 3)
    const row1 = await store.getMessage(refOf(1))
    assert.equal(row1?.unread, false)
    assert.deepEqual(row1?.flags, ['\\Flagged', '\\Seen'])
    const row2 = await store.getMessage(refOf(2))
    assert.equal(row2?.unread, true)
    assert.deepEqual(row2?.flags, ['\\Answered'])
    const row3 = await store.getMessage(refOf(3))
    assert.equal(row3?.unread, false)
    assert.deepEqual(row3?.flags, ['\\Seen'])
    // 文件夹计数不与本地缓存行比较，保持服务器值不变，由调用方按复查结果写入。
    const folder = await store.getFolder('acc-1', 'INBOX')
    assert.equal(folder?.unreadCount, 2)
    assert.equal(folder?.totalCount, 100)

    // 状态完全一致时不产生变化。
    const again = await store.syncReadState('acc-1', 'INBOX', [2])
    assert.equal(again, 0)

    // 软删行不参与校准。
    await store.removeMessages([refOf(3)], 'soft')
    await store.syncReadState('acc-1', 'INBOX', [1, 2, 3])
    const deleted = await store.getDeletedMessage(refOf(3))
    assert.ok(deleted?.flags.includes('\\Seen'))
    assert.equal(deleted?.unread, false)
  })
})

test('软删只写 deleted_at；expunge 级联附件并清理计数', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(1),
        rowOf(2, {
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [attachmentOf()],
        }),
      ]),
    )
    assert.equal((await store.listAttachments(refOf(2))).length, 1)

    await store.removeMessages([refOf(2)], 'soft')
    assert.deepEqual(
      (await store.listFolder('acc-1', 'INBOX')).items.map((i) => i.uid),
      [1],
    )
    assert.equal(await store.getMessage(refOf(2)), null)
    assert.equal((await store.getFolder('acc-1', 'INBOX'))?.unreadCount, 1)
    // 软删不清理附件行，便于恢复。
    assert.equal((await store.listAttachments(refOf(2))).length, 1)

    await store.removeMessages([refOf(2)], 'expunge')
    assert.equal((await store.listAttachments(refOf(2))).length, 0)
    assert.equal(await store.getMessage(refOf(2)), null)
  })
})

test('超大附件保存记录：UPSERT 覆盖，软删保留，硬删路径级联清理', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    for (const uid of [1, 2, 3]) {
      await store.setLargeAttachmentSaved({
        ref: refOf(uid),
        itemId: `item-${uid}`,
        filename: `file-${uid}.zip`,
        size: 1024 * uid,
        savedPath: `/downloads/file-${uid}.zip`,
      })
    }

    // 同一 itemId 再次保存：覆盖旧路径与大小，不产生第二行。
    await store.setLargeAttachmentSaved({
      ref: refOf(1),
      itemId: 'item-1',
      filename: 'file-1.zip',
      size: 4096,
      savedPath: '/downloads/new-file-1.zip',
    })
    const first = await store.listLargeAttachmentSaves(refOf(1))
    assert.equal(first.length, 1)
    assert.equal(first[0]?.savedPath, '/downloads/new-file-1.zip')
    assert.equal(first[0]?.size, 4096)

    // 软删保留记录，恢复后仍能复用本地副本。
    await store.removeMessages([refOf(1)], 'soft')
    assert.equal((await store.listLargeAttachmentSaves(refOf(1))).length, 1)

    // 消息 UPSERT 不删行，记录继续保留。
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(1, { subject: '更新' }), rowOf(2)]),
    )
    assert.equal((await store.listLargeAttachmentSaves(refOf(1))).length, 1)

    // removedUids / expunge / resetFolder / removeAccount 都级联清理。
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [], { removedUids: [2] }),
    )
    assert.equal((await store.listLargeAttachmentSaves(refOf(2))).length, 0)

    await store.removeMessages([refOf(1)], 'expunge')
    assert.equal((await store.listLargeAttachmentSaves(refOf(1))).length, 0)

    await store.resetFolder('acc-1', 'INBOX', 200)
    assert.equal((await store.listLargeAttachmentSaves(refOf(3))).length, 0)

    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(9)], { uidValidity: 200 }),
    )
    await store.setLargeAttachmentSaved({
      ref: refOf(9),
      itemId: 'item-9',
      filename: 'file-9.zip',
      size: 9,
      savedPath: '/downloads/file-9.zip',
    })
    await store.removeAccount('acc-1')
    assert.equal((await store.listLargeAttachmentSaves(refOf(9))).length, 0)
  })
})

test('applyFolderSync 的 removedUids 删除本地行并更新计数', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(1)], { removedUids: [2, 3] }),
    )
    assert.deepEqual(
      (await store.listFolder('acc-1', 'INBOX')).items.map((i) => i.uid),
      [1],
    )
    assert.equal((await store.getFolder('acc-1', 'INBOX'))?.totalCount, 1)
  })
})

test('resetFolder 清空消息并以新 UIDVALIDITY 重建', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.resetFolder('acc-1', 'INBOX', 200)
    const folder = await store.getFolder('acc-1', 'INBOX')
    assert.equal(folder?.uidValidity, 200)
    assert.equal(folder?.totalCount, 0)
    assert.equal(folder?.unreadCount, 0)
    assert.deepEqual((await store.listMessages('acc-1', 'INBOX')), [])

    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(9)], { uidValidity: 200 }),
    )
    assert.deepEqual(
      (await store.listFolder('acc-1', 'INBOX')).items.map((i) => i.uid),
      [9],
    )
  })
})

test('单库多账号隔离：列表、搜索与文件夹状态互不影响', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([
      accountOf(),
      accountOf({ id: 'acc-2', email: 'two@example.com' }),
    ])
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(1, { subject: '账号一' })]),
    )
    await store.applyFolderSync(
      batchOf('acc-2', 'INBOX', [rowOf(1, { subject: '账号二' })]),
    )

    const one = await store.listFolder('acc-1', 'INBOX')
    const two = await store.listFolder('acc-2', 'INBOX')
    assert.equal(one.items[0]?.subject, '账号一')
    assert.equal(two.items[0]?.subject, '账号二')
    assert.deepEqual(
      (await store.search({ text: '账号二' })).items.map((i) => i.accountId),
      ['acc-2'],
    )
    assert.equal((await store.listFolders('acc-2')).length, 1)
  })
})

test('文件夹保留 SPECIAL-USE 标志；列表摘要带收件人', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    await store.applyFolderSync(
      batchOf('acc-1', '已发送', [
        rowOf(1, {
          folder: '已发送',
          to: [{ name: '收件人甲', addr: 'to@example.com' }],
        }),
      ]),
    )
    await store.upsertFolder({
      accountId: 'acc-1',
      name: '已发送',
      delimiter: '/',
      specialUse: '\\Sent',
      uidValidity: 100,
      uidNext: 2,
      totalCount: 1,
      unreadCount: 0,
    })
    assert.equal(
      (await store.getFolder('acc-1', '已发送'))?.specialUse,
      '\\Sent',
    )

    const page = await store.listFolder('acc-1', '已发送')
    assert.deepEqual(page.items[0]?.to, [
      { name: '收件人甲', addr: 'to@example.com' },
    ])

    // 同步路径不传 specialUse，不能覆盖枚举时写入的标志。
    await store.applyFolderSync(
      batchOf('acc-1', '已发送', [rowOf(1, { folder: '已发送' })]),
    )
    assert.equal(
      (await store.getFolder('acc-1', '已发送'))?.specialUse,
      '\\Sent',
    )
  })
})

test('旧库 folders 表缺少 special_use 时自动补列', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-'))
  const seed = new DatabaseSync(join(dataDir, 'mail.db'))
  seed.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, email TEXT NOT NULL,
      display_name TEXT, imap_host TEXT NOT NULL, imap_port INTEGER NOT NULL,
      imap_tls INTEGER NOT NULL, smtp_host TEXT NOT NULL DEFAULT '',
      smtp_port INTEGER NOT NULL DEFAULT 0, smtp_tls INTEGER NOT NULL DEFAULT 1,
      save_copy INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE folders (
      account_id TEXT NOT NULL, name TEXT NOT NULL, delimiter TEXT,
      uid_validity INTEGER NOT NULL DEFAULT 0, uid_next INTEGER NOT NULL DEFAULT 0,
      highest_modseq INTEGER, last_sync_at INTEGER,
      total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_id, name)
    );
    PRAGMA user_version = 3;
  `)
  seed.close()

  const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
  await store.init()
  try {
    await store.syncAccounts([accountOf()])
    await store.upsertFolder({
      accountId: 'acc-1',
      name: '已发送',
      delimiter: '/',
      specialUse: '\\Sent',
      uidValidity: 1,
      uidNext: 1,
      totalCount: 0,
      unreadCount: 0,
    })
    assert.equal(
      (await store.getFolder('acc-1', '已发送'))?.specialUse,
      '\\Sent',
    )
  } finally {
    await store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('removeAccount 级联文件夹/消息/附件，并显式删除联系人与草稿', async () => {
  await withStore(async ({ store }) => {
    const local = new LocalStore(store)
    await store.syncAccounts([
      accountOf(),
      accountOf({ id: 'acc-2', email: 'two@example.com' }),
    ])
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(1, { attachments: [attachmentOf()], hasAttachment: true }),
      ]),
    )
    await store.applyFolderSync(
      batchOf('acc-2', 'INBOX', [rowOf(1, { subject: '保留' })]),
    )
    const contact = await local.save({
      accountId: 'acc-1',
      email: 'alice@example.com',
    })
    const draft = await local.saveDraft({
      accountId: 'acc-1',
      subject: '草稿',
    })

    await store.removeAccount('acc-1')

    assert.equal(await store.getFolder('acc-1', 'INBOX'), null)
    assert.deepEqual(await store.listFolders('acc-1'), [])
    assert.equal(
      (await store.stats()).messages,
      1,
      '只应保留 acc-2 的消息',
    )
    assert.deepEqual(await local.list(null), [])
    assert.equal(await local.getDraft(draft.id), null)
    assert.equal((await local.listDrafts(null)).length, 0)
    assert.equal(contact.id.length > 0, true)
  })
})

test('事务失败回滚：一批消息写入失败时旧数据与文件夹状态不变', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await assert.rejects(
      store.applyFolderSync(
        batchOf('missing-account', 'INBOX', [rowOf(1)]),
      ),
    )
    assert.equal(await store.getFolder('missing-account', 'INBOX'), null)
    assert.equal((await store.listFolder('acc-1', 'INBOX')).items.length, 3)
  })
})

test('applyFolderSync 结构变化时清理正文缓存并重置 body 标记', async () => {
  await withStore(async ({ store, cache }) => {
    await seedInbox(store)
    const body: CachedBody = {
      schema: 3,
      uidValidity: 100,
      text: '旧正文',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: 1,
    }
    const bytes = await cache.write(refOf(2), body)
    await store.setBodyCache(refOf(2), true, bytes)
    assert.ok(await cache.read(refOf(2), 100))

    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(2, { contentHash: 'changed' })]),
    )
    assert.equal(await cache.read(refOf(2), 100), null)
    const message = await store.getMessage(refOf(2))
    assert.equal(message?.bodyCached, false)
    assert.equal(message?.bodyBytes, 0)
  })
})

test('setBodyText 截断到 256KB 并生成 snippet；stats 汇总正文标记', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), 'a'.repeat(300 * 1024))
    const message = await store.getMessage(refOf(1))
    assert.ok(message?.bodyText)
    assert.ok(
      Buffer.byteLength(message.bodyText, 'utf8') <= 256 * 1024,
      '正文应截断到 256KB',
    )
    assert.equal(message.snippet?.length, 201)
    assert.ok(message.snippet?.endsWith('…'))

    await store.setBodyCache(refOf(1), true, 4096)
    const stats = await store.stats()
    assert.equal(stats.messages, 3)
    assert.equal(stats.unread, 3)
    assert.equal(stats.bodyBytes, 4096)
    assert.ok(stats.databaseBytes > 0)
    assert.equal(stats.bodyCacheBytes, 0, 'stats 本体不含缓存目录')
  })
})

test('resetBodyCacheFlags 按账号重置缓存标记，之后重新计入待同步', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf(), accountOf({ id: 'acc-2' })])
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(1), rowOf(2)]),
    )
    await store.applyFolderSync(batchOf('acc-2', 'INBOX', [rowOf(1)]))
    await store.setBodyCache(refOf(1), true, 100)
    await store.setBodyCache(refOf(2), true, 200)
    await store.setBodyCache(refOf(1, 'acc-2'), true, 300)

    assert.equal(await store.resetBodyCacheFlags('acc-1'), 2)
    assert.equal((await store.getMessage(refOf(1)))?.bodyCached, false)
    assert.equal((await store.getMessage(refOf(2)))?.bodyBytes, 0)
    assert.equal(
      (await store.getMessage(refOf(1, 'acc-2')))?.bodyCached,
      true,
      '其他账号不受影响',
    )
    assert.equal((await store.bodySyncPlan('acc-1', 'INBOX')).all, 2)

    assert.equal(await store.resetBodyCacheFlags(), 1)
    assert.equal((await store.getMessage(refOf(1, 'acc-2')))?.bodyCached, false)
  })
})

test('联系人 CRUD：账号隔离、模糊搜索、使用次数', async () => {
  await withStore(async ({ store }) => {
    const local = new LocalStore(store)
    const alice = await local.save({
      accountId: 'acc-1',
      email: 'alice@example.com',
      name: 'Alice',
    })
    await local.save({ email: 'bob@example.com', name: 'Bob' })
    assert.equal((await local.list(null)).length, 2)
    assert.equal((await local.list('acc-1')).length, 2, '含全局联系人')
    assert.deepEqual(
      (await local.search('acc-1', 'alice')).map((item) => item.id),
      [alice.id],
    )
    assert.equal(
      (await local.search('acc-1', 'bob')).length,
      1,
      '搜索包含全局联系人',
    )
    // 不指定账号时与 list(null) 一致：全局和所有账号私有的联系人都能搜到。
    assert.equal(
      (await local.search(null, 'alice')).length,
      1,
      '不指定账号时包含账号私有联系人',
    )
    await local.save({
      accountId: 'acc-2',
      email: 'carol@example.com',
      name: 'Carol',
    })
    assert.equal(
      (await local.search('acc-1', 'carol')).length,
      0,
      '指定账号不返回其他账号联系人',
    )
    assert.equal(
      (await local.search(null, 'carol')).length,
      1,
      '不指定账号包含其他账号联系人',
    )
    assert.equal(
      (await local.search(null, '')).length,
      3,
      '空关键词返回全部联系人',
    )

    await local.touch(alice.id)
    const touched = (await local.list('acc-1')).find(
      (item) => item.id === alice.id,
    )
    assert.equal(touched?.useCount, 1)
    assert.ok(touched?.lastUsedAt)

    await local.remove(alice.id)
    assert.equal((await local.search(null, 'alice')).length, 0)
  })
})

test('草稿 CRUD：保存/覆盖/列出/读取/删除', async () => {
  await withStore(async ({ store }) => {
    const local = new LocalStore(store)
    const draft = await local.saveDraft({
      accountId: 'acc-1',
      subject: '初稿',
      to: [{ addr: 'to@example.com' }],
      bodyText: '内容',
      attachments: [{ path: '/tmp/a.pdf', name: 'a.pdf', size: 10 }],
    })
    assert.equal(draft.subject, '初稿')
    assert.equal(draft.attachments[0]?.path, '/tmp/a.pdf')

    const updated = await local.saveDraft({
      ...draft,
      id: draft.id,
      subject: '修改后',
    })
    assert.equal(updated.id, draft.id)
    assert.equal((await local.listDrafts('acc-1')).length, 1)
    assert.equal((await local.getDraft(draft.id))?.subject, '修改后')

    await local.removeDraft(draft.id)
    assert.equal(await local.getDraft(draft.id), null)
  })
})

test('损坏库隔离为 mail.db.corrupt-* 并自动重建', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-corrupt-'))
  await writeFile(join(dataDir, 'mail.db'), '这不是一个 SQLite 数据库')
  const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
  try {
    await store.init()
    const files = await readdir(dataDir)
    assert.ok(
      files.some((name) => name.startsWith('mail.db.corrupt-')),
      `应保留损坏库：${files.join(', ')}`,
    )
    const stats = await store.stats()
    assert.equal(stats.accounts, 0)
  } finally {
    await store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('FTS5 中文检索：bigram 连续匹配、跨词子串与多词 AND', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), '本周季度预算报告已经完成')
    await store.setBodyText(refOf(2), '下周安排团队建设活动')
    await store.setBodyText(refOf(3), '预算之外的采购需要审批')

    assert.deepEqual(await searchUids(store, '预算'), [1, 3])
    assert.deepEqual(await searchUids(store, '季度预算'), [1])
    // 两字子串跨词连续出现（本"周季"度）也应命中。
    assert.deepEqual(await searchUids(store, '周季'), [1])
    // 多词项 AND：只有同时包含两者的邮件命中。
    assert.deepEqual(await searchUids(store, '预算 审批'), [3])
    assert.deepEqual(await searchUids(store, '本周 团队'), [])
    // 单字无法用 bigram 覆盖，整条回退 LIKE 子串。
    assert.deepEqual(await searchUids(store, '算'), [1, 3])
    assert.deepEqual(await searchUids(store, '不存在'), [])
  })
})

test('中文与版本号按段 AND 匹配，跨字符类型允许隔字', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), '【国内运营V4.26.7】产品版本计划')
    await store.setBodyText(refOf(2), '【国内运营V4.26.10】产品版本计划')
    await store.setBodyText(refOf(3), '国内续费流程说明')

    // 连续输入被切成“国内”和“v4 26 7”两段，段间 AND，不要求字面相邻。
    assert.deepEqual(await searchUids(store, '国内v4.26.7'), [1])
    assert.deepEqual(await searchUids(store, '国内 V4.26.7'), [1])
    // 版本号按 token 精确匹配：v4.26.1 不应前缀命中 v4.26.10。
    assert.deepEqual(await searchUids(store, 'v4.26.1'), [])
    assert.deepEqual(await searchUids(store, 'v4.26.10'), [2])
    assert.deepEqual(await searchUids(store, 'v4.26.7'), [1])
  })
})

test('单字片段只做局部 LIKE，其他词项仍参与 FTS AND', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), '预算之外的采购需要审批')
    await store.setBodyText(refOf(2), '预算报告')
    await store.setBodyText(refOf(3), '审批流程')

    // “预算”走 FTS，“审”只做字面包含，两者 AND；不会退化成整串 LIKE。
    assert.deepEqual(await searchUids(store, '预算 审'), [1])
    // 单字汉字仍能命中 bigram 内部的位置。
    assert.deepEqual(await searchUids(store, '算'), [1, 2])
  })
})

test('单字母与单数字按 token 匹配，不触发全文 LIKE', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), '版本 v4.26.7 发布')
    await store.setBodyText(refOf(2), '2027 年计划')

    // 7 是独立 token；不匹配 2027 内部的 7。
    assert.deepEqual(await searchUids(store, '7'), [1])
    assert.deepEqual(await searchUids(store, '2027'), [2])
  })
})

test('连续输入要求相邻，空格分隔就是 AND', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), '国内续费流程说明')
    await store.setBodyText(refOf(2), '国内机票续费说明')
    await store.setBodyText(refOf(3), '国内机票说明')

    // 连续输入：只命中原样连续的邮件。
    assert.deepEqual(await searchUids(store, '国内续费'), [1])
    // 空格：两个词都出现即可，允许中间隔字。
    assert.deepEqual(await searchUids(store, '国内 续费'), [1, 2])
  })
})

test('FTS 查询中的符号与布尔词按字面处理，不拼进 MATCH', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), '季度预算报告')
    await store.setBodyText(refOf(2), '团队建设活动')
    await store.setBodyText(refOf(3), '采购审批流程')

    for (const text of ['"', '*', '!!!', 'a"b', '100%', 'OR']) {
      await assert.doesNotReject(
        () => store.search({ text }),
        `查询 ${text} 不应抛错`,
      )
    }
    // OR 不是运算符：预算、团队分属不同邮件，不是全部命中。
    assert.deepEqual(await searchUids(store, '预算 OR 团队'), [])
    assert.deepEqual(await searchUids(store, '预算 审批'), [])
  })
})

test('setBodyText 与主题更新立即反映到 FTS 索引', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), '季度预算')
    assert.deepEqual(await searchUids(store, '预算'), [1])

    await store.setBodyText(refOf(1), '年度总结')
    assert.deepEqual(await searchUids(store, '预算'), [])
    assert.deepEqual(await searchUids(store, '年度'), [1])

    await store.setBodyText(refOf(1), '')
    assert.deepEqual(await searchUids(store, '年度'), [])

    // 同步带来新主题时，旧主题词必须从索引里消失。
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(1, { subject: '新的主题' })]),
    )
    assert.deepEqual(await searchUids(store, '新的主题'), [1])
    assert.equal(
      (await store.search({ text: '测试邮件' })).items.some(
        (item) => item.uid === 1,
      ),
      false,
    )
  })
})

test('硬删路径同步清理 FTS：expunge / removedUids / resetFolder / removeAccount', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    await store.setBodyText(refOf(1), '预算报告')
    await store.setBodyText(refOf(2), '预算审批')
    await store.setBodyText(refOf(3), '预算复核')

    await store.removeMessages([refOf(2)], 'expunge')
    assert.deepEqual(await searchUids(store, '预算'), [1, 3])

    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [], { removedUids: [3] }),
    )
    assert.deepEqual(await searchUids(store, '预算'), [1])

    await store.resetFolder('acc-1', 'INBOX', 101)
    assert.equal((await store.search({ text: '预算' })).items.length, 0)

    // 重建后写入的新行不能与旧索引行混淆。
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(9, { subject: '新邮件' })], {
        uidValidity: 101,
      }),
    )
    await store.setBodyText(refOf(9), '预算')
    assert.deepEqual(await searchUids(store, '预算'), [9])

    await store.removeAccount('acc-1')
    assert.equal((await store.search({ text: '预算' })).items.length, 0)
  })
})

test('搜索按日期倒序并支持游标分页，不再按 bm25 截断', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    // 旧邮件正文多次出现关键词、新邮件长文里只出现一次：
    // 去掉 bm25 后统一按日期倒序，新邮件排在前面。
    await store.setBodyText(refOf(1), '预算 预算 预算 预算')
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(10, {
          date: 9_000,
          messageId: '<m10@example.com>',
          subject: '最新邮件',
        }),
      ]),
    )
    await store.setBodyText(refOf(10), `预算 ${'无关内容 '.repeat(200)}`)

    const ranked = await store.search({ text: '预算' })
    assert.deepEqual(ranked.items.map((item) => item.uid), [10, 1])
    assert.equal(ranked.nextCursor, undefined)

    // 超过单页上限时继续翻页，而不是只返回前 200 条。
    const many = Array.from({ length: 210 }, (_, index) =>
      rowOf(index + 100, {
        subject: `批量预算 ${index}`,
        messageId: `<batch${index}@example.com>`,
      }),
    )
    await store.applyFolderSync(batchOf('acc-1', 'INBOX', many))
    const first = await store.search({ text: '预算', limit: 200 })
    assert.equal(first.items.length, 200)
    const cursor = first.nextCursor
    assert.ok(cursor)
    const second = await store.search({
      text: '预算',
      limit: 200,
      cursor,
    })
    const all = [...first.items, ...second.items]
    assert.equal(all.length, 212)
    assert.equal(new Set(all.map((item) => item.ref)).size, 212)
    assert.equal(second.nextCursor, undefined)
    assert.equal(all[0]?.uid, 10)
  })
})

test('FTS 覆盖发件人与附件文件名，附件改名后立即重建索引', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(1, {
          from: [{ name: '张', addr: 'zhang@example.com' }],
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [
            attachmentOf({ part: '2', filename: '季度报告.pdf' }),
          ],
        }),
        rowOf(2, {
          from: [{ name: '李四', addr: 'lisi@example.com' }],
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [attachmentOf({ part: '2', filename: '合同.docx' })],
        }),
      ]),
    )

    // 发件人按 FTS 整词匹配；完整邮箱按 token phrase 命中。
    assert.deepEqual(
      (await store.search({ from: 'zhang' })).items.map((i) => i.uid),
      [1],
    )
    assert.deepEqual(
      (await store.search({ from: 'zhang@example.com' })).items.map(
        (i) => i.uid,
      ),
      [1],
    )
    // 单字汉字姓名仍走 from_text LIKE 兜底。
    assert.deepEqual(
      (await store.search({ from: '张' })).items.map((i) => i.uid),
      [1],
    )

    // 附件文件名参与 text 搜索；中文 bigram、英文 token、单字 LIKE 都覆盖。
    assert.deepEqual(
      (await store.search({ text: '季度报告' })).items.map((i) => i.uid),
      [1],
    )
    assert.deepEqual(
      (await store.search({ text: 'pdf' })).items.map((i) => i.uid),
      [1],
    )
    assert.deepEqual(
      (await store.search({ text: '报' })).items.map((i) => i.uid),
      [1],
    )
    assert.deepEqual(
      (await store.search({ text: '合同' })).items.map((i) => i.uid),
      [2],
    )
    // 发件人不进入 text 列，避免关键词搜索召回某人的全部邮件。
    assert.equal((await store.search({ text: 'zhang' })).items.length, 0)

    // 附件元数据变化后必须重建该邮件的 FTS 行。
    await store.upsertAttachments(refOf(1), [
      attachmentOf({ part: '2', filename: '合同补充.pdf' }),
    ])
    assert.equal((await store.search({ text: '季度报告' })).items.length, 0)
    assert.deepEqual(
      (await store.search({ text: '补充' })).items.map((i) => i.uid),
      [1],
    )
  })
})

test('v1 库升级回填 FTS 并保留备份；手工删索引表后启动自愈', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-fts-'))
  const open = async (): Promise<SqliteMailStore> => {
    const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
    const cache = new BodyCache({ root: dataDir })
    store.attachBodyCache(cache)
    await store.init()
    return store
  }
  try {
    let store = await open()
    await seedInbox(store)
    await store.setBodyText(refOf(1), '迁移前的正文内容')
    await store.close()

    // 模拟 v1 库：删掉 FTS 表并把版本号改回去。
    const raw = new DatabaseSync(join(dataDir, 'mail.db'))
    raw.exec('DROP TABLE messages_fts')
    raw.exec('PRAGMA user_version = 1')
    raw.close()

    store = await open()
    assert.deepEqual(await searchUids(store, '迁移前'), [1])
    assert.ok((await readdir(dataDir)).includes('mail.db.bak-1'))
    await store.close()

    // 版本号已是 v3 但索引表被手工删除：启动时按行数差异自愈。
    const rawAgain = new DatabaseSync(join(dataDir, 'mail.db'))
    rawAgain.exec('DROP TABLE messages_fts')
    rawAgain.close()

    store = await open()
    assert.deepEqual(await searchUids(store, '迁移前'), [1])
    await store.close()
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('v2 库升级到 v3 时重建 FTS，发件人与附件名可搜', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-fts-v2-'))
  const open = async (): Promise<SqliteMailStore> => {
    const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
    const cache = new BodyCache({ root: dataDir })
    store.attachBodyCache(cache)
    await store.init()
    return store
  }
  try {
    let store = await open()
    await seedInbox(store)
    await store.setBodyText(refOf(1), '迁移后的正文')
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(2, {
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [
            attachmentOf({ part: '2', filename: '迁移附件.pdf' }),
          ],
        }),
      ]),
    )
    await store.close()

    // 模拟 v2 库：FTS 仍是只有主题与正文的旧结构。
    const raw = new DatabaseSync(join(dataDir, 'mail.db'))
    raw.exec('DROP TABLE messages_fts')
    raw.exec(
      `CREATE VIRTUAL TABLE messages_fts USING fts5(
         subject, body_text, tokenize = 'unicode61 remove_diacritics 2'
       )`,
    )
    raw.exec('PRAGMA user_version = 2')
    raw.close()

    store = await open()
    assert.deepEqual(await searchUids(store, '迁移后的正文'), [1])
    assert.deepEqual(
      (await store.search({ from: 'from@example.com' })).items
        .map((item) => item.uid)
        .sort((left, right) => left - right),
      [1, 2, 3],
    )
    assert.deepEqual(
      (await store.search({ text: '迁移附件' })).items.map(
        (item) => item.uid,
      ),
      [2],
    )
    assert.ok((await readdir(dataDir)).includes('mail.db.bak-2'))
    await store.close()
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('v4 库升级到 v5：迁移附件/内嵌图/超大附件到统一资源表并删除旧表', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-v5-'))
  const open = async (): Promise<SqliteMailStore> => {
    const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
    const cache = new BodyCache({ root: dataDir })
    store.attachBodyCache(cache)
    await store.init()
    return store
  }
  let store: SqliteMailStore | null = null
  try {
    store = await open()
    await seedInbox(store)
    await store.setBodyText(refOf(1), '升级前的正文')
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(2, {
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [
            attachmentOf({
              part: '2',
              filename: '升级附件.pdf',
              contentId: '<Att-1@X>',
            }),
            attachmentOf({
              part: '3',
              filename: '隐藏内嵌图名.png',
              contentType: 'image/png',
              size: 128,
              disposition: 'inline',
              isInline: true,
              contentId: '<Logo@X>',
            }),
          ],
        }),
      ]),
    )
    await store.setAttachmentSaved(
      refOf(2),
      '2',
      '/downloads/升级附件.pdf',
    )
    await store.setLargeAttachmentSaved({
      ref: refOf(2),
      itemId: 'item-1',
      filename: '大文件.zip',
      size: 4096,
      savedPath: '/downloads/大文件.zip',
    })
    const savedAt = (
      await store.listResources(refOf(2), 'attachment')
    )[0]?.savedAt
    assert.ok(savedAt && savedAt > 0)
    await store.close()
    store = null

    // 模拟 v4 库：旧 attachments / large_attachment_saves 表，带已保存路径。
    const raw = new DatabaseSync(join(dataDir, 'mail.db'))
    raw.exec(`
      CREATE TABLE attachments (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        part TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        content_id TEXT,
        disposition TEXT NOT NULL,
        is_inline INTEGER NOT NULL DEFAULT 0,
        encoding TEXT,
        saved_path TEXT,
        saved_at INTEGER,
        PRIMARY KEY (account_id, folder, uid, part)
      );
      INSERT INTO attachments (
        account_id, folder, uid, part, filename, content_type, size,
        content_id, disposition, is_inline, encoding, saved_path, saved_at
      )
      SELECT account_id, folder, uid, part, filename, content_type, size,
             content_id,
             CASE WHEN kind = 'inline' THEN 'inline' ELSE 'attachment' END,
             CASE WHEN kind = 'inline' THEN 1 ELSE 0 END,
             encoding, saved_path, saved_at
        FROM message_resources
       WHERE kind IN ('attachment', 'inline');
      UPDATE attachments SET filename = '库外迁移附件.pdf' WHERE part = '2';
      CREATE TABLE large_attachment_saves (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        size INTEGER NOT NULL,
        saved_path TEXT NOT NULL,
        saved_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, folder, uid, item_id)
      );
      INSERT INTO large_attachment_saves (
        account_id, folder, uid, item_id, filename, size, saved_path, saved_at
      )
      SELECT account_id, folder, uid, item_id, filename, size,
             saved_path, saved_at
        FROM message_resources
       WHERE kind = 'large';
      DROP TABLE message_resources;
      PRAGMA user_version = 4;
    `)
    raw.close()

    store = await open()
    assert.ok((await readdir(dataDir)).includes('mail.db.bak-4'))
    assert.deepEqual(await searchUids(store, '升级前的正文'), [1])
    assert.deepEqual(await searchUids(store, '库外迁移附件'), [2])
    // 内嵌图文件名不进入全文索引的附件字段。
    assert.deepEqual(await searchUids(store, '隐藏内嵌图名'), [])

    const resources = await store.listResources(refOf(2))
    assert.deepEqual(
      resources.map((item) => item.kind).sort(),
      ['attachment', 'inline', 'large'],
    )
    const attachment = resources.find((item) => item.kind === 'attachment')
    assert.ok(attachment)
    assert.equal(attachment.resourceKey, 'attachment:cid:att-1@x')
    assert.equal(attachment.part, '2')
    assert.equal(attachment.filename, '库外迁移附件.pdf')
    assert.equal(attachment.contentType, 'application/pdf')
    assert.equal(attachment.size, 2048)
    assert.equal(attachment.contentId, '<Att-1@X>')
    assert.equal(attachment.disposition, 'attachment')
    assert.equal(attachment.savedPath, '/downloads/升级附件.pdf')
    assert.equal(attachment.savedAt, savedAt)
    assert.equal(attachment.cacheState, 'none')

    const inline = resources.find((item) => item.kind === 'inline')
    assert.ok(inline)
    assert.equal(inline.resourceKey, 'inline:logo@x')
    assert.equal(inline.part, '3')
    assert.equal(inline.filename, '隐藏内嵌图名.png')
    assert.equal(inline.contentType, 'image/png')
    assert.equal(inline.size, 128)
    assert.equal(inline.contentId, '<Logo@X>')
    assert.equal(inline.disposition, 'inline')

    const large = resources.find((item) => item.kind === 'large')
    assert.ok(large)
    assert.equal(large.resourceKey, 'large:item-1')
    assert.equal(large.itemId, 'item-1')
    assert.equal(large.filename, '大文件.zip')
    assert.equal(large.size, 4096)
    assert.equal(large.savedPath, '/downloads/大文件.zip')
    assert.ok((large.savedAt ?? 0) > 0)

    const listed = await store.listAttachments(refOf(2))
    assert.equal(listed.length, 2)
    const listedAttachment = listed.find((item) => item.part === '2')
    assert.equal(
      listedAttachment?.savedPath,
      '/downloads/升级附件.pdf',
    )
    const listedInline = listed.find((item) => item.part === '3')
    assert.equal(listedInline?.isInline, true)
    assert.equal(listedInline?.filename, '隐藏内嵌图名.png')

    const largeSaves = await store.listLargeAttachmentSaves(refOf(2))
    assert.equal(largeSaves.length, 1)
    assert.equal(largeSaves[0]?.itemId, 'item-1')
    assert.equal(largeSaves[0]?.savedPath, '/downloads/大文件.zip')

    const message = await store.getMessage(refOf(2))
    assert.equal(message?.hasAttachment, true)
    assert.equal(message?.attachmentCount, 1)
    assert.equal((await store.stats()).attachments, 2)
    await store.close()
    store = null

    const after = new DatabaseSync(join(dataDir, 'mail.db'))
    const tables = after
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name IN (
            'attachments', 'large_attachment_saves', 'message_resources'
          )`,
      )
      .all()
      .map((row) => String(row['name']))
    assert.deepEqual(tables, ['message_resources'])
    assert.equal(
      Number(
        after.prepare('PRAGMA user_version').get()?.['user_version'],
      ),
      5,
    )
    after.close()

    const backup = new DatabaseSync(join(dataDir, 'mail.db.bak-4'))
    assert.equal(
      Number(
        backup.prepare('PRAGMA user_version').get()?.['user_version'],
      ),
      4,
    )
    assert.ok(
      backup
        .prepare(
          `SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'attachments'`,
        )
        .get(),
    )
    backup.close()
  } finally {
    if (store) await store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('v0 有表旧库升级：保留 .bak-0 备份、补齐缺列并动态迁移旧附件表', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-v0-'))
  const seed = new DatabaseSync(join(dataDir, 'mail.db'))
  seed.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE messages (
      account_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      uid INTEGER NOT NULL,
      subject TEXT,
      PRIMARY KEY (account_id, folder, uid)
    );
    CREATE TABLE attachments (
      account_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      uid INTEGER NOT NULL,
      part TEXT NOT NULL,
      filename TEXT,
      content_type TEXT,
      size INTEGER,
      is_inline INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_id, folder, uid, part)
    );
    INSERT INTO accounts (id, email) VALUES ('acc-1', 'one@example.com');
    INSERT INTO messages (account_id, folder, uid, subject)
      VALUES ('acc-1', 'INBOX', 1, '旧库主题');
    INSERT INTO attachments (
      account_id, folder, uid, part, filename, content_type, size, is_inline
    ) VALUES
      ('acc-1', 'INBOX', 1, '2', '老附件.pdf', 'application/pdf', 123, 0),
      ('acc-1', 'INBOX', 1, '3', '老内嵌.png', 'image/png', 50, 1);
    PRAGMA user_version = 0;
  `)
  seed.close()

  const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
  try {
    await store.init()
    assert.ok((await readdir(dataDir)).includes('mail.db.bak-0'))
    assert.deepEqual(await searchUids(store, '旧库主题'), [1])
    assert.deepEqual(await searchUids(store, '老附件'), [1])
    assert.deepEqual(await searchUids(store, '老内嵌'), [])

    const resources = await store.listResources(refOf(1))
    assert.deepEqual(
      resources.map((item) => item.kind).sort(),
      ['attachment', 'inline'],
    )
    const normal = resources.find((item) => item.kind === 'attachment')
    assert.ok(normal)
    assert.ok(normal.resourceKey.startsWith('attachment:sha256:'))
    assert.equal(normal.part, '2')
    assert.equal(normal.filename, '老附件.pdf')
    assert.equal(normal.contentType, 'application/pdf')
    assert.equal(normal.size, 123)
    assert.equal(normal.contentId, undefined)
    assert.equal(normal.disposition, 'attachment')
    const inline = resources.find((item) => item.kind === 'inline')
    assert.ok(inline)
    assert.ok(inline.resourceKey.startsWith('inline:sha256:'))
    assert.equal(inline.part, '3')
    assert.equal(inline.filename, '老内嵌.png')
    assert.equal(inline.disposition, 'inline')

    const listed = await store.listAttachments(refOf(1))
    assert.equal(listed.length, 2)
    assert.equal(listed.find((item) => item.part === '3')?.isInline, true)
    await store.close()

    const raw = new DatabaseSync(join(dataDir, 'mail.db'))
    const accountColumns = raw
      .prepare('PRAGMA table_info(accounts)')
      .all()
      .map((row) => String(row['name']))
    assert.ok(accountColumns.includes('label'))
    assert.ok(accountColumns.includes('smtp_host'))
    const messageColumns = raw
      .prepare('PRAGMA table_info(messages)')
      .all()
      .map((row) => String(row['name']))
    assert.ok(messageColumns.includes('flags'))
    assert.ok(messageColumns.includes('body_cached'))
    assert.ok(messageColumns.includes('has_attachments'))
    assert.equal(
      raw
        .prepare(
          `SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'attachments'`,
        )
        .get(),
      undefined,
    )
    assert.equal(
      Number(raw.prepare('PRAGMA user_version').get()?.['user_version']),
      5,
    )
    raw.close()
  } finally {
    await store.close().catch(() => undefined)
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('升级兼容缺列旧表、孤儿过滤与部分已有 message_resources 数据', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-partial-'))
  const open = async (): Promise<SqliteMailStore> => {
    const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
    const cache = new BodyCache({ root: dataDir })
    store.attachBodyCache(cache)
    await store.init()
    return store
  }
  let store: SqliteMailStore | null = null
  try {
    store = await open()
    await seedInbox(store)
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(2, {
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [
            attachmentOf({
              part: '2',
              filename: '原附件.pdf',
              contentType: 'application/pdf',
              size: 2048,
            }),
            attachmentOf({
              part: '3',
              filename: '原内嵌.png',
              contentType: 'image/png',
              size: 128,
              disposition: 'inline',
              isInline: true,
            }),
          ],
        }),
      ]),
    )
    await store.setAttachmentSaved(refOf(2), '2', '/new/saved.pdf')
    const initial = await store.listResources(refOf(2))
    const attachment = initial.find((item) => item.kind === 'attachment')
    const inline = initial.find((item) => item.kind === 'inline')
    assert.ok(attachment && inline)
    const inlineKey = inline.resourceKey
    const savedAt = attachment.savedAt
    assert.ok(savedAt && savedAt > 0)
    await store.upsertResources(refOf(2), [
      {
        resourceKey: inlineKey,
        kind: 'inline',
        cachePath: 'cache/inline.bin',
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 55,
      },
      {
        resourceKey: 'remote:existing',
        kind: 'remote',
        url: 'https://existing.example/a.png',
        cachePath: 'cache/remote.bin',
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 66,
      },
    ])
    await store.close()
    store = null

    // 旧表缺少 content_id/disposition/encoding 或 filename/size/saved_at，
    // 同时保留一部分已存在的 message_resources 行。
    const raw = new DatabaseSync(join(dataDir, 'mail.db'))
    raw.exec(`
      CREATE TABLE attachments (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        part TEXT NOT NULL,
        filename TEXT,
        content_type TEXT,
        size INTEGER,
        is_inline INTEGER NOT NULL DEFAULT 0,
        saved_path TEXT,
        saved_at INTEGER,
        PRIMARY KEY (account_id, folder, uid, part)
      );
      INSERT INTO attachments (
        account_id, folder, uid, part, filename, content_type, size,
        is_inline, saved_path, saved_at
      ) VALUES
        ('acc-1', 'INBOX', 2, '2', '旧表改名附件.pdf',
         'application/pdf', 2048, 0, '/old/saved.pdf', 222),
        ('acc-1', 'INBOX', 2, '3', '旧表内嵌.png',
         'image/png', 128, 1, NULL, NULL),
        ('acc-1', 'INBOX', 999, '2', '孤儿附件.pdf',
         'application/pdf', 10, 0, NULL, NULL);
      CREATE TABLE large_attachment_saves (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        saved_path TEXT,
        PRIMARY KEY (account_id, folder, uid, item_id)
      );
      INSERT INTO large_attachment_saves (
        account_id, folder, uid, item_id, saved_path
      ) VALUES
        ('acc-1', 'INBOX', 2, 'legacy-large', '/large/old.zip'),
        ('acc-1', 'INBOX', 998, 'orphan-large', '/large/orphan.zip');
      PRAGMA user_version = 4;
    `)
    raw.close()

    store = await open()
    assert.ok((await readdir(dataDir)).includes('mail.db.bak-4'))
    assert.deepEqual(await searchUids(store, '旧表改名附件'), [2])
    assert.deepEqual(await searchUids(store, '旧表内嵌'), [])
    assert.deepEqual(await store.listResources(refOf(999)), [])
    assert.deepEqual(await store.listResources(refOf(998)), [])

    const resources = await store.listResources(refOf(2))
    assert.deepEqual(
      resources.map((item) => item.kind).sort(),
      ['attachment', 'inline', 'large', 'remote'],
    )
    const migratedAttachment = resources.find(
      (item) => item.kind === 'attachment',
    )
    assert.ok(migratedAttachment)
    assert.equal(migratedAttachment.filename, '旧表改名附件.pdf')
    // 已有保存路径与保存时间优先保留。
    assert.equal(migratedAttachment.savedPath, '/new/saved.pdf')
    assert.equal(migratedAttachment.savedAt, savedAt)

    const migratedInline = resources.find((item) => item.kind === 'inline')
    assert.ok(migratedInline)
    assert.equal(migratedInline.resourceKey, inlineKey)
    assert.equal(migratedInline.filename, '旧表内嵌.png')
    // 已有缓存状态在元数据迁移时不被覆盖。
    assert.equal(migratedInline.cachePath, 'cache/inline.bin')
    assert.equal(migratedInline.cacheState, 'cached')
    assert.equal(migratedInline.uidValidity, 100)
    assert.equal(migratedInline.fetchedAt, 55)

    const remote = resources.find((item) => item.kind === 'remote')
    assert.ok(remote)
    assert.equal(remote.resourceKey, 'remote:existing')
    assert.equal(remote.url, 'https://existing.example/a.png')
    assert.equal(remote.cachePath, 'cache/remote.bin')
    assert.equal(remote.cacheState, 'cached')
    assert.equal(remote.fetchedAt, 66)

    const large = resources.find((item) => item.kind === 'large')
    assert.ok(large)
    assert.equal(large.resourceKey, 'large:legacy-large')
    assert.equal(large.itemId, 'legacy-large')
    assert.equal(large.savedPath, '/large/old.zip')
    assert.ok((large.savedAt ?? 0) > 0)
    assert.equal(large.size, 0)

    const saves = await store.listLargeAttachmentSaves(refOf(2))
    assert.equal(saves.length, 1)
    assert.equal(saves[0]?.itemId, 'legacy-large')
    assert.equal(saves[0]?.savedPath, '/large/old.zip')
    assert.equal(saves[0]?.filename, '')
    await store.close()
    store = null

    const after = new DatabaseSync(join(dataDir, 'mail.db'))
    assert.equal(
      after
        .prepare(
          `SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'attachments'`,
        )
        .get(),
      undefined,
    )
    assert.equal(
      after
        .prepare(
          `SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'large_attachment_saves'`,
        )
        .get(),
      undefined,
    )
    after.close()
  } finally {
    if (store) await store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('升级事务失败回滚：旧表与版本号不变，备份保留，修复后可重试', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-rollback-'))
  const open = async (): Promise<SqliteMailStore> => {
    const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
    const cache = new BodyCache({ root: dataDir })
    store.attachBodyCache(cache)
    await store.init()
    return store
  }
  let store: SqliteMailStore | null = null
  try {
    store = await open()
    await seedInbox(store)
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(2, {
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [attachmentOf({ part: '2', filename: '回滚附件.pdf' })],
        }),
      ]),
    )
    await store.setBodyText(refOf(1), '回滚前正文')
    await store.close()
    store = null

    const raw = new DatabaseSync(join(dataDir, 'mail.db'))
    raw.exec(`
      CREATE TABLE attachments (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        part TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        content_id TEXT,
        disposition TEXT NOT NULL,
        is_inline INTEGER NOT NULL DEFAULT 0,
        encoding TEXT,
        saved_path TEXT,
        saved_at INTEGER,
        PRIMARY KEY (account_id, folder, uid, part)
      );
      INSERT INTO attachments (
        account_id, folder, uid, part, filename, content_type, size,
        content_id, disposition, is_inline, encoding, saved_path, saved_at
      )
      SELECT account_id, folder, uid, part, filename, content_type, size,
             content_id, disposition, 0, encoding, saved_path, saved_at
        FROM message_resources
       WHERE kind = 'attachment';
      DROP TABLE message_resources;
      PRAGMA user_version = 4;
      CREATE TABLE idx_message_resources_kind (x INTEGER);
    `)
    raw.close()

    const failing = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
    await assert.rejects(failing.init())
    await failing.close()

    assert.ok((await readdir(dataDir)).includes('mail.db.bak-4'))
    const afterFail = new DatabaseSync(join(dataDir, 'mail.db'))
    assert.equal(
      Number(
        afterFail.prepare('PRAGMA user_version').get()?.['user_version'],
      ),
      4,
    )
    assert.ok(
      afterFail
        .prepare(
          `SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'attachments'`,
        )
        .get(),
    )
    assert.equal(
      afterFail
        .prepare(
          `SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'message_resources'`,
        )
        .get(),
      undefined,
    )
    assert.equal(
      Number(
        afterFail.prepare('SELECT COUNT(*) AS n FROM attachments').get()?.[
          'n'
        ],
      ),
      1,
    )
    assert.equal(
      afterFail
        .prepare('SELECT body_text FROM messages WHERE uid = 1')
        .get()?.['body_text'],
      '回滚前正文',
    )
    // 旧 FTS 表在回滚后仍保留，可正常查询。
    assert.ok(
      afterFail
        .prepare(
          `SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'messages_fts'`,
        )
        .get(),
    )
    afterFail.exec('DROP TABLE idx_message_resources_kind');
    afterFail.close()

    store = await open()
    assert.deepEqual(await searchUids(store, '回滚前正文'), [1])
    assert.deepEqual(await searchUids(store, '回滚附件'), [2])
    const resources = await store.listResources(refOf(2))
    assert.equal(resources.length, 1)
    assert.equal(resources[0]?.filename, '回滚附件.pdf')
    await store.close()
    store = null

    const afterRetry = new DatabaseSync(join(dataDir, 'mail.db'))
    assert.equal(
      Number(
        afterRetry.prepare('PRAGMA user_version').get()?.['user_version'],
      ),
      5,
    )
    assert.equal(
      afterRetry
        .prepare(
          `SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'attachments'`,
        )
        .get(),
      undefined,
    )
    afterRetry.close()
  } finally {
    if (store) await store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('message_resources 局部 upsert、字段清空、过滤与级联删除', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    const ref = refOf(1)
    await store.upsertResources(ref, [
      {
        resourceKey: 'remote:abc',
        kind: 'remote',
        url: 'https://cdn.example/a.png',
        cachePath: 'cache/a.bin',
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 10,
      },
      {
        resourceKey: 'large:item1',
        kind: 'large',
        itemId: 'item1',
        filename: 'big.zip',
        size: 100,
        savedPath: '/Downloads/big.zip',
      },
      { resourceKey: '', kind: 'remote' },
      { resourceKey: 'remote:bad', kind: 'bad' as never },
    ])

    let rows = await store.listResources(ref)
    assert.deepEqual(
      rows.map((row) => row.resourceKey),
      ['large:item1', 'remote:abc'],
    )
    const remote = rows.find((row) => row.resourceKey === 'remote:abc')
    assert.equal(remote?.kind, 'remote')
    assert.equal(remote?.url, 'https://cdn.example/a.png')
    assert.equal(remote?.cachePath, 'cache/a.bin')
    assert.equal(remote?.cacheState, 'cached')
    assert.equal(remote?.uidValidity, 100)
    assert.equal(remote?.fetchedAt, 10)
    const large = rows.find((row) => row.resourceKey === 'large:item1')
    assert.equal(large?.savedPath, '/Downloads/big.zip')
    assert.ok((large?.savedAt ?? 0) > 0)
    const initialSavedAt = large?.savedAt ?? 0

    assert.deepEqual(
      (await store.listResources(ref, 'remote')).map((row) => row.resourceKey),
      ['remote:abc'],
    )

    // 未提供的字段保持不变；显式 null 清空。
    await store.upsertResources(ref, [
      {
        resourceKey: 'remote:abc',
        kind: 'remote',
        lastError: 'timeout',
      },
    ])
    rows = await store.listResources(ref)
    const partial = rows.find((row) => row.resourceKey === 'remote:abc')
    assert.equal(partial?.url, 'https://cdn.example/a.png')
    assert.equal(partial?.cachePath, 'cache/a.bin')
    assert.equal(partial?.cacheState, 'cached')
    assert.equal(partial?.fetchedAt, 10)
    assert.equal(partial?.lastError, 'timeout')

    await store.upsertResources(ref, [
      {
        resourceKey: 'remote:abc',
        kind: 'remote',
        cachePath: null,
        cacheState: 'none',
        uidValidity: null,
        fetchedAt: null,
        lastError: null,
      },
    ])
    rows = await store.listResources(ref)
    const cleared = rows.find((row) => row.resourceKey === 'remote:abc')
    assert.equal(cleared?.url, 'https://cdn.example/a.png')
    assert.equal(cleared?.cachePath, undefined)
    assert.equal(cleared?.cacheState, 'none')
    assert.equal(cleared?.uidValidity, undefined)
    assert.equal(cleared?.fetchedAt, undefined)
    assert.equal(cleared?.lastError, undefined)

    // savedPath 提供但缺省 savedAt 时自动补当前时间。
    await store.upsertResources(ref, [
      {
        resourceKey: 'large:item1',
        kind: 'large',
        savedPath: '/new/big.zip',
      },
    ])
    rows = await store.listResources(ref)
    const moved = rows.find((row) => row.resourceKey === 'large:item1')
    assert.equal(moved?.savedPath, '/new/big.zip')
    assert.ok((moved?.savedAt ?? 0) >= initialSavedAt)
    await store.upsertResources(ref, [
      {
        resourceKey: 'large:item1',
        kind: 'large',
        savedPath: null,
        savedAt: null,
      },
    ])
    rows = await store.listResources(ref)
    const unsaved = rows.find((row) => row.resourceKey === 'large:item1')
    assert.equal(unsaved?.savedPath, undefined)
    assert.equal(unsaved?.savedAt, undefined)

    // 邮件不存在时忽略。
    await store.upsertResources(refOf(999), [
      { resourceKey: 'remote:x', kind: 'remote' },
    ])
    assert.deepEqual(await store.listResources(refOf(999)), [])

    await store.removeMessages([ref], 'expunge')
    assert.deepEqual(await store.listResources(ref), [])
  })
})

test('按保存路径反查资源：跨邮件按 saved_at 倒序，清空后不再命中', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    const shared = '/Users/me/Downloads/图片.png'
    await store.upsertResources(refOf(1), [
      {
        resourceKey: 'inline:pic',
        kind: 'inline',
        contentId: 'pic',
        filename: '图片.png',
        contentType: 'image/png',
        size: 123,
        savedPath: shared,
        savedAt: 100,
      },
    ])
    await store.upsertResources(refOf(2), [
      {
        resourceKey: 'remote:1234',
        kind: 'remote',
        filename: '图片.png',
        contentType: 'image/png',
        size: 456,
        savedPath: shared,
        savedAt: 200,
      },
      {
        resourceKey: 'attachment:sha256:doc',
        kind: 'attachment',
        part: '2',
        filename: '报告.pdf',
        contentType: 'application/pdf',
        size: 789,
        savedPath: '/Users/me/Downloads/报告.pdf',
        savedAt: 150,
      },
    ])

    const sharedRows = await store.listResourcesBySavedPath(shared)
    assert.deepEqual(
      sharedRows.map((row) => [row.uid, row.resourceKey, row.savedAt]),
      [
        [2, 'remote:1234', 200],
        [1, 'inline:pic', 100],
      ],
    )
    assert.equal(sharedRows[0]?.filename, '图片.png')
    assert.equal(sharedRows[0]?.size, 456)

    const docRows = await store.listResourcesBySavedPath(
      '/Users/me/Downloads/报告.pdf',
    )
    assert.deepEqual(
      docRows.map((row) => [row.uid, row.kind, row.filename]),
      [[2, 'attachment', '报告.pdf']],
    )
    assert.deepEqual(
      await store.listResourcesBySavedPath('/Users/me/Downloads/不存在.png'),
      [],
    )

    // 覆盖到新路径后旧路径不再命中；显式清空后也不命中。
    await store.upsertResources(refOf(1), [
      {
        resourceKey: 'inline:pic',
        kind: 'inline',
        savedPath: '/Users/me/Downloads/新图.png',
        savedAt: 300,
      },
    ])
    assert.deepEqual(
      (await store.listResourcesBySavedPath(shared)).map((row) => ({
        uid: row.uid,
        resourceKey: row.resourceKey,
        savedAt: row.savedAt,
      })),
      [{ uid: 2, resourceKey: 'remote:1234', savedAt: 200 }],
    )
    await store.upsertResources(refOf(2), [
      {
        resourceKey: 'remote:1234',
        kind: 'remote',
        savedPath: null,
        savedAt: null,
      },
    ])
    assert.deepEqual(await store.listResourcesBySavedPath(shared), [])
    const moved = await store.listResourcesBySavedPath(
      '/Users/me/Downloads/新图.png',
    )
    assert.equal(moved.length, 1)
    assert.equal(moved[0]?.uid, 1)
    assert.equal(moved[0]?.savedAt, 300)
  })
})


test('同步保留/重置资源缓存状态；保存路径与内嵌图缓存不丢', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    const attachments = [
      attachmentOf({
        part: '2',
        filename: '原附件.pdf',
        contentId: '<c1>',
      }),
      attachmentOf({
        part: '3',
        filename: '原内嵌.png',
        contentType: 'image/png',
        size: 128,
        disposition: 'inline',
        isInline: true,
        contentId: '<logo@x>',
      }),
    ]
    const base = rowOf(2, {
      contentHash: 'same',
      hasAttachment: true,
      attachmentCount: 1,
      attachments,
    })
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [rowOf(1), base]),
    )
    await store.setAttachmentSaved(refOf(2), '2', '/saved/原附件.pdf')
    const inlineBefore = (await store.listResources(refOf(2), 'inline'))[0]
    assert.ok(inlineBefore)
    await store.upsertResources(refOf(2), [
      {
        resourceKey: inlineBefore.resourceKey,
        kind: 'inline',
        cachePath: 'cache/i.bin',
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 5,
      },
      {
        resourceKey: 'remote:abc',
        kind: 'remote',
        url: 'https://cdn.example/a.png',
        cachePath: 'cache/r.bin',
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 6,
      },
    ])
    await store.setBodyCache(refOf(2), true, 999)

    // 结构未变：更新附件文件名，保存路径与内嵌图/远程图缓存状态保留。
    const renamed = rowOf(2, {
      contentHash: 'same',
      hasAttachment: true,
      attachmentCount: 1,
      attachments: [
        attachmentOf({
          part: '2',
          filename: '改名附件.pdf',
          contentId: '<c1>',
        }),
        attachments[1]!,
      ],
    })
    await store.applyFolderSync(batchOf('acc-1', 'INBOX', [renamed]))
    assert.deepEqual(await searchUids(store, '改名附件'), [2])
    let rows = await store.listResources(refOf(2))
    assert.equal(
      rows.find((row) => row.kind === 'inline')?.cacheState,
      'cached',
    )
    assert.equal(
      rows.find((row) => row.kind === 'inline')?.cachePath,
      'cache/i.bin',
    )
    assert.equal(
      rows.find((row) => row.kind === 'inline')?.fetchedAt,
      5,
    )
    assert.equal(
      rows.find((row) => row.kind === 'remote')?.cacheState,
      'cached',
    )
    assert.equal(
      rows.find((row) => row.kind === 'attachment')?.savedPath,
      '/saved/原附件.pdf',
    )
    assert.equal(
      rows.find((row) => row.kind === 'attachment')?.filename,
      '改名附件.pdf',
    )

    // 结构变化：清理 inline/remote 缓存状态，但保留已保存路径。
    const changed = rowOf(2, {
      contentHash: 'changed',
      hasAttachment: true,
      attachmentCount: 1,
      attachments: [
        attachmentOf({
          part: '2',
          filename: '改名附件.pdf',
          contentId: '<c1>',
        }),
        attachments[1]!,
      ],
    })
    await store.applyFolderSync(batchOf('acc-1', 'INBOX', [changed]))
    rows = await store.listResources(refOf(2))
    const inlineAfter = rows.find((row) => row.kind === 'inline')
    assert.equal(inlineAfter?.cacheState, 'none')
    assert.equal(inlineAfter?.cachePath, undefined)
    assert.equal(inlineAfter?.uidValidity, undefined)
    assert.equal(inlineAfter?.fetchedAt, undefined)
    const remoteAfter = rows.find((row) => row.kind === 'remote')
    assert.equal(remoteAfter?.cacheState, 'none')
    assert.equal(remoteAfter?.cachePath, undefined)
    assert.equal(remoteAfter?.url, 'https://cdn.example/a.png')
    assert.equal(
      rows.find((row) => row.kind === 'attachment')?.savedPath,
      '/saved/原附件.pdf',
    )
  })
})

test('reconcileBodyCache 与 resetBodyCacheFlags 同步清理资源缓存状态', async () => {
  await withStore(async ({ store, cache }) => {
    await store.syncAccounts([accountOf()])
    const attachments = [
      attachmentOf({ part: '2', filename: '附件.pdf' }),
      attachmentOf({
        part: '3',
        filename: '内嵌.png',
        contentType: 'image/png',
        size: 128,
        disposition: 'inline',
        isInline: true,
        contentId: '<logo@x>',
      }),
    ]
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(1),
        rowOf(2, { hasAttachment: true, attachmentCount: 1, attachments }),
      ]),
    )
    await store.setAttachmentSaved(refOf(2), '2', '/saved/附件.pdf')
    const body: CachedBody = {
      schema: 3,
      uidValidity: 100,
      text: '正文',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: 1,
    }
    const bytes1 = await cache.write(refOf(1), body)
    const bytes2 = await cache.write(refOf(2), body)
    await store.setBodyCache(refOf(1), true, bytes1)
    await store.setBodyCache(refOf(2), true, bytes2)
    const cacheResources = [
      {
        resourceKey: 'inline:logo@x',
        kind: 'inline' as const,
        cachePath: 'cache/i.bin',
        cacheState: 'cached' as const,
        uidValidity: 100,
        fetchedAt: 5,
      },
      {
        resourceKey: 'remote:abc',
        kind: 'remote' as const,
        url: 'https://cdn.example/a.png',
        cachePath: 'cache/r.bin',
        cacheState: 'cached' as const,
        uidValidity: 100,
        fetchedAt: 6,
      },
    ]
    await store.upsertResources(refOf(1), cacheResources)
    await store.upsertResources(refOf(2), cacheResources)

    // 只删除第 2 封的正文缓存，对账应只重置第 2 封的正文与资源缓存状态。
    await cache.remove(refOf(2))
    assert.equal(await store.reconcileBodyCache('acc-1', 'INBOX'), 1)
    assert.equal((await store.getMessage(refOf(1)))?.bodyCached, true)
    assert.equal((await store.getMessage(refOf(2)))?.bodyCached, false)
    assert.equal(
      (await store.listResources(refOf(1), 'inline'))[0]?.cacheState,
      'cached',
    )
    assert.equal(
      (await store.listResources(refOf(1), 'remote'))[0]?.cacheState,
      'cached',
    )
    const resetInline = (await store.listResources(refOf(2), 'inline'))[0]
    assert.equal(resetInline?.cacheState, 'none')
    assert.equal(resetInline?.cachePath, undefined)
    assert.equal(resetInline?.uidValidity, undefined)
    assert.equal(resetInline?.fetchedAt, undefined)
    const resetRemote = (await store.listResources(refOf(2), 'remote'))[0]
    assert.equal(resetRemote?.cacheState, 'none')
    assert.equal(resetRemote?.cachePath, undefined)
    assert.equal(resetRemote?.url, 'https://cdn.example/a.png')
    // 已保存路径不属于正文缓存，应保留。
    assert.equal(
      (await store.listResources(refOf(2), 'attachment'))[0]?.savedPath,
      '/saved/附件.pdf',
    )

    // 手动重置账号缓存标记同样清理资源缓存状态。
    await store.upsertResources(refOf(1), cacheResources)
    assert.equal(await store.resetBodyCacheFlags('acc-1'), 1)
    assert.equal(
      (await store.listResources(refOf(1), 'inline'))[0]?.cacheState,
      'none',
    )
    assert.equal(
      (await store.listResources(refOf(1), 'remote'))[0]?.cacheState,
      'none',
    )
  })
})

test('正文同步计划先取最近窗口再过滤已缓存，窗口外不占名额', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    await store.applyFolderSync(
      batchOf(
        'acc-1',
        'INBOX',
        Array.from({ length: 60 }, (_, index) => rowOf(index + 1)),
      ),
    )
    // 最新 50 封（UID 11..60）已缓存，更早 10 封未缓存。
    for (let uid = 11; uid <= 60; uid += 1) {
      await store.setBodyCache(refOf(uid), true, 128)
    }

    assert.deepEqual(await store.bodySyncPlan('acc-1', 'INBOX'), {
      recent50: 0,
      recent200: 10,
      all: 10,
    })
    assert.deepEqual(await store.listUidsNeedingBody('acc-1', 'INBOX', 50), [])
    assert.deepEqual(
      await store.listUidsNeedingBody('acc-1', 'INBOX', 200),
      [10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    )
    assert.deepEqual(
      await store.listUidsNeedingBody('acc-1', 'INBOX'),
      [10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    )
  })
})

test('正文同步窗口包含最旧的一封，窗口外未缓存不计入 recent50', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    await store.applyFolderSync(
      batchOf(
        'acc-1',
        'INBOX',
        Array.from({ length: 60 }, (_, index) => rowOf(index + 1)),
      ),
    )
    // 最近 50 封是 UID 11..60；只留窗口内最旧的 UID 11 和窗口外的
    // UID 1 未缓存，验证窗口边界与计数口径。
    for (let uid = 2; uid <= 60; uid += 1) {
      if (uid === 11) continue
      await store.setBodyCache(refOf(uid), true, 128)
    }
    assert.deepEqual(await store.bodySyncPlan('acc-1', 'INBOX'), {
      recent50: 1,
      recent200: 2,
      all: 2,
    })
    assert.deepEqual(
      await store.listUidsNeedingBody('acc-1', 'INBOX', 50),
      [11],
    )

    await store.setBodyCache(refOf(11), true, 128)
    assert.equal((await store.bodySyncPlan('acc-1', 'INBOX')).recent50, 0)
    assert.deepEqual(await store.listUidsNeedingBody('acc-1', 'INBOX', 50), [])
    assert.deepEqual(
      await store.listUidsNeedingBody('acc-1', 'INBOX', 200),
      [1],
    )
  })
})

test('软删邮件不占正文同步窗口名额', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    // 52 封中最新两封软删；若窗口未先排除软删，最近 50 只剩 48 封候选。
    await store.applyFolderSync(
      batchOf(
        'acc-1',
        'INBOX',
        Array.from({ length: 52 }, (_, index) => rowOf(index + 1)),
      ),
    )
    await store.setBodyCache(refOf(51), true, 128)
    await store.setBodyCache(refOf(52), true, 128)
    await store.removeMessages([refOf(51), refOf(52)], 'soft')

    assert.equal((await store.bodySyncPlan('acc-1', 'INBOX')).recent50, 50)
    const uids = await store.listUidsNeedingBody('acc-1', 'INBOX', 50)
    assert.equal(uids.length, 50)
    assert.deepEqual(
      uids,
      Array.from({ length: 50 }, (_, index) => 50 - index),
    )
    assert.ok(!uids.includes(51) && !uids.includes(52))
  })
})

test('正文同步候选按账号与文件夹隔离，同日期按 UID 倒序', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([
      accountOf(),
      accountOf({ id: 'acc-2', email: 'two@example.com' }),
    ])
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(1, { date: 5_000 }),
        rowOf(2, { date: 5_000 }),
        rowOf(3, { date: 5_000 }),
      ]),
    )
    await store.applyFolderSync(batchOf('acc-1', 'Sent', [rowOf(4)]))
    await store.applyFolderSync(batchOf('acc-2', 'INBOX', [rowOf(5)]))

    assert.deepEqual(
      await store.listUidsNeedingBody('acc-1', 'INBOX'),
      [3, 2, 1],
    )
    assert.deepEqual(await store.bodySyncPlan('acc-1', 'INBOX'), {
      recent50: 3,
      recent200: 3,
      all: 3,
    })
    assert.deepEqual(await store.listUidsNeedingBody('acc-1', 'Sent'), [4])
    assert.deepEqual(await store.listUidsNeedingBody('acc-2', 'INBOX'), [5])
  })
})

test('init 超时返回 StoreTimeoutError 并终止 worker', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-timeout-'))
  const store = new SqliteMailStore({
    dataDir,
    workerFactory: () =>
      new Worker('setInterval(() => {}, 1000)', { eval: true }),
    timeouts: { init: 50 },
  })
  try {
    await assert.rejects(
      store.init(),
      (error: unknown) => error instanceof StoreTimeoutError,
    )
  } finally {
    await store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('content_sha256：资源 upsert 局部更新、按哈希反查与保存接口记录', async () => {
  await withStore(async ({ store }) => {
    await seedInbox(store)
    const hashA = 'a'.repeat(64)
    const hashB = 'b'.repeat(64)
    const hashC = 'c'.repeat(64)
    const hashD = 'd'.repeat(64)
    await store.upsertResources(refOf(1), [
      {
        resourceKey: 'inline:pic',
        kind: 'inline',
        contentId: 'pic',
        filename: '图.png',
        size: 10,
        savedPath: '/saved/图.png',
        savedAt: 100,
        contentSha256: hashA,
      },
      {
        resourceKey: 'remote:r',
        kind: 'remote',
        url: 'https://example.com/r.png',
        filename: 'r.png',
        size: 20,
        contentSha256: hashB,
      },
    ])
    await store.upsertResources(refOf(2), [
      {
        resourceKey: 'inline:pic',
        kind: 'inline',
        contentId: 'pic',
        filename: '同图.png',
        size: 10,
        savedPath: '/saved/同图.png',
        savedAt: 200,
        contentSha256: hashA,
      },
    ])
    let rows = await store.listResources(refOf(1))
    assert.equal(
      rows.find((row) => row.resourceKey === 'inline:pic')?.contentSha256,
      hashA,
    )
    assert.equal(
      rows.find((row) => row.resourceKey === 'remote:r')?.contentSha256,
      hashB,
    )

    // 局部 upsert 未带哈希时保留原值；显式 null 才能清空。
    await store.upsertResources(refOf(1), [
      { resourceKey: 'inline:pic', kind: 'inline', filename: '改名.png' },
    ])
    rows = await store.listResources(refOf(1), 'inline')
    assert.equal(rows[0]?.filename, '改名.png')
    assert.equal(rows[0]?.contentSha256, hashA)
    await store.upsertResources(refOf(1), [
      { resourceKey: 'remote:r', kind: 'remote', contentSha256: null },
    ])
    assert.equal(
      (await store.listResources(refOf(1), 'remote'))[0]?.contentSha256,
      undefined,
    )

    // 按内容哈希跨邮件反查，按 saved_at 倒序。
    const byHash = await store.listResourcesByContentHash(hashA)
    assert.deepEqual(
      byHash.map((row) => [row.uid, row.resourceKey, row.savedAt]),
      [
        [2, 'inline:pic', 200],
        [1, 'inline:pic', 100],
      ],
    )
    assert.deepEqual(await store.listResourcesByContentHash('0'.repeat(64)), [])

    // 普通附件保存接口写入哈希；再次保存不传哈希时保留原值。
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(3, {
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [attachmentOf({ part: '2' })],
        }),
      ]),
    )
    await store.setAttachmentSaved(refOf(3), '2', '/saved/report.pdf', hashC)
    let attachment = (await store.listResources(refOf(3), 'attachment'))[0]
    assert.equal(attachment?.savedPath, '/saved/report.pdf')
    assert.equal(attachment?.contentSha256, hashC)
    await store.setAttachmentSaved(refOf(3), '2', '/saved/moved.pdf')
    attachment = (await store.listResources(refOf(3), 'attachment'))[0]
    assert.equal(attachment?.savedPath, '/saved/moved.pdf')
    assert.equal(attachment?.contentSha256, hashC)
    assert.equal(
      (await store.listResourcesByContentHash(hashC))[0]?.kind,
      'attachment',
    )

    // 同步刷新附件元数据时保存路径与内容哈希都保留。
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(3, {
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [attachmentOf({ part: '2', filename: '改名.pdf' })],
        }),
      ]),
    )
    attachment = (await store.listResources(refOf(3), 'attachment'))[0]
    assert.equal(attachment?.filename, '改名.pdf')
    assert.equal(attachment?.savedPath, '/saved/moved.pdf')
    assert.equal(attachment?.contentSha256, hashC)

    // 超大附件保存记录同样记录哈希。
    await store.setLargeAttachmentSaved({
      ref: refOf(1),
      itemId: 'big-1',
      filename: '大.zip',
      size: 99,
      savedPath: '/saved/大.zip',
      contentSha256: hashD,
    })
    const largeRow = (await store.listResources(refOf(1), 'large'))[0]
    assert.equal(largeRow?.contentSha256, hashD)
    assert.equal(
      (await store.listResourcesByContentHash(hashD))[0]?.resourceKey,
      'large:big-1',
    )
  })
})

test('migrateMessage：迁移消息与资源归属，保留保存信息并重建 FTS', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    const hashA = 'a'.repeat(64)
    const hashB = 'b'.repeat(64)
    const attachments = [
      attachmentOf({ part: '2', filename: '报告.pdf' }),
      attachmentOf({
        part: '3',
        filename: '内嵌.png',
        contentType: 'image/png',
        size: 128,
        disposition: 'inline',
        isInline: true,
        contentId: '<logo@x>',
      }),
    ]
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(1, {
          subject: '待迁移主题',
          hasAttachment: true,
          attachmentCount: 1,
          attachments,
        }),
        rowOf(2, { subject: '留在收件箱', flags: ['\\Seen'] }),
      ]),
    )
    await store.upsertFolder({
      accountId: 'acc-1',
      name: 'Archive',
      uidValidity: 100,
      uidNext: 20,
      totalCount: 0,
      unreadCount: 0,
    })
    await store.applyFolderSync(
      batchOf('acc-1', 'Archive', [
        rowOf(7, { subject: '被覆盖旧目标', flags: ['\\Seen'] }),
      ]),
    )
    await store.upsertResources(refOf(7, 'acc-1', 'Archive'), [
      {
        resourceKey: 'old:key',
        kind: 'attachment',
        part: '2',
        filename: '旧.pdf',
        savedPath: '/saved/旧.pdf',
        savedAt: 10,
        contentSha256: 'e'.repeat(64),
      },
    ])
    await store.setBodyText(refOf(1), '迁移正文')
    await store.setAttachmentSaved(refOf(1), '2', '/saved/报告.pdf', hashA)
    const attachmentBefore = (await store.listResources(refOf(1), 'attachment'))[0]!
    const inlineRow = (await store.listResources(refOf(1), 'inline'))[0]!
    await store.upsertResources(refOf(1), [
      {
        resourceKey: inlineRow.resourceKey,
        kind: 'inline',
        savedPath: '/saved/内嵌.png',
        savedAt: 50,
        contentSha256: hashA,
        cachePath: 'cache/acc-1/folders/INBOX/bodies/1/resources/inline-x.bin',
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 42,
      },
      {
        resourceKey: 'remote:cached',
        kind: 'remote',
        url: 'https://example.com/r.png',
        cachePath: 'cache/acc-1/folders/INBOX/bodies/1/resources/remote-x.bin',
        cacheState: 'cached',
        uidValidity: 100,
        fetchedAt: 43,
      },
      {
        resourceKey: 'remote:plain',
        kind: 'remote',
        url: 'https://example.com/p.png',
      },
    ])
    await store.setLargeAttachmentSaved({
      ref: refOf(1),
      itemId: 'item-1',
      filename: '大.zip',
      size: 500,
      savedPath: '/saved/大.zip',
      contentSha256: hashB,
    })

    // 软删后迁移：目标行应恢复为有效邮件。
    await store.removeMessages([refOf(1)], 'soft')
    const from = refOf(1)
    const to = { accountId: 'acc-1', folder: 'Archive', uid: 7 }
    await store.migrateMessage(from, to, 200)

    assert.equal(await store.getMessage(from), null)
    assert.equal(await store.getDeletedMessage(from), null)
    const migrated = await store.getMessage(to)
    assert.equal(migrated?.subject, '待迁移主题')
    assert.equal(migrated?.bodyText, '迁移正文')
    assert.equal(migrated?.messageId, '<m1@example.com>')
    assert.equal(migrated?.folder, 'Archive')
    assert.equal(migrated?.uid, 7)
    assert.equal(migrated?.deletedAt, undefined)

    const rows = await store.listResources(to)
    const attachment = rows.find((row) => row.kind === 'attachment')
    assert.equal(attachment?.filename, '报告.pdf')
    assert.equal(attachment?.part, '2')
    assert.equal(attachment?.savedPath, '/saved/报告.pdf')
    assert.equal(attachment?.savedAt, attachmentBefore.savedAt)
    assert.equal(attachment?.contentSha256, hashA)
    const inline = rows.find((row) => row.kind === 'inline')
    assert.equal(inline?.savedPath, '/saved/内嵌.png')
    assert.equal(inline?.savedAt, 50)
    assert.equal(inline?.contentSha256, hashA)
    assert.equal(inline?.cacheState, 'cached')
    assert.equal(inline?.fetchedAt, 42)
    assert.equal(inline?.uidValidity, 200)
    assert.equal(
      inline?.cachePath,
      'cache/acc-1/folders/Archive/bodies/7/resources/inline-x.bin',
    )
    const remoteCached = rows.find((row) => row.resourceKey === 'remote:cached')
    assert.equal(remoteCached?.cacheState, 'cached')
    assert.equal(remoteCached?.uidValidity, 200)
    assert.equal(
      remoteCached?.cachePath,
      'cache/acc-1/folders/Archive/bodies/7/resources/remote-x.bin',
    )
    const remotePlain = rows.find((row) => row.resourceKey === 'remote:plain')
    assert.equal(remotePlain?.uidValidity, undefined)
    assert.equal(remotePlain?.cachePath, undefined)
    const large = rows.find((row) => row.kind === 'large')
    assert.equal(large?.resourceKey, 'large:item-1')
    assert.equal(large?.savedPath, '/saved/大.zip')
    assert.equal(large?.contentSha256, hashB)

    // 目标旧行与其资源被替换清理，新行不残留旧资源键。
    assert.equal(rows.some((row) => row.resourceKey === 'old:key'), false)
    assert.deepEqual(await store.listResourcesBySavedPath('/saved/旧.pdf'), [])
    assert.deepEqual(await store.listResourcesByContentHash('e'.repeat(64)), [])

    // 保存路径与内容哈希反查都指向新位置。
    assert.deepEqual(
      (await store.listResourcesBySavedPath('/saved/内嵌.png')).map((row) => [
        row.folder,
        row.uid,
        row.contentSha256,
      ]),
      [['Archive', 7, hashA]],
    )
    assert.deepEqual(
      (await store.listResourcesByContentHash(hashB)).map((row) => [
        row.folder,
        row.uid,
        row.resourceKey,
      ]),
      [['Archive', 7, 'large:item-1']],
    )
    assert.deepEqual(
      (await store.listResourcesByContentHash(hashA))
        .map((row) => `${row.folder}/${row.uid}/${row.kind}`)
        .sort(),
      ['Archive/7/attachment', 'Archive/7/inline'],
    )

    // FTS 与文件夹计数随迁移更新。
    assert.deepEqual(
      (await store.search({ text: '待迁移主题' })).items.map((item) => [
        item.folder,
        item.uid,
      ]),
      [['Archive', 7]],
    )
    assert.deepEqual((await store.search({ text: '被覆盖旧目标' })).items, [])
    assert.equal((await store.getFolder('acc-1', 'INBOX'))?.totalCount, 1)
    assert.equal((await store.getFolder('acc-1', 'INBOX'))?.unreadCount, 0)
    assert.equal((await store.getFolder('acc-1', 'Archive'))?.totalCount, 1)
    assert.equal((await store.getFolder('acc-1', 'Archive'))?.unreadCount, 1)

    // 相同位置与不存在的源都是无操作。
    await store.migrateMessage(to, to, 200)
    await store.migrateMessage(refOf(99), refOf(98), 200)
    assert.ok(await store.getMessage(to))
  })
})

test('永久删除级联清理资源保存路径与内容哈希', async () => {
  await withStore(async ({ store }) => {
    await store.syncAccounts([accountOf()])
    const hash = 'd'.repeat(64)
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(1, {
          attachments: [attachmentOf()],
          hasAttachment: true,
          attachmentCount: 1,
        }),
      ]),
    )
    const ref = refOf(1)
    await store.setAttachmentSaved(ref, '2', '/saved/report.pdf', hash)
    await store.upsertResources(ref, [
      {
        resourceKey: 'remote:r',
        kind: 'remote',
        url: 'https://example.com/r.png',
        savedPath: '/saved/r.png',
        savedAt: 1,
        contentSha256: 'e'.repeat(64),
      },
    ])
    await store.setLargeAttachmentSaved({
      ref,
      itemId: 'item',
      filename: 'big.zip',
      size: 9,
      savedPath: '/saved/big.zip',
      contentSha256: 'f'.repeat(64),
    })
    assert.equal((await store.listResourcesBySavedPath('/saved/report.pdf')).length, 1)
    assert.equal((await store.listResourcesByContentHash(hash)).length, 1)

    await store.removeMessages([ref], 'expunge')
    assert.equal(await store.getMessage(ref), null)
    assert.deepEqual(await store.listResources(ref), [])
    assert.deepEqual(await store.listResourcesBySavedPath('/saved/report.pdf'), [])
    assert.deepEqual(await store.listResourcesBySavedPath('/saved/r.png'), [])
    assert.deepEqual(await store.listResourcesByContentHash(hash), [])
    assert.deepEqual(await store.listResourcesByContentHash('e'.repeat(64)), [])
    assert.deepEqual(await store.listResourcesByContentHash('f'.repeat(64)), [])
    assert.deepEqual(await store.listLargeAttachmentSaves(ref), [])
  })
})

test('已有 v5 库缺少 content_sha256 列时启动自动补列与索引', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-v5col-'))
  const first = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
  await first.init()
  await first.close()
  const raw = new DatabaseSync(join(dataDir, 'mail.db'))
  raw.exec('DROP INDEX IF EXISTS idx_message_resources_content_sha256')
  raw.exec('ALTER TABLE message_resources DROP COLUMN content_sha256')
  raw.close()

  const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
  await store.init()
  try {
    await seedInbox(store)
    const hash = '1'.repeat(64)
    await store.upsertResources(refOf(1), [
      {
        resourceKey: 'remote:r',
        kind: 'remote',
        url: 'https://example.com/r.png',
        contentSha256: hash,
      },
    ])
    assert.equal((await store.listResourcesByContentHash(hash)).length, 1)
  } finally {
    await store.close()
  }
  const check = new DatabaseSync(join(dataDir, 'mail.db'))
  try {
    const columns = check
      .prepare('PRAGMA table_info(message_resources)')
      .all() as Array<Record<string, unknown>>
    assert.ok(columns.some((column) => column['name'] === 'content_sha256'))
    const indexes = check
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_message_resources_content_sha256'",
      )
      .all()
    assert.equal(indexes.length, 1)
  } finally {
    check.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
