// ─── 测试共享 fixture（不参与 test 匹配） ────────────────────────────

import type {
  EmailBody,
  EmailBodyPayload,
  MailAccount,
  MailHeader,
} from '../src/shared/types'
import type { MessageRow } from '../src/logic/store/store'

/** 1x1 PNG；tests 里用作“真实格式正确”的内嵌图片。 */
export const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

export const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')

export function summaryOf(
  overrides: Partial<MessageRow> = {},
): MessageRow {
  const date = Date.parse('2026-01-02T03:04:05Z')
  const flags = overrides.flags ?? []
  return {
    accountId: 'acc-1',
    folder: 'INBOX',
    uid: 1,
    unread: !flags.includes('\\Seen'),
    uidValidity: 100,
    messageId: '<m1@example.com>',
    subject: '测试邮件',
    from: [{ name: '发件人', addr: 'from@example.com' }],
    to: [{ addr: 'me@example.com' }],
    cc: [],
    date,
    size: 1234,
    flags: [],
    hasAttachment: false,
    attachments: [],
    bodyParts: [
      {
        part: '1',
        type: 'text/plain',
        charset: 'utf-8',
        encoding: '7bit',
        size: 10,
      },
    ],
    singlePart: false,
    bodyCached: false,
    bodyBytes: 0,
    contentHash: 'hash',
    updatedAt: date,
    ...overrides,
  }
}

export function accountOf(overrides: Partial<MailAccount> = {}): MailAccount {
  return {
    id: 'acc-1',
    label: '工作邮箱',
    email: 'me@example.com',
    imap: {
      host: 'imap.example.com',
      port: 993,
      secure: true,
      starttls: false,
      login: 'me@example.com',
    },
    enabled: true,
    ...overrides,
  }
}

export function headerOf(overrides: Partial<MailHeader> = {}): MailHeader {
  return {
    messageId: '<m1@example.com>',
    subject: '测试邮件',
    from: [{ name: '发件人', addr: 'from@example.com' }],
    to: [{ addr: 'me@example.com' }],
    cc: [],
    date: Date.parse('2026-01-02T03:04:05Z'),
    ...overrides,
  }
}

export function bodyOf(overrides: Partial<EmailBody> = {}): EmailBody {
  return {
    text: '纯文本正文',
    textTruncated: false,
    htmlTruncated: false,
    ...overrides,
  }
}

export function payloadOf(
  body: EmailBody,
  overrides: Partial<EmailBodyPayload> = {},
): EmailBodyPayload {
  return {
    schema: 1,
    accountId: 'acc-1',
    folder: 'INBOX',
    uid: 1,
    uidValidity: 100,
    header: headerOf(),
    body,
    attachments: [],
    ...overrides,
  }
}
