// ─── 账号配置解析测试 ───────────────────────────────────────────────
//
// 覆盖轮询间隔的可选值与回落、0（永不轮询）与 IDLE 开关；旧配置没有
// intervalMinutes 时按默认 5 分钟处理，不能因为缺字段把账号判为非法。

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

test('永不轮询：0 被保留，null / 空值不能被误判为 0', () => {
  const [account] = parseAccounts([{ ...base, sync: { intervalMinutes: 0 } }])
  assert.equal(account?.sync?.intervalMinutes, 0)
  assert.equal(pollIntervalOf(account!), 0)

  // Number(null) === 0，未配置或空值必须回落到默认值。
  assert.equal(normalizePollInterval(null), 5)
  assert.equal(normalizePollInterval(undefined), 5)
  assert.equal(normalizePollInterval(''), 5)
  assert.equal(normalizePollInterval(0), 0)
})

test('IDLE 开关：缺省开启，只有显式 false 才持久化', () => {
  assert.deepEqual(normalizeSyncConfig({ idle: false }), { idle: false })
  // 开启等同缺省行为，不写冗余字段。
  assert.equal(normalizeSyncConfig({ idle: true }), undefined)

  const [on] = parseAccounts([{ ...base, sync: { intervalMinutes: 10 } }])
  assert.equal(on?.sync?.idle, undefined)
  const [off] = parseAccounts([
    { ...base, sync: { intervalMinutes: 10, idle: false } },
  ])
  assert.equal(off?.sync?.idle, false)
})

test('normalizeSyncConfig 忽略已移除的 recentDays 与 maxMessages', () => {
  assert.deepEqual(
    normalizeSyncConfig({ recentDays: 30, intervalMinutes: 30 }),
    { intervalMinutes: 30 },
  )
  assert.equal(normalizeSyncConfig({ recentDays: 30 }), undefined)
  assert.equal(normalizeSyncConfig({ maxMessages: 1000 }), undefined)
  assert.equal(normalizeSyncConfig(null), undefined)
  assert.equal(normalizeSyncConfig({}), undefined)
})
