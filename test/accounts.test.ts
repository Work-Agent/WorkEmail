// ─── 账号配置解析测试 ───────────────────────────────────────────────
//
// 覆盖轮询间隔的可选值与回落；旧配置没有 intervalMinutes 时按默认
// 5 分钟处理，不能因为缺字段把账号判为非法。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizePollInterval,
  normalizeSyncConfig,
  parseAccounts,
  pollIntervalOf,
} from '../src/logic/accounts'

const base = {
  id: 'acc-1',
  email: 'me@example.com',
  imap: { host: 'imap.example.com', port: 993, login: 'me@example.com' },
}

test('旧账号只有 maxMessages：字段被忽略，轮询用默认值', () => {
  const [account] = parseAccounts([{ ...base, sync: { maxMessages: 100 } }])
  assert.equal(account?.sync, undefined)
  assert.equal(pollIntervalOf(account!), 5)
})

test('解析合法轮询间隔', () => {
  for (const minutes of [5, 10, 30, 60]) {
    const [account] = parseAccounts([
      { ...base, sync: { intervalMinutes: minutes } },
    ])
    assert.equal(account?.sync?.intervalMinutes, minutes)
    assert.equal(pollIntervalOf(account!), minutes)
  }
})

test('非法轮询间隔数字回落到默认值', () => {
  for (const value of [1, 7, 120, -5]) {
    assert.equal(normalizePollInterval(value), 5)
    const [account] = parseAccounts([
      { ...base, sync: { intervalMinutes: value } },
    ])
    assert.equal(account?.sync?.intervalMinutes, 5)
  }
})

test('非数字轮询间隔被忽略', () => {
  const [account] = parseAccounts([
    { ...base, sync: { intervalMinutes: 'abc' } },
  ])
  assert.equal(account?.sync?.intervalMinutes, undefined)
  assert.equal(pollIntervalOf(account!), 5)
})

test('normalizeSyncConfig 保留其他同步字段，忽略已移除的 maxMessages', () => {
  assert.deepEqual(
    normalizeSyncConfig({ recentDays: 30, intervalMinutes: 30 }),
    { recentDays: 30, intervalMinutes: 30 },
  )
  assert.equal(normalizeSyncConfig({ maxMessages: 1000 }), undefined)
  assert.equal(normalizeSyncConfig(null), undefined)
  assert.equal(normalizeSyncConfig({}), undefined)
})
