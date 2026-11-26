// ─── 账号设置面板 ───────────────────────────────────────────────────
//
// 密码只经插件命令传入逻辑层，写入 safeStorage 加密的 secrets.bin；
// 页面不回显、不缓存密码，保存后立即清空输入。

import { useEffect, useState, type JSX } from 'react'
import {
  Activity,
  HardDrive,
  KeyRound,
  Mail,
  Pencil,
  Plus,
  Save,
  Server,
  Trash2,
  X,
} from 'lucide-react'
import { describeError } from '../../shared/page-client'
import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  POLL_INTERVAL_MINUTES,
} from '../../shared/types'
import { mailApi } from '../shared/api'
import { useToast } from '../shared/toast'
import type {
  AccountInfo,
  BodyCacheAccountUsage,
  BodyCacheStats,
  BodySyncProgress,
  SecretsStatus,
} from '../shared/types'

/** 缓存操作的 busy 标记：'*' 表示清理全部。 */
const ALL_CACHE = '*'

interface SettingsPanelProps {
  accounts: AccountInfo[]
  syncIntervalMs: number
  /** 全部账号进行中的正文同步；同步中的账号不允许清理缓存。 */
  bodySyncs: BodySyncProgress[]
  onChanged(): Promise<void>
}

interface AccountForm {
  id?: string
  label: string
  email: string
  displayName: string
  imapHost: string
  imapPort: string
  imapSecure: boolean
  imapLogin: string
  imapPassword: string
  smtpEnabled: boolean
  smtpHost: string
  smtpPort: string
  smtpSecure: boolean
  smtpLogin: string
  smtpPassword: string
  enabled: boolean
  recentDays: string
  /** 自动轮询间隔（分钟）；下拉只提供 POLL_INTERVAL_MINUTES。 */
  intervalMinutes: string
}

function emptyForm(): AccountForm {
  return {
    label: '',
    email: '',
    displayName: '',
    imapHost: '',
    imapPort: '993',
    imapSecure: true,
    imapLogin: '',
    imapPassword: '',
    smtpEnabled: true,
    smtpHost: '',
    smtpPort: '465',
    smtpSecure: true,
    smtpLogin: '',
    smtpPassword: '',
    enabled: true,
    recentDays: '30',
    intervalMinutes: String(DEFAULT_POLL_INTERVAL_MINUTES),
  }
}

function formOf(account: AccountInfo): AccountForm {
  return {
    id: account.id,
    label: account.label,
    email: account.email,
    displayName: account.displayName ?? '',
    imapHost: account.imap.host,
    imapPort: String(account.imap.port),
    imapSecure: account.imap.secure,
    imapLogin: account.imap.login,
    imapPassword: '',
    smtpEnabled: Boolean(account.smtp),
    smtpHost: account.smtp?.host ?? '',
    smtpPort: String(account.smtp?.port ?? 465),
    smtpSecure: account.smtp?.secure ?? true,
    smtpLogin: account.smtp?.login ?? '',
    smtpPassword: '',
    enabled: account.enabled,
    recentDays:
      account.sync?.recentDays !== undefined
        ? String(account.sync.recentDays)
        : '',
    intervalMinutes: String(
      account.sync?.intervalMinutes ?? DEFAULT_POLL_INTERVAL_MINUTES,
    ),
  }
}

export function SettingsPanel({
  accounts,
  syncIntervalMs,
  bodySyncs,
  onChanged,
}: SettingsPanelProps): JSX.Element {
  const [secrets, setSecrets] = useState<SecretsStatus | null>(null)
  const [form, setForm] = useState<AccountForm | null>(null)
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const toast = useToast()
  // 弹窗级提示：表单校验、保存与测试连接的结果显示在弹窗内，避免被遮挡
  const [formError, setFormError] = useState('')
  const [formNotice, setFormNotice] = useState('')
  const [cache, setCache] = useState<BodyCacheStats | null>(null)
  const [cacheLoading, setCacheLoading] = useState(true)
  const [cacheBusy, setCacheBusy] = useState<string | null>(null)

  useEffect(() => {
    void mailApi
      .secretsStatus()
      .then(setSecrets)
      .catch(() => setSecrets({ available: false, reason: '无法读取密钥状态' }))
    void loadCache()
  }, [])

  const secretsReady = secrets?.available === true
  // 同步中的账号：缓存会被持续写入，先停止同步再清理。
  const bodySyncing = new Set(
    bodySyncs
      .filter(
        (item) => item.type === 'running' || item.type === 'cancelling',
      )
      .map((item) => item.accountId),
  )

  async function loadCache(): Promise<void> {
    try {
      setCache(await mailApi.cache.stats())
    } catch (cause) {
      toast.error(`读取正文缓存失败：${describeError(cause)}`)
    } finally {
      setCacheLoading(false)
    }
  }

  async function clearCache(target?: BodyCacheAccountUsage): Promise<void> {
    const files = target?.files ?? cache?.totalFiles ?? 0
    const bytes = target?.bytes ?? cache?.totalBytes ?? 0
    const yes = window.confirm(
      `清理${target ? `「${target.label}」的` : '全部账号的'}正文缓存` +
        `（${files} 封，约 ${formatBytes(bytes)}）？\n` +
        '清理后再次打开这些邮件会重新下载正文；服务器上的邮件不受影响。',
    )
    if (!yes) return
    setCacheBusy(target?.accountId ?? ALL_CACHE)
    try {
      const result = await mailApi.cache.clear(target?.accountId)
      toast.success(
        `已清理 ${formatBytes(result.removedBytes)}，` +
          `${result.clearedMessages} 封邮件的正文将在下次打开或同步时重新下载`,
      )
      await loadCache()
    } catch (cause) {
      toast.error(`清理正文缓存失败：${describeError(cause)}`)
    } finally {
      setCacheBusy(null)
    }
  }

  function openCreate(): void {
    setForm(emptyForm())
    setFormError('')
    setFormNotice('')
  }

  function openEdit(account: AccountInfo): void {
    setForm(formOf(account))
    setFormError('')
    setFormNotice('')
  }

  function inputOf(form: AccountForm): Record<string, unknown> | null {
    const email = form.email.trim()
    const imapHost = form.imapHost.trim()
    const imapLogin = form.imapLogin.trim() || email
    const imapPort = Number(form.imapPort)
    if (!email) {
      setFormError('请填写邮箱地址')
      return null
    }
    if (!imapHost) {
      setFormError('请填写 IMAP 服务器地址')
      return null
    }
    if (!Number.isInteger(imapPort) || imapPort <= 0 || imapPort > 65535) {
      setFormError('IMAP 端口需在 1–65535 之间')
      return null
    }
    let smtp: Record<string, unknown> | undefined
    if (form.smtpEnabled) {
      const smtpHost = form.smtpHost.trim() || imapHost
      const smtpPort = Number(form.smtpPort)
      const smtpLogin = form.smtpLogin.trim() || imapLogin
      if (!Number.isInteger(smtpPort) || smtpPort <= 0 || smtpPort > 65535) {
        setFormError('SMTP 端口需在 1–65535 之间')
        return null
      }
      smtp = {
        host: smtpHost,
        port: smtpPort,
        secure: form.smtpSecure,
        login: smtpLogin,
      }
    }
    const recentDays = Number(form.recentDays)
    const intervalMinutes = Number(form.intervalMinutes)
    const sync: Record<string, number> = {}
    if (Number.isFinite(recentDays) && recentDays > 0) {
      sync.recentDays = recentDays
    }
    // 只提交下拉提供的合法值；逻辑层 normalizeSyncConfig 会再校验一次。
    if (
      (POLL_INTERVAL_MINUTES as readonly number[]).includes(intervalMinutes)
    ) {
      sync.intervalMinutes = intervalMinutes
    }
    return {
      ...(form.id ? { id: form.id } : {}),
      email,
      label: form.label.trim() || email,
      ...(form.displayName.trim()
        ? { displayName: form.displayName.trim() }
        : {}),
      imap: {
        host: imapHost,
        port: imapPort,
        secure: form.imapSecure,
        login: imapLogin,
      },
      ...(smtp ? { smtp } : {}),
      enabled: form.enabled,
      ...(Object.keys(sync).length > 0 ? { sync } : {}),
      ...(form.imapPassword ? { password: form.imapPassword } : {}),
      ...(form.smtpPassword ? { smtpPassword: form.smtpPassword } : {}),
    }
  }

  async function save(): Promise<void> {
    if (!form) return
    const input = inputOf(form)
    if (!input) return
    if (form.imapPassword && !secretsReady) {
      setFormError('系统密钥环不可用，无法保存密码')
      return
    }
    setBusy(true)
    setFormError('')
    setFormNotice('')
    try {
      await mailApi.saveAccount(input)
      await onChanged()
      setForm(null)
      toast.success('账号已保存')
      // 新增账号还没有缓存，但仍刷新一次，让明细与账号列表一致。
      void loadCache()
    } catch (cause) {
      setFormError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  async function test(): Promise<void> {
    if (!form) return
    const input = inputOf(form)
    if (!input) return
    setTesting(true)
    setFormError('')
    setFormNotice('')
    try {
      await mailApi.testAccount(input)
      setFormNotice('IMAP 连接成功')
    } catch (cause) {
      setFormError(`连接测试失败：${describeError(cause)}`)
    } finally {
      setTesting(false)
    }
  }

  async function remove(account: AccountInfo): Promise<void> {
    const yes = window.confirm(
      `删除账号「${account.label || account.email}」？\n本地邮件索引、正文缓存与保存的密码会一并删除，服务器上的邮件不受影响。`,
    )
    if (!yes) return
    setBusy(true)
    try {
      await mailApi.removeAccount(account.id)
      await onChanged()
      if (form?.id === account.id) setForm(null)
      toast.success('账号已删除')
      // 删除账号会一并删掉它的正文缓存，重新统计。
      void loadCache()
    } catch (cause) {
      toast.error(`删除账号失败：${describeError(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel settings-panel">
      <header className="panel-head">
        <div>
          <h2 className="panel-title">账号设置</h2>
          <p className="panel-subtitle">
            IMAP 用于收信与同步，SMTP 用于发信；密码保存在系统密钥环加密的
            secrets.bin 中，不会写入配置文件。
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={openCreate}>
          <Plus size={14} />
          添加账号
        </button>
      </header>

      {secrets && !secrets.available && (
        <div className="notice danger panel-notice">
          系统密钥环不可用
          {secrets.backend ? `（${secrets.backend}）` : ''}
          {secrets.reason ? `：${secrets.reason}` : ''}
          。无法保存密码，已有账号也无法登录。
        </div>
      )}
      <div className="settings-meta">
        默认自动同步间隔：{formatInterval(syncIntervalMs)}
        ；每个账号可在“同步策略”中单独调整。
      </div>

      <div className="settings-grid">
        {accounts.map((account) => (
          <article className="account-card" key={account.id}>
            <header className="account-card-head">
              <div className="account-card-title">
                <Mail size={15} />
                <span>{account.label || account.email}</span>
                {!account.enabled && (
                  <span className="account-badge">已停用</span>
                )}
              </div>
              <div className="account-card-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy}
                  onClick={() => openEdit(account)}
                >
                  <Pencil size={13} />
                  编辑
                </button>
                <button
                  type="button"
                  className="icon-btn danger"
                  title="删除账号"
                  disabled={busy}
                  onClick={() => void remove(account)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </header>
            <div className="account-card-body">
              <div className="account-line">
                <span className="account-line-label">邮箱</span>
                <span>{account.email}</span>
              </div>
              <div className="account-line">
                <span className="account-line-label">
                  <Server size={12} /> IMAP
                </span>
                <span>
                  {account.imap.login}@{account.imap.host}:
                  {account.imap.port}
                  {account.imap.secure ? ' · TLS' : ' · STARTTLS'}
                </span>
              </div>
              <div className="account-line">
                <span className="account-line-label">
                  <Server size={12} /> SMTP
                </span>
                <span>
                  {account.smtp
                    ? `${account.smtp.login}@${account.smtp.host}:${account.smtp.port}${
                        account.smtp.secure ? ' · TLS' : ' · STARTTLS'
                      }`
                    : '未配置（只能收信）'}
                </span>
              </div>
              <div className="account-line">
                <span className="account-line-label">
                  <KeyRound size={12} /> 密码
                </span>
                <span>
                  {account.hasPassword ? '已保存' : '未保存'}
                  {account.smtp ? (
                    <span className="account-secret-state">
                      {account.hasSmtpPassword
                        ? '（SMTP 独立密码已保存）'
                        : '（SMTP 使用 IMAP 密码）'}
                    </span>
                  ) : null}
                </span>
              </div>
              <div className="account-line">
                <span className="account-line-label">同步</span>
                <span>
                  {`每 ${
                    account.sync?.intervalMinutes ??
                    DEFAULT_POLL_INTERVAL_MINUTES
                  } 分钟轮询`}
                </span>
              </div>
            </div>
          </article>
        ))}
        {accounts.length === 0 && (
          <div className="list-empty">
            还没有邮件账号，点击“添加账号”开始配置。
          </div>
        )}
      </div>

      <section className="cache-card">
        <header className="account-card-head">
          <div className="account-card-title">
            <HardDrive size={15} />
            <span>正文缓存</span>
          </div>
          <div className="account-card-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={
                cacheLoading ||
                cacheBusy !== null ||
                !cache ||
                cache.totalFiles === 0 ||
                bodySyncing.size > 0
              }
              title={
                bodySyncing.size > 0
                  ? '有账号正在同步正文，停止后可清理'
                  : '清理全部账号的正文缓存'
              }
              onClick={() => void clearCache()}
            >
              <Trash2 size={13} />
              清理全部
            </button>
          </div>
        </header>
        <p className="cache-intro">
          正文缓存保存已下载的邮件正文与内嵌图片，用于离线阅读和正文搜索；
          清理后再次打开这些邮件会重新下载，服务器上的邮件不受影响。
        </p>
        {cacheLoading && (
          <div className="cache-empty">正在统计缓存占用…</div>
        )}
        {!cacheLoading && !cache && (
          <div className="cache-empty">缓存统计不可用，请稍后重试。</div>
        )}
        {!cacheLoading && cache && (
          <>
            <div className="cache-rows">
              {cache.accounts.map((item) => {
                const syncing = bodySyncing.has(item.accountId)
                return (
                  <div className="cache-row" key={item.accountId}>
                    <span className="cache-row-name">{item.label}</span>
                    <span className="cache-row-usage">
                      {item.files > 0
                        ? `${formatBytes(item.bytes)} · ${item.files} 封`
                        : '暂无缓存'}
                      {syncing ? ' · 正文同步中' : ''}
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={
                        cacheBusy !== null || syncing || item.files === 0
                      }
                      onClick={() => void clearCache(item)}
                    >
                      {cacheBusy === item.accountId ? '清理中…' : '清理'}
                    </button>
                  </div>
                )
              })}
              {cache.accounts.length === 0 && (
                <div className="cache-empty">还没有邮件账号。</div>
              )}
            </div>
            <div className="cache-total">
              合计 {formatBytes(cache.totalBytes)} · {cache.totalFiles} 封
            </div>
          </>
        )}
      </section>

      {form && (
        <div className="settings-form-overlay">
          <form
            className="settings-form"
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            <header className="settings-form-head">
              <h3>{form.id ? '编辑账号' : '添加账号'}</h3>
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                disabled={busy}
                onClick={() => setForm(null)}
              >
                <X size={16} />
              </button>
            </header>

            <div className="settings-form-body">
              <div className="settings-section">基本信息</div>
              <div className="settings-row">
                <label className="compose-field">
                  <span className="compose-label">邮箱地址</span>
                  <input
                    className="input"
                    value={form.email}
                    required
                    disabled={busy}
                    spellCheck={false}
                    placeholder="name@example.com"
                    onChange={(event) =>
                      setForm({
                        ...form,
                        email: event.target.value,
                        ...(!form.id &&
                        !form.imapLogin &&
                        event.target.value.includes('@')
                          ? { imapLogin: event.target.value }
                          : {}),
                      })
                    }
                  />
                </label>
                <label className="compose-field">
                  <span className="compose-label">显示名称</span>
                  <input
                    className="input"
                    value={form.label}
                    disabled={busy}
                    placeholder="显示在文件夹栏"
                    onChange={(event) =>
                      setForm({ ...form, label: event.target.value })
                    }
                  />
                </label>
              </div>
              <div className="settings-row">
                <label className="compose-field">
                  <span className="compose-label">发件人姓名</span>
                  <input
                    className="input"
                    value={form.displayName}
                    disabled={busy}
                    onChange={(event) =>
                      setForm({ ...form, displayName: event.target.value })
                    }
                  />
                </label>
                <label className="compose-check">
                  <input
                    type="checkbox"
                    checked={form.enabled}
                    disabled={busy}
                    onChange={(event) =>
                      setForm({ ...form, enabled: event.target.checked })
                    }
                  />
                  启用此账号
                </label>
              </div>

              <div className="settings-section">IMAP（收信）</div>
              <div className="settings-row">
                <label className="compose-field">
                  <span className="compose-label">服务器</span>
                  <input
                    className="input"
                    value={form.imapHost}
                    required
                    disabled={busy}
                    spellCheck={false}
                    placeholder="imap.example.com"
                    onChange={(event) =>
                      setForm({ ...form, imapHost: event.target.value })
                    }
                  />
                </label>
                <label className="compose-field narrow">
                  <span className="compose-label">端口</span>
                  <input
                    className="input"
                    value={form.imapPort}
                    required
                    disabled={busy}
                    inputMode="numeric"
                    onChange={(event) =>
                      setForm({ ...form, imapPort: event.target.value })
                    }
                  />
                </label>
              </div>
              <div className="settings-row">
                <label className="compose-field">
                  <span className="compose-label">用户名</span>
                  <input
                    className="input"
                    value={form.imapLogin}
                    required
                    disabled={busy}
                    spellCheck={false}
                    onChange={(event) =>
                      setForm({ ...form, imapLogin: event.target.value })
                    }
                  />
                </label>
                <label className="compose-field">
                  <span className="compose-label">
                    密码{form.id ? '（留空则不变）' : ''}
                  </span>
                  <input
                    className="input"
                    type="password"
                    value={form.imapPassword}
                    disabled={busy || !secretsReady}
                    autoComplete="new-password"
                    onChange={(event) =>
                      setForm({ ...form, imapPassword: event.target.value })
                    }
                  />
                </label>
              </div>
              <label className="compose-check">
                <input
                  type="checkbox"
                  checked={form.imapSecure}
                  disabled={busy}
                  onChange={(event) =>
                    setForm({ ...form, imapSecure: event.target.checked })
                  }
                />
                直接使用 TLS（993）；取消则强制 STARTTLS
              </label>

              <div className="settings-section">
                <label className="compose-check">
                  <input
                    type="checkbox"
                    checked={form.smtpEnabled}
                    disabled={busy}
                    onChange={(event) =>
                      setForm({ ...form, smtpEnabled: event.target.checked })
                    }
                  />
                  SMTP（发信）
                </label>
              </div>
              {form.smtpEnabled && (
                <>
                  <div className="settings-row">
                    <label className="compose-field">
                      <span className="compose-label">服务器</span>
                      <input
                        className="input"
                        value={form.smtpHost}
                        disabled={busy}
                        spellCheck={false}
                        placeholder={form.imapHost || 'smtp.example.com'}
                        onChange={(event) =>
                          setForm({ ...form, smtpHost: event.target.value })
                        }
                      />
                    </label>
                    <label className="compose-field narrow">
                      <span className="compose-label">端口</span>
                      <input
                        className="input"
                        value={form.smtpPort}
                        disabled={busy}
                        inputMode="numeric"
                        onChange={(event) =>
                          setForm({ ...form, smtpPort: event.target.value })
                        }
                      />
                    </label>
                  </div>
                  <div className="settings-row">
                    <label className="compose-field">
                      <span className="compose-label">
                        用户名（留空同 IMAP）
                      </span>
                      <input
                        className="input"
                        value={form.smtpLogin}
                        disabled={busy}
                        spellCheck={false}
                        onChange={(event) =>
                          setForm({ ...form, smtpLogin: event.target.value })
                        }
                      />
                    </label>
                    <label className="compose-field">
                      <span className="compose-label">
                        密码（留空使用 IMAP 密码）
                      </span>
                      <input
                        className="input"
                        type="password"
                        value={form.smtpPassword}
                        disabled={busy || !secretsReady}
                        autoComplete="new-password"
                        onChange={(event) =>
                          setForm({
                            ...form,
                            smtpPassword: event.target.value,
                          })
                        }
                      />
                    </label>
                  </div>
                  <label className="compose-check">
                    <input
                      type="checkbox"
                      checked={form.smtpSecure}
                      disabled={busy}
                      onChange={(event) =>
                        setForm({ ...form, smtpSecure: event.target.checked })
                      }
                    />
                    直接使用 TLS（465）；取消则强制 STARTTLS
                  </label>
                </>
              )}

              <div className="settings-section">同步策略</div>
              <div className="settings-row">
                <label className="compose-field narrow">
                  <span className="compose-label">最近天数（暂未生效）</span>
                  <input
                    className="input"
                    value={form.recentDays}
                    disabled={busy}
                    inputMode="numeric"
                    placeholder="不限"
                    onChange={(event) =>
                      setForm({ ...form, recentDays: event.target.value })
                    }
                  />
                </label>
                <label className="compose-field narrow">
                  <span className="compose-label">自动轮询</span>
                  <select
                    className="input"
                    value={form.intervalMinutes}
                    disabled={busy}
                    onChange={(event) =>
                      setForm({ ...form, intervalMinutes: event.target.value })
                    }
                  >
                    {POLL_INTERVAL_MINUTES.map((minutes) => (
                      <option key={minutes} value={minutes}>
                        每 {minutes} 分钟
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="settings-meta">
                同步只拉取邮件标题：首次同步取最近 50 封，更早的邮件由后台
                每批 50 封补齐标题，批间间隔 2 秒；新邮件也只同步标题。
                正文请用邮件列表工具栏的“正文”按钮按需下载，或打开邮件时
                获取，新邮件不会自动读取正文。“自动轮询”决定后台兜底检查
                新邮件的间隔；服务器支持 IDLE 时新邮件会实时同步。
              </div>
            </div>

            {formError && (
              <div className="notice danger settings-form-notice">
                {formError}
              </div>
            )}
            {formNotice && (
              <div className="notice settings-form-notice">{formNotice}</div>
            )}

            <footer className="settings-form-actions">
              <button
                type="button"
                className="btn"
                disabled={busy || testing}
                onClick={() => void test()}
              >
                <Activity size={14} />
                {testing ? '测试中…' : '测试 IMAP 连接'}
              </button>
              <span className="toolbar-spacer" />
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setForm(null)}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy}
              >
                <Save size={14} />
                {busy ? '保存中…' : '保存账号'}
              </button>
            </footer>
          </form>
        </div>
      )}
    </section>
  )
}

function formatInterval(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '未启用'
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  return `${Math.round(ms / 60_000)} 分钟`
}

/** 缓存占用：不足 1 KB 显示 B，其余用 1 位小数（≥100 取整）。 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB'] as const
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}
