import { test } from 'node:test'
import assert from 'node:assert/strict'
import { testAccountConnections } from '../src/logic/account-test'
import type { MailAccount } from '../src/shared/types'
import { accountOf } from './fixtures'

const SMTP = {
  host: 'smtp.example.com',
  port: 465,
  secure: true,
  starttls: false,
  login: 'me@example.com',
}

function withSmtp(overrides: Partial<MailAccount> = {}): MailAccount {
  return accountOf({ smtp: SMTP, ...overrides })
}

test('IMAP 与 SMTP 都成功时 ok 为 true', async () => {
  const result = await testAccountConnections(
    withSmtp(),
    { imap: 'imap-secret', smtp: 'smtp-secret' },
    { probeImap: async () => {}, probeSmtp: async () => {} },
  )
  assert.deepEqual(result, {
    ok: true,
    imap: { status: 'ok' },
    smtp: { status: 'ok' },
  })
})

test('SMTP 失败时附带原始错误与排查建议，IMAP 结果不受影响', async () => {
  const result = await testAccountConnections(
    withSmtp(),
    { imap: 'imap-secret', smtp: 'smtp-secret' },
    {
      probeImap: async () => {},
      probeSmtp: async () => {
        const error = new Error('Connection timeout') as Error & {
          code?: string
          timeoutType?: string
        }
        error.code = 'ETIMEDOUT'
        error.timeoutType = 'CONNECT_TIMEOUT'
        throw error
      },
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.imap.status, 'ok')
  assert.equal(result.smtp.status, 'failed')
  assert.equal(result.smtp.message, 'Connection timeout')
  assert.ok(
    result.smtp.hints?.some((hint) => hint.includes('smtp.example.com:465')),
  )
})

test('认证失败错误里的密码会被抹掉', async () => {
  const result = await testAccountConnections(
    withSmtp(),
    { imap: 'imap-secret', smtp: 'smtp-secret' },
    {
      probeImap: async () => {},
      probeSmtp: async () => {
        throw new Error('535 auth failed for smtp-secret')
      },
    },
  )
  assert.equal(result.smtp.status, 'failed')
  assert.ok(!(result.smtp.message ?? '').includes('smtp-secret'))
  assert.ok(result.smtp.hints?.some((hint) => hint.includes('授权码')))
})

test('未配置或关闭 SMTP 时跳过发信测试且不影响整体 ok', async () => {
  const noSmtp = await testAccountConnections(
    accountOf(),
    { imap: 'imap-secret', smtp: 'imap-secret' },
    {
      probeImap: async () => {},
      probeSmtp: async () => {
        throw new Error('不应调用')
      },
    },
  )
  assert.equal(noSmtp.ok, true)
  assert.equal(noSmtp.smtp.status, 'skipped')
  assert.match(noSmtp.smtp.message ?? '', /未配置 SMTP/)

  const disabled = await testAccountConnections(
    withSmtp({ smtp: { ...SMTP, enabled: false } }),
    { imap: 'imap-secret', smtp: 'smtp-secret' },
    {
      probeImap: async () => {},
      probeSmtp: async () => {
        throw new Error('不应调用')
      },
    },
  )
  assert.equal(disabled.ok, true)
  assert.equal(disabled.smtp.status, 'skipped')
  assert.match(disabled.smtp.message ?? '', /已关闭/)
})

test('IMAP 失败时同样给出错误与建议，且整体 ok 为 false', async () => {
  const result = await testAccountConnections(
    withSmtp(),
    { imap: 'imap-secret', smtp: 'smtp-secret' },
    {
      probeImap: async () => {
        throw new Error('IMAP 连接失败（imap.example.com:993）：连接 IMAP 服务器超时')
      },
      probeSmtp: async () => {},
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.imap.status, 'failed')
  assert.match(result.imap.message ?? '', /连接 IMAP 服务器超时/)
  assert.ok(
    result.imap.hints?.some((hint) => /网络|防火墙/.test(hint)),
  )
})
