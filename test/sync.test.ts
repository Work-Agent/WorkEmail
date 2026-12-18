// ─── 文件夹同步测试 ─────────────────────────────────────────────────
//
// 覆盖首次同步、增量新增、其他客户端删除（UID 消失）与 UIDVALIDITY
// 重建。fake 客户端只实现 syncFolder 用到的 mailbox/fetch。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ImapConnection } from '../src/logic/sync/connection'
import {
  FIRST_SYNC_WINDOW,
  backfillFolder,
  syncFolder,
} from '../src/logic/sync/sync'
import { MemoryStore } from './memory-store'
import { summaryOf } from './fixtures'
import { FakeClient, FakeConnection, fakeMessage } from './fake-imap'

async function run(
  client: FakeClient,
  store: MemoryStore,
  options?: Parameters<typeof syncFolder>[4],
): Promise<Awaited<ReturnType<typeof syncFolder>>> {
  const connection = new FakeConnection(client)
  return syncFolder(
    connection as unknown as ImapConnection,
    store,
    'acc-1',
    'INBOX',
    options,
  )
}

test('syncFolder 首次同步写入最近邮件，不重复拉取', async () => {
  const store = new MemoryStore()
  const client = new FakeClient(100, [fakeMessage(1), fakeMessage(2), fakeMessage(3)])

  const first = await run(client, store)
  assert.equal(first.rebuilt, false)
  assert.equal(first.added, 3)
  assert.deepEqual(first.refs.map((ref) => ref.uid), [1, 2, 3])

  // 服务器没有变化：只做 UID 核对，不再 FETCH envelope。
  client.fetchRanges.length = 0
  const second = await run(client, store)
  assert.equal(second.added, 0)
  assert.deepEqual(second.refs, [])
  assert.deepEqual(client.fetchRanges, ['1,2,3'])
})

test('syncFolder 清理服务器已删除的 UID 与正文缓存', async () => {
  const store = new MemoryStore()
  const client = new FakeClient(100, [fakeMessage(1), fakeMessage(2), fakeMessage(3)])
  await run(client, store)
  await store.write(
    { accountId: 'acc-1', folder: 'INBOX', uid: 2 },
    {
      schema: 3,
      uidValidity: 100,
      text: '旧正文',
      html: '<p>旧正文</p>',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: Date.now(),
    },
  )

  // 其他客户端删除 UID 2；UIDNEXT 不变（删除不会回退）。
  client.setMessages(100, [fakeMessage(1), fakeMessage(3)])
  const result = await run(client, store)

  assert.equal(result.added, 0)
  assert.equal(result.total, 2)
  assert.deepEqual(
    (await store.listMessages('acc-1', 'INBOX')).map((row) => row.uid),
    [1, 3],
  )
  assert.equal(await store.readBody('acc-1', 'INBOX', 2, 100), null)
})

test('syncFolder 在 UIDVALIDITY 变化时重建文件夹', async () => {
  const store = new MemoryStore()
  const client = new FakeClient(100, [fakeMessage(1), fakeMessage(2)])
  await run(client, store)

  client.setMessages(200, [fakeMessage(1, '重建后的邮件'), fakeMessage(2, '新邮件')])
  const result = await run(client, store)

  assert.equal(result.rebuilt, true)
  assert.equal(result.added, 2)
  const rows = await store.listMessages('acc-1', 'INBOX')
  assert.deepEqual(
    rows.map((row) => row.uid),
    [1, 2],
  )
  assert.equal(rows[0]?.subject, '重建后的邮件')
  assert.equal(rows[0]?.uidValidity, 200)
})

test('syncFolder 合并新增与消失，refs 只含真正新增', async () => {
  const store = new MemoryStore()
  const client = new FakeClient(100, [fakeMessage(1), fakeMessage(2)])
  await run(client, store)

  // UID 2 被删除，同时 UID 3 到达。
  client.setMessages(100, [fakeMessage(1), fakeMessage(3)])
  const result = await run(client, store)

  assert.equal(result.added, 1)
  assert.deepEqual(result.refs.map((ref) => ref.uid), [3])
  assert.deepEqual(
    (await store.listMessages('acc-1', 'INBOX')).map((row) => row.uid),
    [1, 3],
  )
})

test('syncFolder 在游标超前时补拉缺失的新邮件', async () => {
  const store = new MemoryStore()
  const client = new FakeClient(100, [fakeMessage(1), fakeMessage(2)])
  await run(client, store)

  // 模拟 STATUS 刷新把服务器当前 UIDNEXT 写进游标：本地只到 UID 2，
  // 游标却已经是 4，下一次同步不能因此提前返回。
  await store.upsertFolder({
    accountId: 'acc-1',
    name: 'INBOX',
    uidValidity: 100,
    uidNext: 4,
    totalCount: 3,
    unreadCount: 1,
  })
  client.setMessages(100, [fakeMessage(1), fakeMessage(2), fakeMessage(3)])
  client.fetchRanges.length = 0
  client.fetchModes.length = 0

  const result = await run(client, store)
  // 补拉用 SEARCH ALL 的 UID 窗口（这里 3 封都会返回），但 added 只统计
  // 真正新增的 UID 3，不能把窗口里已有的两封也算成新增。
  assert.equal(result.added, 1)
  assert.deepEqual(result.refs.map((ref) => ref.uid), [3])
  assert.ok(client.fetchModes.includes('uid'))

  // 游标追平后恢复正常早退，只做 UID 核对。
  client.fetchRanges.length = 0
  await run(client, store)
  assert.deepEqual(client.fetchRanges, ['1,2,3'])
})

test('syncFolder 首次只取最近 50 封标题，之后不再向前补拉', async () => {
  const store = new MemoryStore()
  const messages = Array.from({ length: 120 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)

  const first = await run(client, store)
  assert.equal(first.firstSync, true)
  assert.equal(first.added, FIRST_SYNC_WINDOW)
  assert.deepEqual(
    first.refs.map((ref) => ref.uid),
    Array.from({ length: FIRST_SYNC_WINDOW }, (_, index) => index + 71),
  )
  // 首次同步只拉标题；正文由用户手动同步或打开邮件时获取。

  // MemoryStore.listMessages 不保证顺序，按 UID 排序后再看窗口起点。
  const rows = (await store.listMessages('acc-1', 'INBOX')).sort(
    (left, right) => left.uid - right.uid,
  )
  assert.equal(rows.length, 50)
  assert.equal(rows[0]?.uid, 71)

  // 窗口固定 50；更早的历史交给 backfillFolder，增量同步不补拉。
  client.fetchRanges.length = 0
  const second = await run(client, store)
  assert.equal(second.firstSync, false)
  assert.equal(second.added, 0)
  assert.deepEqual(client.fetchRanges, [
    Array.from({ length: 50 }, (_, index) => index + 71).join(','),
  ])
})

test('backfillFolder 每批 50 封向前推进，不碰游标也不复活软删行', async () => {
  const store = new MemoryStore()
  const messages = Array.from({ length: 120 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)
  await run(client, store)

  // 本地已有一封软删的历史邮件：回填必须跳过，不能覆盖回来。
  await store.upsertMessages([
    summaryOf({ uid: 60, deletedAt: 1, bodyCached: true, bodyText: '旧正文' }),
  ])
  const cursorBefore = (await store.getFolder('acc-1', 'INBOX'))?.uidNext
  const connection = new FakeConnection(client)
  const backfill = (beforeUid: number): ReturnType<typeof backfillFolder> =>
    backfillFolder(
      connection as unknown as ImapConnection,
      store,
      'acc-1',
      'INBOX',
      beforeUid,
      { batchSize: 50 },
    )

  const first = await backfill(71)
  assert.deepEqual(first, { fetched: 49, nextBeforeUid: 20 })
  const second = await backfill(20)
  assert.deepEqual(second, { fetched: 19, nextBeforeUid: null })
  // 已经到最早一封：不再发 SEARCH。
  assert.deepEqual(await backfill(1), { fetched: 0, nextBeforeUid: null })

  // 回填不推进 folders 游标；软删行原样保留。
  assert.equal(
    (await store.getFolder('acc-1', 'INBOX'))?.uidNext,
    cursorBefore,
  )
  assert.equal(
    (
      await store.getDeletedMessage({
        accountId: 'acc-1',
        folder: 'INBOX',
        uid: 60,
      })
    )?.bodyText,
    '旧正文',
  )
  // 120 封里 1 封是本地软删行，有效行 118 封。
  assert.equal((await store.listMessages('acc-1', 'INBOX')).length, 118)
})

test('syncFolder 用 STATUS 的 UIDNEXT，不依赖 SELECT 快照', async () => {
  const store = new MemoryStore()
  // 先填满同步窗口，后续新增才走增量而不是窗口补拉。
  const messages = Array.from({ length: 60 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)
  await run(client, store)

  // 连接复用：mailbox 仍是上次 EXAMINE 的快照（uidNext 停在 61）。
  // 新邮件 UID 61 到达后服务器 UIDNEXT 已是 62，只有 STATUS 能拿到。
  client.messages.set(61, fakeMessage(61))
  client.serverUidNext = 62

  const result = await run(client, store)
  assert.equal(result.added, 1)
  assert.deepEqual(result.refs.map((ref) => ref.uid), [61])
})

test('syncFolder 在计数增加但 UIDNEXT 滞后时仍拉取新邮件', async () => {
  const store = new MemoryStore()
  const messages = Array.from({ length: 60 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)
  await run(client, store)

  // 模拟阿里企业邮：新邮件 UID 61 已计入 messages=61，但 STATUS 的
  // UIDNEXT 仍停在旧值 61。不能因此早退只校准计数，必须补拉 UID 61。
  client.messages.set(61, fakeMessage(61))
  client.serverCounts = { messages: 61, unseen: 60 }
  client.serverUidNext = 61
  client.fetchRanges.length = 0

  const result = await run(client, store)
  assert.equal(result.added, 1)
  assert.deepEqual(result.refs.map((ref) => ref.uid), [61])
  assert.ok(
    (await store.listMessages('acc-1', 'INBOX')).some((row) => row.uid === 61),
  )
  assert.equal((await store.getFolder('acc-1', 'INBOX'))?.totalCount, 61)

  // 服务器 UIDNEXT 恢复后正常推进游标，不重复计为新增。
  client.serverUidNext = 62
  const next = await run(client, store)
  assert.equal(next.added, 0)
  assert.deepEqual(next.refs, [])
  assert.equal((await store.getFolder('acc-1', 'INBOX'))?.uidNext, 62)
})

test('syncFolder 在 UID 稀疏时仍能拉到最近 N 封', async () => {
  const store = new MemoryStore()
  // 草稿箱常见情况：UIDNEXT=604，实际只有 4 封旧草稿（UID 很小）。
  // 按 uidNext - 窗口倒推会从 554 开始，一封都命中不了。
  const client = new FakeClient(100, [
    fakeMessage(7),
    fakeMessage(12),
    fakeMessage(40),
    fakeMessage(100),
  ])
  client.mailbox.exists = 4
  client.mailbox.uidNext = 604

  const result = await run(client, store)
  assert.equal(result.refs.length, 4)
  assert.deepEqual(
    (await store.listMessages('acc-1', 'INBOX'))
      .map((row) => row.uid)
      .sort((left, right) => left - right),
    [7, 12, 40, 100],
  )
  // 首次同步用 SEARCH ALL 的 UID 窗口，而不是按 uidNext 倒推。
  assert.equal(client.fetchModes[0], 'uid')
  assert.equal(client.fetchRanges[0], '7:*')
})

test('syncFolder 在 EXAMINE 缺失 UIDNEXT 时用 STATUS 补查', async () => {
  const store = new MemoryStore()
  const messages = Array.from({ length: 60 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)
  // 189 邮箱：EXAMINE 不返回 UIDNEXT，但 STATUS 可以补到。
  client.mailbox.uidNext = 0
  client.serverUidNext = 61

  const first = await run(client, store)
  assert.deepEqual(
    first.refs.map((ref) => ref.uid),
    Array.from({ length: 50 }, (_, index) => index + 11),
  )
  assert.equal(first.uidNext, 61)

  // 新邮件到达，EXAMINE 仍未返回 UIDNEXT；STATUS 给了新的游标。
  client.setMessages(100, [...messages, fakeMessage(61)])
  client.mailbox.uidNext = 0
  client.serverUidNext = 62
  client.fetchRanges.length = 0
  const second = await run(client, store)
  assert.deepEqual(second.refs.map((ref) => ref.uid), [61])
  // 上界用 UIDNEXT - 1，不能写 `61:*`：越界范围在部分服务器上会回卷。
  assert.ok(client.fetchRanges.includes('61:61'))
})

test('syncFolder 在 UIDNEXT 与最大 UID 之间有空洞时不回卷重复拉取', async () => {
  const store = new MemoryStore()
  const messages = Array.from({ length: 60 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)
  await run(client, store)

  // 最后一封已被删除：UIDNEXT 仍是 62，服务器最大 UID 只有 60。
  // 若按 `61:*` 拉取，部分服务器会回卷到最后一封 UID 60；旧实现会把
  // 这封已存在的邮件计入 added，页面每次同步都误报“新增 1 封”。
  client.serverUidNext = 62
  client.fetchRanges.length = 0
  const result = await run(client, store)

  assert.equal(result.added, 0)
  assert.deepEqual(result.refs, [])
  assert.ok(client.fetchRanges.includes('61:61'))
  assert.ok(!client.fetchRanges.includes('61:*'))
})

test('syncFolder 在 UIDNEXT 完全不可用时对比 SEARCH ALL 同步新增', async () => {
  const store = new MemoryStore()
  const messages = Array.from({ length: 60 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)
  // EXAMINE 与 STATUS 都不返回 UIDNEXT。
  client.mailbox.uidNext = 0
  client.serverUidNext = null

  const first = await run(client, store)
  assert.equal(first.refs.length, 50)
  assert.equal(first.refs[0]?.uid, 11)

  // 本地窗口已满，仍能通过 SEARCH ALL 发现新增，且不把窗口外旧邮件拉回来。
  client.setMessages(100, [...messages, fakeMessage(61)])
  client.mailbox.uidNext = 0
  const second = await run(client, store)
  assert.deepEqual(second.refs.map((ref) => ref.uid), [61])
  assert.equal(second.added, 1)

  // 没有新邮件时只做 UID 核对，不再拉摘要（本地现有 11..61）。
  client.fetchRanges.length = 0
  const third = await run(client, store)
  assert.equal(third.added, 0)
  assert.deepEqual(client.fetchRanges, [
    Array.from({ length: 51 }, (_, index) => index + 11).join(','),
  ])

  // UIDNEXT 不可用时无法判断新增，不允许早退：每次都要 SEARCH ALL 对比。
  client.searchCalls = 0
  await run(client, store)
  assert.ok(client.searchCalls > 0)
})

test('syncFolder 用服务器 STATUS 校准文件夹计数', async () => {
  const store = new MemoryStore()
  const client = new FakeClient(100, [fakeMessage(1), fakeMessage(2), fakeMessage(3)])
  // 本地只同步窗口内的 3 封，服务器全量未读是 700。
  client.serverCounts = { messages: 716, unseen: 700 }

  await run(client, store)
  const folder = await store.getFolder('acc-1', 'INBOX')
  assert.equal(folder?.totalCount, 716)
  assert.equal(folder?.unreadCount, 700)

  // 无新增时也要校准（早退路径），否则侧栏计数会停在旧值。
  client.serverCounts = { messages: 717, unseen: 701 }
  await run(client, store)
  const refreshed = await store.getFolder('acc-1', 'INBOX')
  assert.equal(refreshed?.totalCount, 717)
  assert.equal(refreshed?.unreadCount, 701)
})

test('syncFolder 清理服务器已消失的软删行', async () => {
  const store = new MemoryStore()
  const client = new FakeClient(100, [fakeMessage(1), fakeMessage(2)])
  await run(client, store)

  // 模拟删除失败：本地保留软删标记，服务器仍有一封。
  await store.removeMessages(
    [{ accountId: 'acc-1', folder: 'INBOX', uid: 2 }],
    'soft',
  )
  const kept = await run(client, store)
  assert.equal(kept.added, 0)
  assert.deepEqual(
    (await store.listDeletedRefs('acc-1', 'INBOX')).map((ref) => ref.uid),
    [2],
  )

  // 服务器随后删除 UID 2：软删行必须硬删，不残留。
  client.setMessages(100, [fakeMessage(1)])
  await run(client, store)
  assert.deepEqual(await store.listDeletedRefs('acc-1', 'INBOX'), [])
  assert.equal(await store.getDeletedMessage({
    accountId: 'acc-1',
    folder: 'INBOX',
    uid: 2,
  }), null)
})
