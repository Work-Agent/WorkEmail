// ─── INBOX 新邮件监听 ──────────────────────────────────────────────
//
// 每个启用账号一条独立只读连接：EXAMINE INBOX 后由 ImapFlow 自动进入
// IDLE，服务器推送 EXISTS 时立即回调上层做增量同步。只监听 INBOX；
// 草稿、已发送、已删除等文件夹的变动由用户操作触发同步，不做推送。
// 监听连接与同步用的主连接分开，互不打断；断线后退避重连，5 分钟
// 轮询仍保留作为兜底。

import { ImapFlow } from 'imapflow'
import type { MailAccount } from '../../shared/types'

const CONNECT_TIMEOUT_MS = 20_000
const GREETING_TIMEOUT_MS = 15_000
/** IDLE 期间没有命令往来，socket 超时放宽，避免空闲连接被误杀。 */
const SOCKET_TIMEOUT_MS = 15 * 60_000
/**
 * 主动结束并重发 IDLE 的间隔。IDLE 建立后服务器没有新邮件就不会发数据，
 * 而服务器/企业网关常按 5 分钟清理无字节往来的 TCP 连接；4 分钟重发一次
 * 既能持续保活，也能让半开连接更快暴露（最多 4 分钟而不是等 30 分钟）。
 * 与 socketTimeout 无关，也不会触发 close 事件。
 */
const IDLE_REFRESH_MS = 4 * 60_000
const RECONNECT_MIN_MS = 5_000
const RECONNECT_MAX_MS = 5 * 60_000
/** 一次新邮件风暴只触发一次同步。 */
const NOTIFY_DEBOUNCE_MS = 1_500

interface ExistsEvent {
  path?: string
  count?: number
}

interface MailboxInfo {
  path?: string
  exists?: number
}

interface FlagsEvent {
  path?: string
  seq?: number
  uid?: number
  flags?: Iterable<string>
  modseq?: bigint
}

interface ExpungeEvent {
  path?: string
  seq?: number
  uid?: number
  vanished?: boolean
}

interface LogEntry {
  src?: string
  msg?: unknown
}

export interface IdleWatcherOptions {
  account: MailAccount
  password: string
  /** INBOX 邮件数增长时调用；已按防抖合并。 */
  onNewMail: (accountId: string) => void
  log?: (message: string) => void
  /** 测试注入的连接工厂；默认创建真实 ImapFlow。 */
  createClient?: (account: MailAccount, password: string) => ImapFlow
  debounceMs?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  /** 打印服务器推送的原始 untagged 事件，用于确认服务器支持哪些变更通知。 */
  debug?: boolean
}

export class IdleWatcher {
  readonly accountId: string

  private readonly options: IdleWatcherOptions
  private readonly log: (message: string) => void
  private readonly debounceMs: number
  private readonly reconnectMinMs: number
  private readonly reconnectMaxMs: number
  private client: ImapFlow | null = null
  private stopped = false
  private connecting = false
  /** 本次连接建立成功的时间；断线日志用它计算连接存活时长。 */
  private connectedAt = 0
  /** 上次已知的 INBOX 邮件数；用于识别断线期间到达的新邮件。 */
  private lastExists: number | null = null
  private reconnectDelay: number
  private reconnectTimer: NodeJS.Timeout | null = null
  private notifyTimer: NodeJS.Timeout | null = null

  constructor(options: IdleWatcherOptions) {
    this.options = options
    this.accountId = options.account.id
    this.log = options.log ?? (() => undefined)
    this.debounceMs = options.debounceMs ?? NOTIFY_DEBOUNCE_MS
    this.reconnectMinMs = options.reconnectMinMs ?? RECONNECT_MIN_MS
    this.reconnectMaxMs = options.reconnectMaxMs ?? RECONNECT_MAX_MS
    this.reconnectDelay = this.reconnectMinMs
  }

  start(): void {
    if (this.stopped || this.connecting || this.client) return
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    this.clearTimers()
    const client = this.client
    this.client = null
    this.connectedAt = 0
    this.lastExists = null
    if (!client) return
    try {
      client.close()
    } catch {
      // 连接已断开。
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting) return
    this.connecting = true
    const { account, password } = this.options
    const debug = this.options.debug === true
    const client =
      this.options.createClient?.(account, password) ??
      createIdleClient(account, password)
    this.client = client
    client.on('error', (error: unknown) => {
      // 连接错误统一由 close/重连路径处理，这里只留诊断日志。
      this.log(
        `INBOX 监听连接错误（${account.label}）：${describeError(error)}`,
      )
    })
    client.on('close', () => this.handleClose(client))
    client.on('exists', (event: ExistsEvent) => this.handleExists(event))
    client.on('mailboxOpen', (mailbox: MailboxInfo) =>
      this.handleMailboxOpen(mailbox),
    )
    this.attachLogs(client, debug)

    try {
      await withTimeout(client.connect(), CONNECT_TIMEOUT_MS)
      if (this.stopped) {
        safeClose(client)
        return
      }
      this.connectedAt = Date.now()
      await client.mailboxOpen('INBOX', { readOnly: true })
      if (this.stopped) {
        safeClose(client)
        return
      }
      this.reconnectDelay = this.reconnectMinMs
      if (this.options.debug) {
        this.log(
          `[IDLE DEBUG] capabilities=${[...client.capabilities].join(' ')}`,
        )
        this.log(`[IDLE DEBUG] enabled=${[...client.enabled].join(' ')}`)
        this.log(
          `[IDLE DEBUG] maxIdleTime=${IDLE_REFRESH_MS / 60_000} 分钟，` +
            `socketTimeout=${SOCKET_TIMEOUT_MS / 60_000} 分钟`,
        )
      }
      this.log(`INBOX 新邮件监听已启动（${account.label}）`)
      if (!client.capabilities.has('IDLE')) {
        this.log(
          `服务器未声明 IDLE，新邮件仍依赖 5 分钟轮询（${account.label}）`,
        )
      }
    } catch (error) {
      this.log(
        `INBOX 监听连接失败（${account.label}）：${describeError(error)}`,
      )
      if (this.client === client) this.client = null
      safeClose(client)
      this.scheduleReconnect()
    } finally {
      this.connecting = false
    }
  }

  private handleClose(client: ImapFlow): void {
    // 旧连接迟到的 close 不能清掉已经重建的新连接。
    if (this.client !== client) return
    const lifetime =
      this.connectedAt > 0
        ? Math.max(0, Math.round((Date.now() - this.connectedAt) / 1000))
        : null
    this.client = null
    this.connectedAt = 0
    // 保留 lastExists：重连后的 EXAMINE 要用它判断断线期间的新邮件。
    if (this.stopped) return
    // 断开原因诊断：服务器 BYE、主动关闭与收发字节数能区分“空闲被踢”、
    // “服务器异常”和“本地关闭”。只记元数据，不记录任何邮件内容。
    const stats =
      typeof client.stats === 'function'
        ? client.stats()
        : { sent: 0, received: 0 }
    this.log(
      `INBOX 监听连接已关闭（${this.options.account.label}，` +
        `存活 ${lifetime ?? '?'} 秒，主动关闭=${client.closedByClient === true}，` +
        `发送 ${stats.sent} 字节/接收 ${stats.received} 字节` +
        `${client.byeReason ? `，服务器 BYE：${client.byeReason}` : ''}）` +
        '，准备重连',
    )
    this.scheduleReconnect()
  }

  /**
   * 断线期间到达的邮件不会触发 IDLE 的 EXISTS，重新 EXAMINE 后比较
   * 邮箱当前数量与上次已知值，补一次同步。
   */
  private handleMailboxOpen(mailbox: MailboxInfo): void {
    if (mailbox.path && mailbox.path !== 'INBOX') return
    const exists = typeof mailbox.exists === 'number' ? mailbox.exists : null
    if (exists === null) return
    if (this.options.debug) {
      this.log(`[IDLE DEBUG] mailboxOpen exists=${exists}`)
    }
    if (this.lastExists !== null && exists > this.lastExists) {
      this.scheduleNotify()
    }
    this.lastExists = exists
  }

  private handleExists(event: ExistsEvent): void {
    if (event.path && event.path !== 'INBOX') return
    const count = event.count
    if (typeof count !== 'number') return
    if (this.options.debug) {
      this.log(`[IDLE DEBUG] exists count=${count}`)
    }
    if (this.lastExists !== null && count > this.lastExists) {
      this.scheduleNotify()
    }
    this.lastExists = count
  }

  /**
   * IDLE 握手与服务器推送诊断。
   * 握手日志（客户端 IDLE/DONE、服务器 “+”、IDLE 结束）始终记录：每 4 分钟
   * 只有几行，是判断保活是否生效的唯一依据。详细的服务器 untagged 响应与
   * FLAGS/EXPUNGE 只在 debug 时记录。只记命令与 UID/FLAGS 的存在性，
   * 不落 ENVELOPE 或正文，避免日志泄露邮件内容。
   */
  private attachLogs(client: ImapFlow, debug: boolean): void {
    if (debug) {
      client.on('flags', (event: FlagsEvent) => {
        const flags = [...(event.flags ?? [])].join(' ')
        this.log(
          `[IDLE DEBUG] flags seq=${event.seq ?? '-'} uid=${event.uid ?? '-'} ` +
            `modseq=${event.modseq ?? '-'} flags=${flags || '-'}`,
        )
      })
      client.on('expunge', (event: ExpungeEvent) => {
        this.log(
          `[IDLE DEBUG] expunge seq=${event.seq ?? '-'} uid=${event.uid ?? '-'} ` +
            `vanished=${event.vanished === true}`,
        )
      })
    }
    client.on('log', (entry: LogEntry) => {
      if (typeof entry?.msg !== 'string') return
      const line = entry.msg.trim()
      // 握手诊断：确认服务器是否回了 “+”，以及客户端是否按 maxIdleTime
      // 主动发出 DONE 重发 IDLE。只看断开时的收发字节数无法区分
      // “服务器不回 +”与“保活没触发”。
      if (entry.src === 'c') {
        if (/^(?:\d+\s+)?(?:IDLE|DONE|NOOP)$/i.test(line)) {
          this.log(`IDLE 握手：客户端发送 ${line}`)
        }
        return
      }
      if (entry.src !== 's') return
      if (line.startsWith('+')) {
        this.log(`IDLE 握手：服务器确认 ${line}`)
        return
      }
      // 服务器对 IDLE/DONE 的最终 tagged 响应，如 “A3 OK IDLE terminated”。
      if (/^\S+\s+(?:OK|NO|BAD)\b.*\bIDLE\b/i.test(line)) {
        this.log(`IDLE 握手：服务器结束 ${line}`)
        return
      }
      if (!debug) return
      const match = /^(?:\*\s+)?(?:(\d+)\s+)?([A-Z][A-Z0-9]*)/.exec(line)
      const command = match?.[2]
      if (!command) return
      if (command === 'FETCH') {
        const uid = /\bUID (\d+)/.exec(line)?.[1] ?? '-'
        const flags = /\bFLAGS\b/.test(line) ? 'yes' : 'no'
        const envelope = /\bENVELOPE\b/.test(line) ? 'yes' : 'no'
        this.log(
          `[IDLE DEBUG] untagged FETCH seq=${match?.[1] ?? '-'} uid=${uid} ` +
            `flags=${flags} envelope=${envelope}`,
        )
        return
      }
      if (!['EXISTS', 'EXPUNGE', 'VANISHED', 'RECENT', 'BYE'].includes(command)) {
        return
      }
      this.log(
        `[IDLE DEBUG] untagged ${command}${
          match?.[1] ? ` seq=${match[1]}` : ''
        }`,
      )
    })
  }

  private scheduleNotify(): void {
    if (this.stopped || this.notifyTimer) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null
      if (this.stopped) return
      this.options.onNewMail(this.accountId)
    }, this.debounceMs)
    this.notifyTimer.unref()
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(this.reconnectMaxMs, delay * 2)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
    this.reconnectTimer.unref()
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer)
      this.notifyTimer = null
    }
  }
}

function createIdleClient(account: MailAccount, password: string): ImapFlow {
  return new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    // 非 TLS 端口强制 STARTTLS：密码绝不走明文连接。
    ...(account.imap.secure ? {} : { doSTARTTLS: true }),
    auth: {
      user: account.imap.login,
      pass: password,
    },
    logger: false,
    // IDLE 握手日志需要拿到原始命令/响应；只读监听连接流量很小，
    // 监听器只抽取命令名，不缓存响应内容。
    emitLogs: true,
    // 只读监听连接不执行其他命令，EXAMINE 后自动进入 IDLE 即可。
    disableAutoIdle: false,
    // 每 4 分钟主动结束并重发 IDLE，避免被 5 分钟空闲清理踢掉。
    maxIdleTime: IDLE_REFRESH_MS,
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
  })
}

function safeClose(client: ImapFlow): void {
  try {
    client.close()
  } catch {
    // 连接未建立或已断开。
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接 IMAP 服务器超时')), ms)
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}
