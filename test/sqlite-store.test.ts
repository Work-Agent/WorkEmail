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
      schema: 2,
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

test('v3 库升级到 v4 只新增超大附件表，保留附件路径与搜索', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-sqlite-v4-'))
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
    await store.setBodyText(refOf(1), '升级前的正文')
    await store.applyFolderSync(
      batchOf('acc-1', 'INBOX', [
        rowOf(2, {
          hasAttachment: true,
          attachmentCount: 1,
          attachments: [
            attachmentOf({ part: '2', filename: '升级附件.pdf' }),
          ],
        }),
      ]),
    )
    await store.setAttachmentSaved(refOf(2), '2', '/downloads/升级附件.pdf')
    await store.close()

    // 模拟 v3 库：没有超大附件保存表，版本号回退。
    const raw = new DatabaseSync(join(dataDir, 'mail.db'))
    raw.exec('DROP TABLE large_attachment_saves')
    raw.exec('PRAGMA user_version = 3')
    raw.close()

    store = await open()
    assert.ok((await readdir(dataDir)).includes('mail.db.bak-3'))
    // v3 → v4 不重建 FTS：原有搜索与附件保存路径都保留。
    assert.deepEqual(await searchUids(store, '升级前的正文'), [1])
    assert.deepEqual(await searchUids(store, '升级附件'), [2])
    assert.equal(
      (await store.listAttachments(refOf(2)))[0]?.savedPath,
      '/downloads/升级附件.pdf',
    )
    await store.setLargeAttachmentSaved({
      ref: refOf(2),
      itemId: 'item-v4',
      filename: '升级附件.pdf',
      size: 2048,
      savedPath: '/downloads/升级附件.pdf',
    })
    const rows = await store.listLargeAttachmentSaves(refOf(2))
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.itemId, 'item-v4')
    await store.close()
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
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
