// ─── 账号配置与 secrets key 约定 ────────────────────────────────────
//
// 非密文存 settings('accounts')；密码只进宿主 SecretsService，key 按账号隔离。

import {
  DEFAULT_POLL_INTERVAL_MINUTES,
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

/** 校验轮询间隔（分钟）；不在可选值内时回落到默认值。 */
export function normalizePollInterval(value: unknown): number {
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
  const recentDays = Number(raw['recentDays'])
  const intervalMinutes = Number(raw['intervalMinutes'])
  const hasRecentDays = Number.isFinite(recentDays) && recentDays > 0
  const hasInterval = Number.isFinite(intervalMinutes)
  if (!hasRecentDays && !hasInterval) return undefined
  return {
    ...(hasRecentDays
      ? { recentDays: Math.min(Math.trunc(recentDays), 3650) }
      : {}),
    ...(hasInterval
      ? { intervalMinutes: normalizePollInterval(intervalMinutes) }
      : {}),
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

/** 校验并规范化单个账号；不合法返回 null（由调用方丢弃并计数）。 */
export function validateAccount(value: unknown): MailAccount | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const id = text(raw['id'])
  const email = text(raw['email'])
  const imap = endpoint(raw['imap'])
  if (!id || !email || !imap) return null
  const smtp = endpoint(raw['smtp'])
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
