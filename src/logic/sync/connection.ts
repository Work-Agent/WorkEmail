// ─── 单账号 IMAP 连接 ───────────────────────────────────────────────
//
// 所有命令走同一条 promise 队列串行化：同一时间只有一个 mailbox 锁和
// 一个 FETCH，避免并发选箱互相打断。日志只记录诊断信息，不记录正文；
// 密码在任何错误消息里都会被抹掉。

import { ImapFlow } from 'imapflow'
import type { MailAccount } from '../../shared/types'

const CONNECT_TIMEOUT_MS = 20_000
const GREETING_TIMEOUT_MS = 15_000
const SOCKET_TIMEOUT_MS = 5 * 60_000
/** 退出时最多等待当前任务的时间。 */
const SHUTDOWN_QUEUE_MS = 1_000
/** 退出时 logout 的限时。 */
const LOGOUT_TIMEOUT_MS = 1_500

export interface ImapConnectionOptions {
  account: MailAccount
  password: string
  /** 诊断日志；调用方负责写文件，不写正文。 */
  log?: (message: string) => void
}

export type ImapTask<T> = (client: ImapFlow) => Promise<T>

export class ImapConnection {
  readonly accountId: string

  private readonly account: MailAccount
  private readonly password: string
  private readonly log: (message: string) => void
  private client: ImapFlow | null = null
  /** 队列尾；无论成功失败都继续接下一个任务。 */
  private tail: Promise<void> = Promise.resolve()
  private closed = false

  constructor(options: ImapConnectionOptions) {
    if (!options.password) {
      throw new Error('IMAP 密码为空')
    }
    this.account = options.account
    this.accountId = options.account.id
    this.password = options.password
    this.log = options.log ?? (() => undefined)
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** 串行执行一个 IMAP 任务；任务内部可自行 getMailboxLock。 */
  run<T>(task: ImapTask<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('IMAP 连接已关闭'))
    }
    const next = this.tail.then(
      () => this.execute(task),
      () => this.execute(task),
    )
    this.tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** 在只读邮箱锁内执行任务（同步与正文读取都只读）。 */
  withMailbox<T>(
    folder: string,
    task: (client: ImapFlow) => Promise<T>,
    options: { readOnly?: boolean; acquireTimeout?: number } = {},
  ): Promise<T> {
    return this.run(async (client) => {
      const lock = await client.getMailboxLock(folder, {
        readOnly: options.readOnly !== false,
        ...(options.acquireTimeout === undefined
          ? {}
          : { acquireTimeout: options.acquireTimeout }),
      })
      try {
        return await task(client)
      } finally {
        lock.release()
      }
    })
  }

  /** 停止接受新任务，等当前任务短暂收尾后断开连接。 */
  async logout(): Promise<void> {
    this.closed = true
    await Promise.race([this.tail, delay(SHUTDOWN_QUEUE_MS)])
    const client = this.client
    this.client = null
    if (!client) return
    try {
      await Promise.race([
        client.logout().catch(() => undefined),
        delay(LOGOUT_TIMEOUT_MS),
      ])
    } finally {
      try {
        client.close()
      } catch {
        // 连接已断开。
      }
    }
  }

  private async execute<T>(task: ImapTask<T>): Promise<T> {
    if (this.closed) throw new Error('IMAP 连接已关闭')
    const client = await this.ensureClient()
    try {
      return await task(client)
    } catch (error) {
      // 协议级错误（如文件夹不存在）连接仍可用；只有连接不可用时丢弃重连。
      if (!client.usable) this.dropClient(client)
      throw error
    }
  }

  private async ensureClient(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client
    this.dropClient(this.client)

    const client = new ImapFlow({
      host: this.account.imap.host,
      port: this.account.imap.port,
      secure: this.account.imap.secure,
      // 非 TLS 端口强制 STARTTLS：密码绝不走明文连接。
      ...(this.account.imap.secure ? {} : { doSTARTTLS: true }),
      auth: {
        user: this.account.imap.login,
        pass: this.password,
      },
      logger: false,
      // P0 用轮询而不是 IDLE，避免空闲态与命令互相打断。
      disableAutoIdle: true,
      connectionTimeout: CONNECT_TIMEOUT_MS,
      greetingTimeout: GREETING_TIMEOUT_MS,
      socketTimeout: SOCKET_TIMEOUT_MS,
    })
    client.on('error', (error: unknown) => {
      this.log(`IMAP 连接错误（${this.accountId}）：${this.describe(error)}`)
      if (!client.usable) this.dropClient(client)
    })
    client.on('close', () => {
      if (this.client === client) this.client = null
    })

    try {
      await withTimeout(
        client.connect(),
        CONNECT_TIMEOUT_MS,
        '连接 IMAP 服务器超时',
      )
    } catch (error) {
      try {
        client.close()
      } catch {
        // 连接未建立。
      }
      throw new Error(
        `IMAP 连接失败（${this.account.imap.host}:${this.account.imap.port}）：${this.describe(error)}`,
      )
    }

    if (this.closed) {
      try {
        client.close()
      } catch {
        // 关闭竞态。
      }
      throw new Error('IMAP 连接已关闭')
    }
    this.client = client
    return client
  }

  private dropClient(client: ImapFlow | null): void {
    if (!client) return
    if (this.client === client) this.client = null
    try {
      client.close()
    } catch {
      // 已断开。
    }
  }

  /** 错误消息去掉密码，防止上游把认证参数带进日志。 */
  private describe(error: unknown): string {
    const message =
      error instanceof Error ? error.message : String(error ?? '未知错误')
    if (!this.password) return message
    return message.split(this.password).join('***')
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}
