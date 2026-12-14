// ─── 邮箱连接错误提示 ───────────────────────────────────────────────
//
// 把 IMAP / SMTP 的原始错误翻译成常见配置问题与排查建议。只按错误码和
// 文本特征做匹配，不访问网络、不携带凭据，逻辑层与页面共用。

export interface MailErrorContext {
  protocol: 'imap' | 'smtp'
  /** 原始错误信息（Error.message）。 */
  message: string
  /** 底层错误码，如 ETIMEDOUT、ECONNREFUSED、EAUTH。 */
  code?: string
  /** 服务端响应码，如 SMTP 的 535。 */
  responseCode?: number
  /** nodemailer 超时阶段，如 CONNECT_TIMEOUT、GREETING_TIMEOUT。 */
  timeoutType?: string
  /** 目标服务器地址；给出后会写进提示，方便对照。 */
  host?: string
  port?: number
  secure?: boolean
}

export interface MailErrorHintOptions {
  /** 没有命中任何已知特征时是否补充通用排查建议，默认 true。 */
  fallback?: boolean
}

/** 每条提示最多保留的条数，避免弹窗被文字淹没。 */
const MAX_HINTS = 4

/** 常见配置问题的排查建议（去重，最多 4 条）。 */
export function mailErrorHints(
  context: MailErrorContext,
  options: MailErrorHintOptions = {},
): string[] {
  const hints: string[] = []
  const add = (hint: string): void => {
    if (hint && !hints.includes(hint)) hints.push(hint)
  }
  const smtp = context.protocol === 'smtp'
  const message = context.message ?? ''
  const raw = [context.code, context.timeoutType, message]
    .filter(Boolean)
    .join(' ')
  const host = context.host?.trim()
  const port = Number.isFinite(context.port) ? context.port : undefined
  const where = host ? `（${host}${port ? `:${port}` : ''}）` : ''
  const portNumber = port ? String(port) : ''

  const serverHint = smtp
    ? '服务器地址应填服务商的 SMTP 服务器域名（如 smtp.qq.com），不要填 IMAP 服务器或邮箱地址'
    : '服务器地址应填服务商的 IMAP 服务器域名（如 imap.qq.com），不要填邮箱地址'
  const portHint = smtp
    ? '端口与加密方式需匹配：465 端口勾选“直接使用 TLS”，587/25 端口取消勾选（使用 STARTTLS）'
    : '端口与加密方式需匹配：993 端口勾选“直接使用 TLS”，143 端口取消勾选（使用 STARTTLS）'

  /** 端口与“直接使用 TLS”开关明显矛盾时给出具体到当前配置的提示。 */
  const secureMismatch = (): string | null => {
    if (port === undefined || context.secure === undefined) return null
    const tlsPort = smtp ? 465 : 993
    const starttlsPorts = smtp ? [587, 25] : [143]
    if (context.secure && starttlsPorts.includes(port)) {
      return `端口 ${port} 通常使用 STARTTLS，请取消勾选“直接使用 TLS”`
    }
    if (!context.secure && port === tlsPort) {
      return `端口 ${port} 通常直接使用 TLS，请勾选“直接使用 TLS”`
    }
    return null
  }

  const isDns =
    context.code === 'ENOTFOUND' ||
    context.code === 'EAI_AGAIN' ||
    context.code === 'EDNS' ||
    /enotfound|eai_again|getaddrinfo|querya|dns lookup/i.test(raw)
  const isGreeting =
    context.timeoutType === 'GREETING_TIMEOUT' ||
    /greeting never received|greeting timeout/i.test(raw)
  const isTimeout =
    context.timeoutType === 'CONNECT_TIMEOUT' ||
    context.code === 'ETIMEDOUT' ||
    /connection timeout|timed out|timeout|超时/i.test(raw)
  const isRefused =
    context.code === 'ECONNREFUSED' || /econnrefused|connection refused/i.test(raw)
  const isAuth =
    context.code === 'EAUTH' ||
    context.responseCode === 535 ||
    context.responseCode === 534 ||
    /invalid login|authentication failed|auth.*failed|login failed|invalid credentials|认证失败|535\b/i.test(
      raw,
    )
  const isTls =
    [
      'EPROTO',
      'CERT_HAS_EXPIRED',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'ERR_TLS_CERT_ALTNAME_INVALID',
    ].includes(context.code ?? '') ||
    /tls|ssl|certificate|self[- ]signed|unable to verify|wrong version number|eproto|握手失败/i.test(
      raw,
    )

  if (isDns) {
    add(`无法解析服务器地址${where}：请检查域名拼写，不要填写邮箱地址或带 http(s):// 的地址`)
    add(serverHint)
  } else if (isGreeting) {
    const mismatch = secureMismatch()
    if (mismatch) add(mismatch)
    add(`已建立网络连接但没收到服务器问候${where}：端口与加密方式可能不匹配，或该端口不是对应服务`)
    add(portHint)
    add(serverHint)
  } else if (isTimeout) {
    const mismatch = secureMismatch()
    if (mismatch) add(mismatch)
    add(`连接超时${where}：服务器地址或端口可能填错，或网络拦截了该端口`)
    add(serverHint)
    add(portHint)
    add(
      `当前网络、防火墙、VPN 或代理可能拦截了 ${
        portNumber
          ? `${portNumber} 端口`
          : smtp
            ? 'SMTP 端口（如 465/587）'
            : 'IMAP 端口（如 993/143）'
      }出站，可切换到手机热点或其他网络重试`,
    )
  } else if (isRefused) {
    add(`服务器拒绝连接${where}：端口可能填错，或服务商未开放该端口 / 服务`)
    add(portHint)
    add(serverHint)
  } else if (isAuth) {
    add('用户名或密码不正确：请核对登录名（通常是完整邮箱地址）和密码')
    add(
      smtp
        ? '多数邮箱（QQ、163、企业邮箱等）需在网页端开启 SMTP 服务并使用“客户端授权码”，而不是网页登录密码'
        : '多数邮箱（QQ、163、企业邮箱等）需在网页端开启 IMAP 服务并使用“客户端授权码”，而不是网页登录密码',
    )
    if (smtp) {
      add('SMTP 密码留空时会沿用 IMAP 密码；两者不同时请在“SMTP 密码”中单独填写')
    }
  } else if (isTls) {
    const mismatch = secureMismatch()
    if (mismatch) add(mismatch)
    add(`TLS/SSL 握手失败${where}：端口与加密方式可能不匹配，或服务器证书不受信任`)
    add(portHint)
    add('系统时间不正确，或网络经过会替换证书的代理/杀毒软件，也会导致证书校验失败')
  } else if (context.responseCode && context.responseCode >= 500) {
    add(
      `服务器返回错误码 ${context.responseCode}：请核对服务商要求，确认账号、密码及对应服务是否已启用`,
    )
  }

  if (options.fallback !== false && hints.length === 0) {
    add('请对照服务商官方文档核对服务器地址、端口、加密方式与用户名是否一致')
    add(portHint)
  }
  return hints.slice(0, MAX_HINTS)
}
