// ─── INBOX IDLE 监听测试 ────────────────────────────────────────────
//
// fake 连接只实现 watcher 用到的 connect/mailboxOpen/close 与事件。
// 覆盖：EXISTS 增长触发、防抖合并、断线重连补偿、stop 清理。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { ImapFlow } from 'imapflow'
import type { MailAccount } from '../src/shared/types'
import { IdleWatcher } from '../src/logic/sync/idle-watcher'

class FakeIdleClient extends EventEmitter {
  readonly capabilities = new Map<string, boolean>([['IDLE', true]])
  connected = false
  closed = false
  openedFolder = ''
  /** EXAMINE 返回的初始邮件数。 */
  exists = 5
  failConnect = false

  async connect(): Promise<void> {
    if (this.failConnect) throw new Error('认证失败')
    this.connected = true
  }

  async mailboxOpen(path: string): Promise<void> {
    this.openedFolder = path
    this.emit('mailboxOpen', { path, exists: this.exists })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit('close')
  }
}

function accountOf(): MailAccount {
  return {
    id: 'acc-1',
    label: '测试邮箱',
    email: 'me@example.com',
    imap: {
      host: 'imap.example.com',
      port: 993,
      secure: true,
      starttls: false,
      login: 'me@example.com',
    },
    enabled: true,
  }
}

/** 让 connect/mailboxOpen 的微任务跑完。 */
function tick(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('IDLE 监听在 INBOX 邮件数增长时触发一次回调', async (t) => {
  const client = new FakeIdleClient()
  const calls: string[] = []
  const watcher = new IdleWatcher({
    account: accountOf(),
    password: 'secret',
    onNewMail: (accountId) => calls.push(accountId),
    createClient: () => client as unknown as ImapFlow,
    debounceMs: 5,
  })
  t.after(() => watcher.stop())

  watcher.start()
  await tick()
  assert.equal(client.connected, true)
  assert.equal(client.openedFolder, 'INBOX')
  assert.equal(calls.length, 0)

  // 数量没变：不触发。
  client.emit('exists', { path: 'INBOX', count: 5 })
  await tick(15)
  assert.equal(calls.length, 0)

  // 同一批到达的多次增长合并成一次回调。
  client.emit('exists', { path: 'INBOX', count: 6 })
  client.emit('exists', { path: 'INBOX', count: 7 })
  await tick(20)
  assert.deepEqual(calls, ['acc-1'])
})

test('IDLE 监听忽略非 INBOX 的数量变化', async (t) => {
  const client = new FakeIdleClient()
  const calls: string[] = []
  const watcher = new IdleWatcher({
    account: accountOf(),
    password: 'secret',
    onNewMail: (accountId) => calls.push(accountId),
    createClient: () => client as unknown as ImapFlow,
    debounceMs: 5,
  })
  t.after(() => watcher.stop())

  watcher.start()
  await tick()
  client.emit('exists', { path: '已发送', count: 99 })
  await tick(20)
  assert.equal(calls.length, 0)
})

test('IDLE 监听断线后重连，并补报断线期间到达的邮件', async (t) => {
  const first = new FakeIdleClient()
  const second = new FakeIdleClient()
  second.exists = 9
  const clients = [first, second]
  const calls: string[] = []
  const logs: string[] = []
  let created = 0
  const watcher = new IdleWatcher({
    account: accountOf(),
    password: 'secret',
    onNewMail: (accountId) => calls.push(accountId),
    log: (message) => logs.push(message),
    createClient: () => {
      const client = clients[created]
      created += 1
      return client as unknown as ImapFlow
    },
    debounceMs: 5,
    reconnectMinMs: 5,
    reconnectMaxMs: 20,
  })
  t.after(() => watcher.stop())

  watcher.start()
  await tick()
  assert.equal(created, 1)

  // 模拟服务器断开；重连后的 EXAMINE 发现 9 封（断线前 5 封）。
  first.close()
  await tick(40)
  assert.equal(created, 2)
  assert.equal(second.openedFolder, 'INBOX')
  assert.deepEqual(calls, ['acc-1'])
  // 断开时留下可定位原因的日志；fake 连接没有 stats/BYE 也要能降级记录。
  assert.ok(logs.some((line) => line.includes('INBOX 监听连接已关闭')))
  assert.ok(logs.some((line) => line.includes('准备重连')))
})

test('stop 后不再触发回调或重连', async (t) => {
  const client = new FakeIdleClient()
  const calls: string[] = []
  let created = 0
  const watcher = new IdleWatcher({
    account: accountOf(),
    password: 'secret',
    onNewMail: (accountId) => calls.push(accountId),
    createClient: () => {
      created += 1
      return client as unknown as ImapFlow
    },
    debounceMs: 5,
    reconnectMinMs: 5,
  })
  t.after(() => watcher.stop())

  watcher.start()
  await tick()
  watcher.stop()
  client.emit('exists', { path: 'INBOX', count: 10 })
  await tick(30)
  assert.equal(calls.length, 0)
  assert.equal(created, 1)
})
