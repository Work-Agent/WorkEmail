import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mailErrorHints } from '../src/shared/mail-error-hints'

test('SMTP 连接超时提示服务器地址、端口/加密与网络排查', () => {
  const hints = mailErrorHints({
    protocol: 'smtp',
    message: 'Connection timeout',
    code: 'ETIMEDOUT',
    timeoutType: 'CONNECT_TIMEOUT',
    host: 'smtp.example.com',
    port: 465,
    secure: true,
  })
  assert.ok(hints.some((hint) => hint.includes('smtp.example.com:465')))
  assert.ok(hints.some((hint) => hint.includes('465')))
  assert.ok(hints.some((hint) => /网络|防火墙|热点/.test(hint)))
})

test('端口与 TLS 开关不匹配时给出具体提示', () => {
  const hints = mailErrorHints({
    protocol: 'smtp',
    message: 'Connection timeout',
    timeoutType: 'CONNECT_TIMEOUT',
    host: 'smtp.example.com',
    port: 587,
    secure: true,
  })
  assert.ok(hints.some((hint) => /587/.test(hint) && /STARTTLS/.test(hint)))
})

test('认证失败提示授权码与 SMTP 服务开关', () => {
  const hints = mailErrorHints({
    protocol: 'smtp',
    message: 'Invalid login: 535 5.7.8 Error: authentication failed',
    code: 'EAUTH',
    responseCode: 535,
  })
  assert.ok(hints.some((hint) => hint.includes('授权码')))
  assert.ok(hints.some((hint) => hint.includes('SMTP 密码')))
})

test('DNS 与 TLS 错误给出对应提示', () => {
  const dns = mailErrorHints({
    protocol: 'imap',
    message: 'getaddrinfo ENOTFOUND imap.example.com',
    code: 'ENOTFOUND',
    host: 'imap.example.com',
    port: 993,
    secure: true,
  })
  assert.ok(dns.some((hint) => /域名|邮箱地址/.test(hint)))

  const tls = mailErrorHints({
    protocol: 'smtp',
    message: 'self-signed certificate',
    code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    port: 465,
    secure: true,
  })
  assert.ok(tls.some((hint) => /TLS\/SSL/.test(hint)))
})

test('fallback 可关闭：非连接类错误不附通用建议', () => {
  assert.deepEqual(
    mailErrorHints(
      { protocol: 'smtp', message: '主题不能包含换行' },
      { fallback: false },
    ),
    [],
  )
  assert.ok(
    mailErrorHints({ protocol: 'smtp', message: '未知错误' }).length > 0,
  )
})

test('提示去重且最多 4 条', () => {
  const hints = mailErrorHints({
    protocol: 'smtp',
    message: 'Connection timeout',
    code: 'ETIMEDOUT',
    timeoutType: 'CONNECT_TIMEOUT',
    host: 'smtp.example.com',
    port: 587,
    secure: true,
  })
  assert.equal(new Set(hints).size, hints.length)
  assert.ok(hints.length <= 4)
})
