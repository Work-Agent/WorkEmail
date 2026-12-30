import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { PluginResourceGroup, ResourceNode } from '@work-studio/sdk'
import type { MailEngine } from '../src/logic/engine'
import {
  createEmailResourceGroup,
  emailResourceDefinition,
} from '../src/logic/list'
import { messageRef } from '../src/logic/ref'
import type { MailSummary, MessageRow } from '../src/logic/store/store'
import { accountOf, summaryOf } from './fixtures'

function engineOf(options: {
  accounts?: ReturnType<typeof accountOf>[]
  messages?: Map<string, MessageRow[]>
  errors?: Set<string>
  logs?: string[]
  ready?: () => Promise<void>
  /** 覆盖服务器 STATUS 计数，用于验证“本地只加载一部分”的显示。 */
  counts?: { total: number; unread: number }
}): MailEngine {
  const accounts = options.accounts ?? []
  const rowsOf = (accountId: string): MessageRow[] =>
    options.messages?.get(accountId) ?? []
  return {
    ready: options.ready ?? (async () => undefined),
    enabledAccounts: () => accounts,
    store: {
      listFolder: async (accountId: string, folder: string) => {
        if (options.errors?.has(accountId)) throw new Error('读取失败')
        return {
          items: [...rowsOf(accountId)]
            .sort((a, b) => b.date - a.date || b.uid - a.uid)
            .map((row) => summaryOfRow(row, folder)),
        }
      },
      getFolder: async (accountId: string, folder: string) => {
        if (options.errors?.has(accountId)) throw new Error('读取失败')
        const rows = rowsOf(accountId)
        return {
          accountId,
          name: folder,
          uidValidity: 100,
          uidNext: 100,
          lastSyncAt: 1,
          totalCount: options.counts?.total ?? rows.length,
          unreadCount:
            options.counts?.unread ??
            rows.filter((row) => row.unread).length,
        }
      },
    },
    log: (message: string) => options.logs?.push(message),
  } as unknown as MailEngine
}

function summaryOfRow(row: MessageRow, folder: string): MailSummary {
  return {
    ref: messageRef(row.accountId, folder, row.uid),
    accountId: row.accountId,
    folder,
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

function providerOf(
  group: PluginResourceGroup,
): (context: never) => Promise<ResourceNode[]> | ResourceNode[] {
  if (group.source.type !== 'custom') throw new Error('应为 custom source')
  return group.source.provider
}

test('定义：资源组 id、document 类型、订阅邮件与列表变更事件', () => {
  assert.equal(emailResourceDefinition.id, 'email')
  assert.equal(emailResourceDefinition.itemType, 'document')
  assert.equal(emailResourceDefinition.section, 'resources')
  assert.equal(emailResourceDefinition.sourceScope, 'workspace')
  assert.equal(emailResourceDefinition.actions[0]?.action, 'open')
  assert.deepEqual(emailResourceDefinition.deps, [
    { domain: 'email', resource: 'events', event: 'mail:new' },
    { domain: 'email', resource: 'events', event: 'mail:changed' },
  ])
})

test('无账号返回空树，并等待引擎 ready', async () => {
  let ready = false
  const provider = providerOf(
    createEmailResourceGroup(() =>
      engineOf({
        ready: async () => {
          ready = true
        },
      }),
    ),
  )
  const roots = await provider({} as never)
  assert.equal(ready, true)
  assert.deepEqual(roots, [])
})

test('每个账号一个收件箱根节点：未读计数、排序、meta.ref', async () => {
  const account = accountOf({ label: '工作' })
  const unread: MessageRow = summaryOf({
    uid: 1,
    subject: '未读邮件',
    date: 1000,
    flags: [],
    hasAttachment: true,
  })
  const read: MessageRow = summaryOf({
    uid: 2,
    subject: '',
    date: 2000,
    flags: ['\\Seen'],
  })
  const provider = providerOf(
    createEmailResourceGroup(() =>
      engineOf({
        accounts: [account],
        messages: new Map([['acc-1', [unread, read]]]),
      }),
    ),
  )
  const roots = await provider({} as never)
  assert.equal(roots.length, 1)
  const root = roots[0]!
  assert.equal(root.key, 'account:acc-1')
  assert.equal(root.type, 'dir')
  assert.equal(root.title, '工作 · 收件箱')
  assert.equal(root.subtitle, 'me@example.com')
  assert.equal(root.badge, '1/2')
  assert.equal(root.meta?.['pluginId'], 'email')
  assert.deepEqual(
    root.children?.map((item) => item.title),
    ['(无主题)', '未读邮件'],
  )
  const first = root.children?.[1]
  assert.ok(first)
  assert.equal(first.type, 'item')
  assert.equal(first.badge, '未读')
  assert.deepEqual(first.actions, ['open'])
  assert.equal(first.meta?.['ref'], messageRef('acc-1', 'INBOX', 1))
  assert.equal(first.meta?.['type'], 'email')
  assert.equal(first.meta?.['unread'], true)
  assert.equal(first.meta?.['hasAttachment'], true)
  assert.equal(root.children?.[0]?.badge, undefined)
})

test('总数取服务器 STATUS：本地只加载一部分也显示未读/总数', async () => {
  const provider = providerOf(
    createEmailResourceGroup(() =>
      engineOf({
        accounts: [accountOf()],
        messages: new Map([['acc-1', [summaryOf({ flags: [] })]]]),
        counts: { total: 1607, unread: 696 },
      }),
    ),
  )
  const roots = await provider({} as never)
  assert.equal(roots[0]?.badge, '696/1607')
})

test('空收件箱保留账号节点，但节点不可点击', async () => {
  const provider = providerOf(
    createEmailResourceGroup(() => engineOf({ accounts: [accountOf()] })),
  )
  const roots = await provider({} as never)
  assert.equal(roots.length, 1)
  assert.equal(roots[0]?.badge, '0 封')
  assert.equal(roots[0]?.children, undefined)
  assert.equal(roots[0]?.state?.disabled, true)
})

test('单个账号读取失败不影响其他账号，并记录日志', async () => {
  const logs: string[] = []
  const provider = providerOf(
    createEmailResourceGroup(() =>
      engineOf({
        accounts: [accountOf({ id: 'bad', label: '坏账号' }), accountOf()],
        messages: new Map([['acc-1', [summaryOf()]]]),
        errors: new Set(['bad']),
        logs,
      }),
    ),
  )
  const roots = await provider({} as never)
  assert.equal(roots.length, 1)
  assert.equal(roots[0]?.key, 'account:acc-1')
  assert.equal(logs.length, 1)
  assert.ok(logs[0]?.includes('坏账号'))
})
