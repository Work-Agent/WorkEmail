// ─── 账号配置与 secrets key 约定 ────────────────────────────────────
//
// 非密文存 settings('accounts')；密码只进宿主 SecretsService，key 按账号隔离。

import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  NEVER_POLL,
  POLL_INTERVAL_MINUTES,
  type MailAccount,
} from '../shared/types'

export const ACCOUNTS_KEY = 'accounts'

export const imapSecretKey = (accountId: string): string =>
  `account:${accountId}:imap`

export const smtpSecretKey = (accountId: string): string =>
  `account:${accountId}:smtp`

export const oauthSecretKey = (accountId: string): string =>
  `account:${accountId}:oauth`

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function port(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    return fallback
  }
  return parsed
}

/** 校验轮询间隔（分钟）；0 表示永不轮询，其他非法值回落到默认值。 */
export function normalizePollInterval(value: unknown): number {
  // 严格比较数字 0：null / undefined / '' 都应视为“未配置”，不能变成永不轮询。
  if (value === NEVER_POLL) return NEVER_POLL
  const minutes = Number(value)
  return (POLL_INTERVAL_MINUTES as readonly number[]).includes(minutes)
    ? minutes
    : DEFAULT_POLL_INTERVAL_MINUTES
}

/** 账号实际使用的轮询间隔（分钟）；旧配置没有该字段时用默认值。 */
export function pollIntervalOf(account: MailAccount): number {
  return normalizePollInterval(account.sync?.intervalMinutes)
}

/** 规范化 sync 配置；没有任何有效字段时返回 undefined。 */
export function normalizeSyncConfig(
  value: unknown,
): MailAccount['sync'] | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const intervalRaw = raw['intervalMinutes']
  const intervalMinutes = Number(intervalRaw)
  const hasInterval =
    intervalRaw !== undefined &&
    intervalRaw !== null &&
    intervalRaw !== '' &&
    Number.isFinite(intervalMinutes)
  // 缺省视为开启；只有显式 false 才写进配置，保持旧账号配置不变。
  const idle = raw['idle'] === false ? false : undefined
  if (!hasInterval && idle === undefined) return undefined
  return {
    ...(hasInterval
      ? { intervalMinutes: normalizePollInterval(intervalMinutes) }
      : {}),
    ...(idle === false ? { idle: false } : {}),
  }
}

function endpoint(value: unknown): MailAccount['imap'] | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const host = text(raw['host'])
  const login = text(raw['login'])
  if (!host || !login) return null
  return {
    host,
    port: port(raw['port'], 993),
    secure: raw['secure'] !== false,
    starttls: raw['starttls'] === true,
    login,
  }
}

/** SMTP 端点额外保留 enabled 标志；缺省 true 不写冗余字段。 */
function smtpEndpoint(value: unknown): NonNullable<MailAccount['smtp']> | null {
  const base = endpoint(value)
  if (!base) return null
  const raw = value as Record<string, unknown>
  return raw['enabled'] === false ? { ...base, enabled: false } : base
}

/** 校验并规范化单个账号；不合法返回 null（由调用方丢弃并计数）。 */
export function validateAccount(value: unknown): MailAccount | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const id = text(raw['id'])
  const email = text(raw['email'])
  const imap = endpoint(raw['imap'])
  if (!id || !email || !imap) return null
  const smtp = smtpEndpoint(raw['smtp'])
  const sync = normalizeSyncConfig(raw['sync'])
  const displayName = text(raw['displayName'])
  return {
    id,
    label: text(raw['label']) || email,
    email,
    ...(displayName ? { displayName } : {}),
    imap,
    ...(smtp ? { smtp } : {}),
    enabled: raw['enabled'] !== false,
    ...(sync ? { sync } : {}),
  }
}

/** settings 中的数组 → 合法账号列表；非法项静默丢弃。 */
export function parseAccounts(value: unknown): MailAccount[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const accounts: MailAccount[] = []
  for (const item of value) {
    const account = validateAccount(item)
    if (!account || seen.has(account.id)) continue
    seen.add(account.id)
    accounts.push(account)
  }
  return accounts
}

/** 页面新增账号的初始值（不含密码）。 */
export function emptyAccount(id: string): MailAccount {
  return {
    id,
    label: '',
    email: '',
    imap: {
      host: '',
      port: 993,
      secure: true,
      starttls: false,
      login: '',
    },
    enabled: true,
  }
}
