// ─── 旧缓存正文回填测试 ─────────────────────────────────────────────

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { backfillLegacyBodyText } from '../src/logic/body-backfill'
import { MemoryStore } from './memory-store'
import { summaryOf } from './fixtures'

test('旧缓存回填：HTML-only 邮件从 cache 生成正文，不访问 IMAP', async () => {
  const store = new MemoryStore()
  await store.upsertMessages([
    summaryOf({ uid: 1, bodyCached: true, bodyText: '' }),
    summaryOf({ uid: 2, bodyCached: true, bodyText: '已有正文' }),
    summaryOf({ uid: 3, bodyCached: false, bodyText: '' }),
  ])
  await store.write(
    { accountId: 'acc-1', folder: 'INBOX', uid: 1 },
    {
      schema: 2,
      uidValidity: 100,
      text: '',
      html: '<p>旧的 HTML 正文</p>',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: 1,
    },
  )
  const logs: string[] = []
  await backfillLegacyBodyText(store, store, (message) => logs.push(message))

  const row = await store.messageOf('acc-1', 'INBOX', 1)
  assert.ok(row?.bodyText?.includes('旧的 HTML 正文'))
  assert.ok(row?.snippet)
  // 已有正文与未缓存正文的行都不动。
  assert.equal(
    (await store.messageOf('acc-1', 'INBOX', 2))?.bodyText,
    '已有正文',
  )
  assert.equal((await store.messageOf('acc-1', 'INBOX', 3))?.bodyText, '')
  assert.ok(logs.some((line) => line.includes('回填完成')))
})

test('缓存缺失或 HTML 无文本时保留空正文，不反复重试', async () => {
  const store = new MemoryStore()
  await store.upsertMessages([
    summaryOf({ uid: 1, bodyCached: true, bodyText: '' }),
    summaryOf({ uid: 2, bodyCached: true, bodyText: '' }),
  ])
  // uid 1 没有 cache 文件；uid 2 的 HTML 清洗后没有可读文本。
  await store.write(
    { accountId: 'acc-1', folder: 'INBOX', uid: 2 },
    {
      schema: 2,
      uidValidity: 100,
      text: '',
      html: '<p></p>',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: 1,
    },
  )
  await backfillLegacyBodyText(store, store)
  assert.equal((await store.messageOf('acc-1', 'INBOX', 1))?.bodyText, '')
  assert.equal((await store.messageOf('acc-1', 'INBOX', 2))?.bodyText, '')
})
