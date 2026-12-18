// ─── 账号设置面板 ───────────────────────────────────────────────────
//
// 密码只经插件命令传入逻辑层，写入 safeStorage 加密的 secrets.bin；
// 页面不回显、不缓存密码，保存后立即清空输入。

import { useEffect, useState, type JSX } from 'react'
import {
  Activity,
  ChevronDown,
  FolderOpen,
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
  NEVER_POLL,
  POLL_INTERVAL_MINUTES,
} from '../../shared/types'
import { mailApi } from '../shared/api'
import { useToast } from '../shared/toast'
import type {
  AccountInfo,
  AccountTestResult,
  BodyCacheAccountUsage,
  BodyCacheStats,
  BodySyncProgress,
  ConnectionTestResult,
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
  /** 自动轮询间隔（分钟）；"0" 表示永不轮询。 */
  intervalMinutes: string
  /** 是否保持 INBOX IDLE 实时监听。 */
  idleEnabled: boolean
}

/** 发起测试时表单里的端点快照，用于在结果中标注实际测试的目标。 */
interface TestedEndpoint {
  host: string
  port: string
  secure: boolean
}

interface TestDisplay {
  result: AccountTestResult
  imap: TestedEndpoint
  smtp: TestedEndpoint | null
}

interface MailServerPreset {
  id: string
  label: string
  imap: { host: string; port: number; secure: boolean }
  smtp: { host: string; port: number; secure: boolean }
}

/**
 * 常用邮箱服务商预设：只填服务器、端口和 TLS 开关，
 * 用户名与密码仍由用户填写。端口以各家官方文档为准。
 */
const MAIL_SERVER_PRESETS: MailServerPreset[] = [
  {
    id: 'dingtalk',
    label: '钉钉（阿里企业）邮箱',
    imap: { host: 'imap.qiye.aliyun.com', port: 993, secure: true },
    smtp: { host: 'smtp.qiye.aliyun.com', port: 465, secure: true },
  },
  {
    id: 'qq',
    label: 'QQ 邮箱',
    imap: { host: 'imap.qq.com', port: 993, secure: true },
    smtp: { host: 'smtp.qq.com', port: 465, secure: true },
  },
  {
    id: 'exmail',
    label: '腾讯企业邮',
    imap: { host: 'imap.exmail.qq.com', port: 993, secure: true },
    smtp: { host: 'smtp.exmail.qq.com', port: 465, secure: true },
  },
  {
    id: '163',
    label: '网易 163 邮箱',
    imap: { host: 'imap.163.com', port: 993, secure: true },
    smtp: { host: 'smtp.163.com', port: 465, secure: true },
  },
  {
    id: '126',
    label: '网易 126 邮箱',
    imap: { host: 'imap.126.com', port: 993, secure: true },
    smtp: { host: 'smtp.126.com', port: 465, secure: true },
  },
  {
    id: 'qiye163',
    label: '网易企业邮',
    imap: { host: 'imap.qiye.163.com', port: 993, secure: true },
    smtp: { host: 'smtp.qiye.163.com', port: 465, secure: true },
  },
  {
    id: 'aliyun',
    label: '阿里邮箱',
    imap: { host: 'imap.aliyun.com', port: 993, secure: true },
    smtp: { host: 'smtp.aliyun.com', port: 465, secure: true },
  },
  {
    id: 'sina',
    label: '新浪邮箱',
    imap: { host: 'imap.sina.com', port: 993, secure: true },
    smtp: { host: 'smtp.sina.com', port: 465, secure: true },
  },
  {
    id: 'gmail',
    label: 'Gmail',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
  },
  {
    id: 'outlook',
    label: 'Outlook / Microsoft 365',
    imap: { host: 'outlook.office365.com', port: 993, secure: true },
    smtp: { host: 'smtp.office365.com', port: 587, secure: false },
  },
  {
    id: 'icloud',
    label: 'iCloud 邮箱',
    imap: { host: 'imap.mail.me.com', port: 993, secure: true },
    smtp: { host: 'smtp.mail.me.com', port: 587, secure: false },
  },
  {
    id: 'yahoo',
    label: 'Yahoo 邮箱',
    imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true },
    smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
  },
]

interface PresetInputProps {
  value: string
  kind: 'imap' | 'smtp'
  disabled: boolean
  required?: boolean
  placeholder: string
  onChange(value: string): void
  onPick(preset: MailServerPreset): void
}

/**
 * 服务器地址输入框：保留手动输入，右侧箭头展开常用服务商；
 * 选中后由调用方回填服务器、端口与 TLS，输入框本身只显示地址。
 */
function PresetInput({
  value,
  kind,
  disabled,
  required,
  placeholder,
  onChange,
  onPick,
}: PresetInputProps): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div
      className="preset-input"
      onBlur={(event) => {
        const next = event.relatedTarget
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
          setOpen(false)
        }
      }}
    >
      <input
        className="input"
        value={value}
        required={required}
        disabled={disabled}
        spellCheck={false}
        placeholder={placeholder}
        aria-label={kind === 'imap' ? 'IMAP 服务器' : 'SMTP 服务器'}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        className="preset-toggle"
        disabled={disabled}
        aria-label="选择常用服务器"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="preset-menu" role="listbox">
          {MAIL_SERVER_PRESETS.map((preset) => {
            const server = preset[kind]
            const active = value.trim().toLowerCase() === server.host
            return (
              <button
                key={preset.id}
                type="button"
                role="option"
                aria-selected={active}
                className={`preset-item${active ? ' active' : ''}`}
                onClick={() => {
                  onPick(preset)
                  setOpen(false)
                }}
              >
                <span>{preset.label}</span>
                <span className="preset-host">
                  {server.host}:{server.port}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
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
    intervalMinutes: String(DEFAULT_POLL_INTERVAL_MINUTES),
    idleEnabled: true,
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
    smtpEnabled: account.smtp ? account.smtp.enabled !== false : false,
    smtpHost: account.smtp?.host ?? '',
    smtpPort: String(account.smtp?.port ?? 465),
    smtpSecure: account.smtp?.secure ?? true,
    smtpLogin: account.smtp?.login ?? '',
    smtpPassword: '',
    enabled: account.enabled,
    intervalMinutes: String(
      account.sync?.intervalMinutes ?? DEFAULT_POLL_INTERVAL_MINUTES,
    ),
    // 缺省视为开启；只有显式关闭过才显示为未勾选。
    idleEnabled: account.sync?.idle !== false,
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
  /** IMAP / SMTP 测试结果；null 表示尚未测试或已清除。 */
  const [testDisplay, setTestDisplay] = useState<TestDisplay | null>(null)
  const [cache, setCache] = useState<BodyCacheStats | null>(null)
  const [cacheLoading, setCacheLoading] = useState(true)
  const [cacheBusy, setCacheBusy] = useState<string | null>(null)
  const [attachmentDir, setAttachmentDir] = useState('')
  const [attachmentDirDraft, setAttachmentDirDraft] = useState('')
  const [attachmentDirBusy, setAttachmentDirBusy] = useState(false)

  useEffect(() => {
    void mailApi
      .secretsStatus()
      .then(setSecrets)
      .catch(() => setSecrets({ available: false, reason: '无法读取密钥状态' }))
    void loadCache()
    void mailApi.attachmentDir
      .get()
      .then(({ dir }) => {
        setAttachmentDir(dir)
        setAttachmentDirDraft(dir)
      })
      .catch((cause) =>
        toast.error(`读取附件下载目录失败：${describeError(cause)}`),
      )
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

  async function saveAttachmentDir(dir: string): Promise<void> {
    setAttachmentDirBusy(true)
    try {
      const result = await mailApi.attachmentDir.save(dir)
      setAttachmentDir(result.dir)
      setAttachmentDirDraft(result.dir)
      toast.success(
        result.dir ? '附件下载目录已保存' : '已恢复默认附件下载目录',
      )
    } catch (cause) {
      toast.error(`保存附件下载目录失败：${describeError(cause)}`)
    } finally {
      setAttachmentDirBusy(false)
    }
  }

  function openCreate(): void {
    setForm(emptyForm())
    setFormError('')
    setFormNotice('')
    setTestDisplay(null)
  }

  function openEdit(account: AccountInfo): void {
    setForm(formOf(account))
    setFormError('')
    setFormNotice('')
    setTestDisplay(null)
  }

  /** 常用服务商同时填充收信与发信服务器，任意一侧选择都保持成对。 */
  function applyPreset(preset: MailServerPreset): void {
    setForm((prev) =>
      prev
        ? {
            ...prev,
            imapHost: preset.imap.host,
            imapPort: String(preset.imap.port),
            imapSecure: preset.imap.secure,
            smtpHost: preset.smtp.host,
            smtpPort: String(preset.smtp.port),
            smtpSecure: preset.smtp.secure,
          }
        : prev,
    )
  }

  function inputOf(form: AccountForm): Record<string, unknown> | null {
    const email = form.email.trim()
    const imapHost = form.imapHost.trim()
    const imapLogin = form.imapLogin.trim() || email
    const imapPort = Number(form.imapPort)
    if (!email) {
      setFormError('请填写邮箱地址，例如 name@example.com')
      return null
    }
    // 只做宽松校验（必须有 @ 且两侧非空），避免误伤内网或非常规地址。
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
      setFormError('邮箱地址格式不正确，需要包含 @，例如 name@example.com')
      return null
    }
    if (!imapHost) {
      setFormError('请填写 IMAP 服务器地址，例如 imap.example.com')
      return null
    }
    if (!Number.isInteger(imapPort) || imapPort <= 0 || imapPort > 65535) {
      setFormError('IMAP 端口需在 1–65535 之间')
      return null
    }
    let smtp: Record<string, unknown> | undefined
    // 开关只表示是否用于发信：关闭后已填写的服务器配置继续保存，
    // 下次重新开启时不会丢；从未配置过则不必凭空写入。
    if (form.smtpEnabled || form.smtpHost.trim()) {
      const smtpHost = form.smtpHost.trim() || imapHost
      const smtpPort = Number(form.smtpPort)
      // 留空一律使用邮箱地址，不回退到 IMAP 用户名（两者可以不同）。
      const smtpLogin = form.smtpLogin.trim() || email
      if (!Number.isInteger(smtpPort) || smtpPort <= 0 || smtpPort > 65535) {
        setFormError('SMTP 端口需在 1–65535 之间')
        return null
      }
      smtp = {
        host: smtpHost,
        port: smtpPort,
        secure: form.smtpSecure,
        login: smtpLogin,
        ...(form.smtpEnabled ? {} : { enabled: false }),
      }
    }
    const intervalMinutes = Number(form.intervalMinutes)
    const sync: Record<string, number | boolean> = {}
    // 只提交下拉提供的合法值；逻辑层 normalizeSyncConfig 会再校验一次。
    if (
      intervalMinutes === NEVER_POLL ||
      (POLL_INTERVAL_MINUTES as readonly number[]).includes(intervalMinutes)
    ) {
      sync.intervalMinutes = intervalMinutes
    }
    // 开启是缺省行为，不写冗余字段；只有显式关闭才持久化。
    if (!form.idleEnabled) sync.idle = false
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
    setTestDisplay(null)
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
    if (!input) {
      setTestDisplay(null)
      return
    }
    const imapEndpoint: TestedEndpoint = {
      host: form.imapHost.trim(),
      port: form.imapPort.trim(),
      secure: form.imapSecure,
    }
    // 与 inputOf 保持一致：smtpHost 留空时按 imapHost 提交。
    const smtpEndpoint: TestedEndpoint | null =
      form.smtpEnabled || form.smtpHost.trim()
        ? {
            host: form.smtpHost.trim() || form.imapHost.trim(),
            port: form.smtpPort.trim(),
            secure: form.smtpSecure,
          }
        : null
    setTesting(true)
    setFormError('')
    setFormNotice('')
    setTestDisplay(null)
    try {
      const result = await mailApi.testAccount(input)
      setTestDisplay({
        result,
        imap: imapEndpoint,
        smtp: smtpEndpoint,
      })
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
        新账号默认每 {formatInterval(syncIntervalMs)} 自动检查一次新邮件；
        每个账号可在“同步策略”中调整间隔、关闭自动轮询或关闭实时监听。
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
                      }${account.smtp.enabled === false ? ' · 已停用' : ''}`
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
                <span>{syncSummary(account)}</span>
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
            <FolderOpen size={15} />
            <span>附件下载目录</span>
          </div>
          <div className="account-card-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={attachmentDirBusy || !attachmentDir}
              onClick={() => void saveAttachmentDir('')}
            >
              恢复默认
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={
                attachmentDirBusy ||
                attachmentDirDraft.trim() === attachmentDir
              }
              onClick={() =>
                void saveAttachmentDir(attachmentDirDraft.trim())
              }
            >
              <Save size={13} />
              保存
            </button>
          </div>
        </header>
        <p className="cache-intro">
          助手读取邮件附件时，把尚未保存的附件下载到这里；留空则使用当前
          工作区根目录下的 emailAttachment。目录不存在时会在下载时自动创建。
          自定义目录的绝对路径会出现在助手会话中，建议使用专用目录，不要
          指向下载、桌面等混杂敏感文件的位置。
        </p>
        <div className="cache-row">
          <input
            className="input"
            style={{ flex: 1, minWidth: 0 }}
            value={attachmentDirDraft}
            placeholder="默认：当前工作区 / emailAttachment"
            spellCheck={false}
            disabled={attachmentDirBusy}
            onChange={(event) => setAttachmentDirDraft(event.target.value)}
          />
        </div>
        <div className="cache-total">
          当前：
          {attachmentDir || '默认（当前工作区 / emailAttachment）'}
        </div>
      </section>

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
          正文缓存保存已下载的邮件正文、内嵌图片与已加载的远程图片（含助手读信时缓存的远程图片），用于离线阅读和正文搜索；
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
              <div className="settings-meta">
                带 <span className="required-mark">*</span>{' '}
                的为必填项；IMAP / SMTP 用户名留空时使用上面填写的邮箱地址。
              </div>
              <div className="settings-section">基本信息</div>
              <div className="settings-row">
                <label className="compose-field">
                  <span className="compose-label">
                    邮箱地址
                    <span className="required-mark" title="必填">
                      *
                    </span>
                  </span>
                  <input
                    className="input"
                    value={form.email}
                    required
                    disabled={busy}
                    spellCheck={false}
                    placeholder="name@example.com"
                    onChange={(event) =>
                      setForm({ ...form, email: event.target.value })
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
                <div className="compose-field">
                  <span className="compose-label">
                    服务器
                    <span className="required-mark" title="必填">
                      *
                    </span>
                  </span>
                  <PresetInput
                    value={form.imapHost}
                    kind="imap"
                    required
                    disabled={busy}
                    placeholder="下拉选择/手动输入"
                    onChange={(value) =>
                      setForm({ ...form, imapHost: value })
                    }
                    onPick={applyPreset}
                  />
                </div>
                <label className="compose-field narrow">
                  <span className="compose-label">
                    端口
                    <span className="required-mark" title="必填">
                      *
                    </span>
                  </span>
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
                  <span className="compose-label">用户名（留空同邮箱地址）</span>
                  <input
                    className="input"
                    value={form.imapLogin}
                    disabled={busy}
                    spellCheck={false}
                    placeholder={form.email || '留空则使用邮箱地址'}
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
                    placeholder="邮箱授权三方客户端密码"
                    onChange={(event) => {
                      const value = event.target.value
                      setForm((prev) =>
                        prev
                          ? {
                              ...prev,
                              imapPassword: value,
                              // SMTP 密码默认跟随 IMAP 密码；用户单独改过
                              // SMTP 密码后不再覆盖。
                              smtpPassword:
                                !prev.smtpPassword ||
                                prev.smtpPassword === prev.imapPassword
                                  ? value
                                  : prev.smtpPassword,
                            }
                          : prev,
                      )
                    }}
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
                  SMTP（发信；关闭后仅停用发信，配置保留）
                </label>
              </div>
              <div className="settings-row">
                <div className="compose-field">
                  <span className="compose-label">服务器</span>
                  <PresetInput
                    value={form.smtpHost}
                    kind="smtp"
                    disabled={busy}
                    placeholder="下拉选择/手动输入"
                    onChange={(value) => setForm({ ...form, smtpHost: value })}
                    onPick={applyPreset}
                  />
                </div>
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
                  <span className="compose-label">用户名（留空同邮箱地址）</span>
                  <input
                    className="input"
                    value={form.smtpLogin}
                    disabled={busy}
                    spellCheck={false}
                    placeholder={form.email || '留空则使用邮箱地址'}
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
                    placeholder="留空使用 IMAP 密码"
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

              <div className="settings-section">同步策略</div>
              <div className="settings-row">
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
                    <option value={NEVER_POLL}>永不轮询</option>
                  </select>
                </label>
                <label className="compose-check">
                  <input
                    type="checkbox"
                    checked={form.idleEnabled}
                    disabled={busy}
                    onChange={(event) =>
                      setForm({ ...form, idleEnabled: event.target.checked })
                    }
                  />
                  实时监听新邮件（IDLE）
                </label>
              </div>
              <div className="settings-meta">
                同步只拉取邮件标题：首次同步取最近 50 封，更早的邮件由后台
                每批 50 封补齐标题，批间间隔 2 秒；新邮件也只同步标题。
                正文请用邮件列表工具栏的“正文”按钮按需下载，或打开邮件时
                获取，新邮件不会自动读取正文。
                <br />
                “自动轮询”决定后台兜底检查新邮件的间隔；选择“永不轮询”后
                不会自动检查，可随时点邮件列表工具栏的“同步”手动检查。
                “实时监听”依赖服务器支持 IDLE：开启后新邮件会即时到达，
                关闭后只能靠轮询或手动同步发现新邮件。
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
            {testDisplay && <TestResultNotice display={testDisplay} />}

            <footer className="settings-form-actions">
              <button
                type="button"
                className="btn"
                disabled={busy || testing}
                onClick={() => void test()}
              >
                <Activity size={14} />
                {testing ? '测试中…' : '测试 IMAP 与 SMTP 连接'}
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

/** 连接测试结果：IMAP 与 SMTP 分开展示状态、原始错误与排查建议。 */
function TestResultNotice({ display }: { display: TestDisplay }): JSX.Element {
  const { result, imap, smtp } = display
  return (
    <div
      className={`notice settings-form-notice settings-test-result${
        result.ok ? '' : ' danger'
      }`}
    >
      <div className="settings-test-body">
        <TestResultRow label="IMAP" endpoint={imap} result={result.imap} />
        <TestResultRow label="SMTP" endpoint={smtp} result={result.smtp} />
      </div>
    </div>
  )
}

function TestResultRow({
  label,
  endpoint,
  result,
}: {
  label: string
  endpoint: TestedEndpoint | null
  result: ConnectionTestResult
}): JSX.Element {
  const address = endpoint
    ? `${endpoint.host || '未填写'}:${endpoint.port || '未填写'} · ${
        endpoint.secure ? 'TLS' : 'STARTTLS'
      }`
    : ''
  const title =
    result.status === 'ok'
      ? `${label} 连接成功`
      : result.status === 'skipped'
        ? `${label} 未测试`
        : `${label} 连接失败`
  const icon = result.status === 'ok' ? '✓' : result.status === 'failed' ? '✕' : '–'
  return (
    <div className="settings-test-item">
      <div className={`settings-test-title ${result.status}`}>
        <span className="settings-test-icon" aria-hidden="true">
          {icon}
        </span>
        <span>
          {title}
          {address ? `（${address}）` : ''}
        </span>
      </div>
      {result.status === 'failed' && result.message && (
        <div className="settings-test-message">
          <span className="settings-test-label">错误信息：</span>
          {result.message}
        </div>
      )}
      {result.status === 'skipped' && result.message && (
        <div className="settings-test-message">{result.message}</div>
      )}
      {result.hints && result.hints.length > 0 && (
        <div className="settings-test-hints">
          <div className="settings-test-label">可能配错的情况与排查建议：</div>
          <ul>
            {result.hints.map((hint) => (
              <li key={hint}>{hint}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/** 账号卡片上的同步摘要：自动轮询间隔 + 实时监听状态。 */
function syncSummary(account: AccountInfo): string {
  const minutes = account.sync?.intervalMinutes ?? DEFAULT_POLL_INTERVAL_MINUTES
  const polling = minutes > 0 ? `每 ${minutes} 分钟轮询` : '不自动轮询'
  const idle = account.sync?.idle === false ? '实时监听已关闭' : '实时监听已开启'
  return `${polling} · ${idle}`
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
