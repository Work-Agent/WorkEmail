// ─── 账号连接测试 ───────────────────────────────────────────────────
//
// 测试连接同时验证 IMAP 与 SMTP：IMAP 用 NOOP 确认登录与命令通道可用，
// SMTP 用 nodemailer verify() 校验连接、TLS 与认证（不会真正发出邮件）。
// 两侧分别返回原始错误与按错误特征生成的排查建议；结果里不含密码。

import type {
  AccountTestResult,
  ConnectionTestResult,
  MailAccount,
} from '../shared/types'
import { isSmtpEnabled } from '../shared/types'
import { mailErrorHints } from '../shared/mail-error-hints'
import { createSmtpTransport } from './send'
import { ImapConnection } from './sync/connection'

export interface AccountTestDeps {
  /** 诊断日志；记录测试结论，不记录密码。 */
  log?: (message: string) => void
  /** 测试注入点：IMAP 连通性检查；resolve 表示成功，throw 表示失败。 */
  probeImap?: (account: MailAccount, password: string) => Promise<void>
  /** 测试注入点：SMTP 连通性与认证检查。 */
  probeSmtp?: (account: MailAccount, password: string) => Promise<void>
}

export interface AccountTestPasswords {
  imap: string
  /** 已按“表单输入 → 已存 SMTP 密码 → IMAP 密码”回退后的密码。 */
  smtp: string
}

export async function testAccountConnections(
  account: MailAccount,
  passwords: AccountTestPasswords,
  deps: AccountTestDeps = {},
): Promise<AccountTestResult> {
  const { log } = deps
  const probeImap =
    deps.probeImap ??
    ((target: MailAccount, password: string) =>
      probeImapDefault(target, password, log))
  const probeSmtp = deps.probeSmtp ?? probeSmtpDefault
  const [imap, smtp] = await Promise.all([
    runProbe(
      'imap',
      {
        host: account.imap.host,
        port: account.imap.port,
        secure: account.imap.secure,
      },
      () => probeImap(account, passwords.imap),
      [passwords.imap],
    ),
    probeSmtpResult(account, passwords.smtp, probeSmtp),
  ])
  return {
    ok: imap.status === 'ok' && smtp.status !== 'failed',
    imap,
    smtp,
  }
}

async function probeImapDefault(
  account: MailAccount,
  password: string,
  log?: (message: string) => void,
): Promise<void> {
  const connection = new ImapConnection({
    account,
    password,
    ...(log ? { log } : {}),
  })
  try {
    await connection.run(async (client) => {
      // NOOP 成功即证明登录与命令通道可用。
      await client.noop()
    })
  } finally {
    await connection.logout().catch(() => undefined)
  }
}

async function probeSmtpDefault(
  account: MailAccount,
  password: string,
): Promise<void> {
  const smtp = account.smtp
  if (!smtp) return
  const transport = createSmtpTransport(smtp, password)
  try {
    // verify() 会建连、升级 TLS 并完成 AUTH，但不会发送任何邮件。
    const verified = await transport.verify()
    if (!verified) throw new Error('SMTP 服务器未通过验证')
  } finally {
    transport.close()
  }
}

async function probeSmtpResult(
  account: MailAccount,
  password: string,
  probe: (account: MailAccount, password: string) => Promise<void>,
): Promise<ConnectionTestResult> {
  if (!account.smtp) {
    return { status: 'skipped', message: '未配置 SMTP 服务器，未测试发信' }
  }
  if (!isSmtpEnabled(account)) {
    return { status: 'skipped', message: 'SMTP 发信已关闭，未测试发信' }
  }
  if (!password) {
    return {
      status: 'failed',
      message: '未填写 SMTP 密码',
      hints: ['请填写 SMTP 密码；留空时会沿用 IMAP 密码'],
    }
  }
  return runProbe(
    'smtp',
    {
      host: account.smtp.host,
      port: account.smtp.port,
      secure: account.smtp.secure,
    },
    () => probe(account, password),
    [password],
  )
}

async function runProbe(
  protocol: 'imap' | 'smtp',
  endpoint: { host: string; port: number; secure: boolean },
  task: () => Promise<void>,
  secrets: string[],
): Promise<ConnectionTestResult> {
  try {
    await task()
    return { status: 'ok' }
  } catch (error) {
    const fields = errorFieldsOf(error)
    const message = scrubSecrets(fields.message, secrets)
    return {
      status: 'failed',
      message,
      hints: mailErrorHints({
        protocol,
        message,
        ...(fields.code ? { code: fields.code } : {}),
        ...(fields.responseCode !== undefined
          ? { responseCode: fields.responseCode }
          : {}),
        ...(fields.timeoutType ? { timeoutType: fields.timeoutType } : {}),
        host: endpoint.host,
        port: endpoint.port,
        secure: endpoint.secure,
      }),
    }
  }
}

interface ErrorFields {
  message: string
  code?: string
  responseCode?: number
  timeoutType?: string
}

function errorFieldsOf(error: unknown): ErrorFields {
  if (error instanceof Error) {
    const raw = error as Error & Record<string, unknown>
    const fields: ErrorFields = { message: error.message || '未知错误' }
    if (typeof raw['code'] === 'string') fields.code = raw['code']
    if (typeof raw['responseCode'] === 'number') {
      fields.responseCode = raw['responseCode']
    }
    if (typeof raw['timeoutType'] === 'string') {
      fields.timeoutType = raw['timeoutType']
    }
    return fields
  }
  if (error && typeof error === 'object') {
    const raw = error as Record<string, unknown>
    const fields: ErrorFields = {
      message:
        typeof raw['message'] === 'string' && raw['message']
          ? raw['message']
          : String(error),
    }
    if (typeof raw['code'] === 'string') fields.code = raw['code']
    if (typeof raw['responseCode'] === 'number') {
      fields.responseCode = raw['responseCode']
    }
    if (typeof raw['timeoutType'] === 'string') {
      fields.timeoutType = raw['timeoutType']
    }
    return fields
  }
  return { message: error == null ? '未知错误' : String(error) }
}

/** 把错误文本中出现的密码替换为 ***；过短的密码不替换以免误伤正常文本。 */
function scrubSecrets(message: string, secrets: string[]): string {
  let result = message
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      result = result.split(secret).join('***')
    }
  }
  return result
}
