// ─── 邮件引擎 ───────────────────────────────────────────────────────
//
// 账号/密码加载、单账号连接管理、INBOX 的 IDLE 监听、5 分钟轮询兜底
// 与退出收尾。ready 只等账号与存储就绪，不等首次同步；同步失败只记录
// 日志，不阻塞列表。

import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  type BodySyncProgress,
  type BodySyncScope,
  type MailAccount,
} from '../shared/types'
import {
  ACCOUNTS_KEY,
  imapSecretKey,
  parseAccounts,
  pollIntervalOf,
  smtpSecretKey,
} from './accounts'
import type { FolderState, MailRef, MailStore } from './store/store'
import { HISTORY_BATCH_SIZE, backfillFolder, syncFolder } from './sync/sync'
import { ImapConnection, type ImapConnectionOptions } from './sync/connection'
import { IdleWatcher } from './sync/idle-watcher'

/** 账号未配置轮询间隔时的默认值；页面据此显示“默认间隔”。 */
export const SYNC_INTERVAL_MS = DEFAULT_POLL_INTERVAL_MINUTES * 60_000
const MAX_LOG_BYTES = 1024 * 1024
/** 历史回填每批之间让出服务器的时间。 */
const HISTORY_BATCH_DELAY_MS = 2_000
/** 增量同步进行中时，回填等待后再试。 */
const SYNC_WAIT_MS = 1_000
/** 手动正文同步连续失败达到该值即终止，避免断网时空跑整个范围。 */
const BODY_SYNC_FAILURE_LIMIT = 5
/** 正文同步等待标题同步结束的间隔；测试可设为 0。 */
const BODY_SYNC_SYNC_WAIT_MS = 1_000
/** 退出时等待正文任务收尾的上限，避免 store 关闭后仍在写。 */
const BODY_SYNC_DISPOSE_WAIT_MS = 2_000

/** 正文同步范围对应的最近窗口；all 表示不加 limit。 */
function bodyWindowOf(scope: BodySyncScope): number | undefined {
  if (scope === 'recent50') return 50
  if (scope === 'recent200') return 200
  return undefined
}

export interface MailEngineSettings {
  get<T>(key: string, fallback: T): Promise<T>
}

export interface MailEngineSecrets {
  get(key: string): Promise<string | null>
}

export interface MailEngineOptions {
  store: MailStore
  dataDir: string
  settings: MailEngineSettings
  secrets: MailEngineSecrets
  /** 一轮同步有新增或重建时调用；失败只记日志，不影响同步结果。 */
  onSynced?: (outcomes: AccountSyncOutcome[]) => void | Promise<void>
  /** 单账号开始/结束同步；页面据此显示进度，不参与同步逻辑。 */
  onSyncState?: (accountId: string, syncing: boolean) => void
  /** 是否启动 INBOX IDLE 监听；默认 true，测试或受限环境可关闭。 */
  watchInbox?: boolean
  /** 替换 IMAP 连接实现；默认使用真实连接，测试可注入 fake。 */
  createConnection?: (options: ImapConnectionOptions) => ImapConnection
  /** 历史回填批间延迟；默认 2 秒，测试可设为 0。 */
  historyBatchDelayMs?: number
  /** 回填等待增量同步结束的间隔；默认 1 秒。 */
  historySyncWaitMs?: number
  /** 手动正文同步的进度/终态；页面据此更新按钮与弹窗。 */
  onBodySyncProgress?: (progress: BodySyncProgress) => void
  /** 正文同步等待标题同步结束的间隔；默认 1 秒，测试可设为 0。 */
  bodySyncSyncWaitMs?: number
}

/** 页面可见的账号元数据；不含任何密码。 */
export interface MailAccountInfo {
  id: string
  label: string
  email: string
  displayName?: string
  imap: MailAccount['imap']
  smtp?: MailAccount['smtp']
  enabled: boolean
  sync?: MailAccount['sync']
  hasPassword: boolean
  hasSmtpPassword: boolean
}

export interface MailState {
  accounts: MailAccountInfo[]
  /** accountId → 本地已知文件夹状态。 */
  folders: Record<string, FolderState[]>
  syncing: string[]
  syncIntervalMs: number
  /** 进行中的手动正文同步；页面重开时据此恢复进度。 */
  bodySync: BodySyncProgress[]
  /** 最近一次正文进度事件的序号；页面用它丢弃过期的 state 快照。 */
  bodySyncSeq: number
}

export interface AccountSyncOutcome {
  accountId: string
  folder: string
  added: number
  total: number
  rebuilt: boolean
  /** 该账号本轮失败时的脱敏错误；其他账号继续。 */
  error?: string
  /** 本轮新增邮件的 ref；主界面据此发 mail:new 事件。 */
  refs: MailRef[]
}

/** 一条手动正文同步任务；promise 供退出时等待收尾。 */
interface BodyTask {
  taskId: number
  accountId: string
  folder: string
  scope: BodySyncScope
  cancelled: boolean
  promise: Promise<void>
}

export class MailEngine {
  readonly store: MailStore

  private readonly settings: MailEngineSettings
  private readonly secrets: MailEngineSecrets
  private readonly onSynced:
    | ((outcomes: AccountSyncOutcome[]) => void | Promise<void>)
    | undefined
  private readonly onSyncState:
    | ((accountId: string, syncing: boolean) => void)
    | undefined
  private readonly logger: SyncLogger
  private readonly watchInbox: boolean
  private readonly createConnection: (
    options: ImapConnectionOptions,
  ) => ImapConnection
  private readonly historyBatchDelayMs: number
  private readonly historySyncWaitMs: number

  private accounts = new Map<string, MailAccount>()
  /** 上一轮配置中的账号；用于账号被删除后清理缓存。null 表示尚未加载。 */
  private knownAccounts: Set<string> | null = null
  private credentials = new Map<string, string>()
  private signatures = new Map<string, string>()
  private connections = new Map<string, ImapConnection>()
  private connectionTasks = new Map<string, Promise<ImapConnection | null>>()
  /** 每账号一条 INBOX IDLE 监听连接；配置或密码变化时重建。 */
  private watchers = new Map<
    string,
    { watcher: IdleWatcher; signature: string; password: string }
  >()
  /** 同步进行中收到的 IDLE 通知，等本轮结束后补一次。 */
  private pendingInboxSync = new Set<string>()
  private readonly syncing = new Set<string>()
  /** 页面“加载更多”正在向前补历史；与增量同步分开，避免干扰 IDLE 排队。 */
  private readonly loadingMore = new Set<string>()
  private syncingAll = false
  /** 手动正文同步入口；由组合根注入 transport，避免反向依赖。 */
  private prefetchBody: ((ref: MailRef) => Promise<void>) | null = null
  /** 每账号最多一条历史回填任务；进度由 DB 最小 UID 持久化。 */
  private readonly historyTasks = new Map<string, Promise<void>>()
  /** 每账号最多一条手动正文同步任务。 */
  private readonly bodyTasks = new Map<string, BodyTask>()
  /** 运行中/停止中的正文任务快照；终态后移除。 */
  private readonly bodyStates = new Map<string, BodySyncProgress>()
  private bodyTaskId = 0
  private bodyEventSeq = 0
  private readonly onBodySyncProgress:
    | ((progress: BodySyncProgress) => void)
    | undefined
  private readonly bodySyncSyncWaitMs: number

  private started = false
  private disposed = false
  /** 每账号一个轮询定时器；按账号配置的间隔触发。 */
  private readonly pollTimers = new Map<
    string,
    { timer: NodeJS.Timeout; intervalMs: number }
  >()
  /** 最近一次轮询时的配置刷新时间；用于低频同步 settings 变更。 */
  private lastConfigRefreshAt = 0
  private readonly readyPromise: Promise<void>
  private resolveReady!: () => void

  constructor(options: MailEngineOptions) {
    this.store = options.store
    this.settings = options.settings
    this.secrets = options.secrets
    this.onSynced = options.onSynced
    this.onSyncState = options.onSyncState
    this.logger = new SyncLogger(join(options.dataDir, 'logs', 'sync.log'))
    this.watchInbox = options.watchInbox !== false
    this.createConnection =
      options.createConnection ?? ((config) => new ImapConnection(config))
    this.historyBatchDelayMs =
      options.historyBatchDelayMs ?? HISTORY_BATCH_DELAY_MS
    this.historySyncWaitMs = options.historySyncWaitMs ?? SYNC_WAIT_MS
    this.onBodySyncProgress = options.onBodySyncProgress
    this.bodySyncSyncWaitMs =
      options.bodySyncSyncWaitMs ?? BODY_SYNC_SYNC_WAIT_MS
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve
    })
  }

  /** 存储与账号加载完成即 resolve；首次同步在后台继续。 */
  ready(): Promise<void> {
    return this.readyPromise
  }

  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    void this.bootstrap()
  }

  account(accountId: string): MailAccount | null {
    return this.accounts.get(accountId) ?? null
  }

  enabledAccounts(): MailAccount[] {
    return [...this.accounts.values()].filter((account) => account.enabled)
  }

  /** 全部已配置账号（含停用）；配置编辑与删除时使用。 */
  accountsList(): MailAccount[] {
    return [...this.accounts.values()]
  }

  /** 主界面首屏状态：账号元数据 + 本地文件夹状态；不含正文与密码。 */
  async state(): Promise<MailState> {
    const accounts = [...this.accounts.values()]
    const folders: Record<string, FolderState[]> = {}
    await Promise.all(
      accounts.map(async (account) => {
        folders[account.id] = await this.store
          .listFolders(account.id)
          .catch(() => [] as FolderState[])
      }),
    )
    return {
      accounts: await Promise.all(
        accounts.map(async (account) => ({
          ...accountInfoOf(account),
          hasPassword: Boolean(await this.secretOf(imapSecretKey(account.id))),
          hasSmtpPassword: Boolean(
            await this.secretOf(smtpSecretKey(account.id)),
          ),
        })),
      ),
      folders,
      syncing: [...this.syncing],
      syncIntervalMs: SYNC_INTERVAL_MS,
      bodySync: [...this.bodyStates.values()],
      bodySyncSeq: this.bodyEventSeq,
    }
  }

  /** transport 侧懒取连接；账号禁用、无密码或已退出时返回 null。 */
  connection(accountId: string): Promise<ImapConnection | null> {
    if (this.disposed) return Promise.resolve(null)
    const running = this.connectionTasks.get(accountId)
    if (running) return running
    const task = this.openConnection(accountId).finally(() => {
      this.connectionTasks.delete(accountId)
    })
    this.connectionTasks.set(accountId, task)
    return task
  }

  log(message: string): void {
    this.logger.write(message)
  }

  /** 组合根在 transport 建好后注入正文同步入口，供手动任务逐封调用。 */
  setBodyPrefetcher(fn: (ref: MailRef) => Promise<void>): void {
    this.prefetchBody = fn
  }

  /** 账号配置变更后可显式重载；P0 页面保存后下次轮询也会生效。 */
  async reload(): Promise<void> {
    if (this.disposed) return
    await this.refreshAccounts()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    // 先标记取消；任务在下一个检查点退出，不再发终态事件。
    for (const task of this.bodyTasks.values()) task.cancelled = true
    const bodyTasks = [...this.bodyTasks.values()].map((task) => task.promise)
    for (const entry of this.pollTimers.values()) clearTimeout(entry.timer)
    this.pollTimers.clear()
    for (const entry of this.watchers.values()) entry.watcher.stop()
    this.watchers.clear()
    this.pendingInboxSync.clear()
    this.resolveReady()
    const connections = [...this.connections.values()]
    this.connections.clear()
    this.connectionTasks.clear()
    this.credentials.clear()
    await Promise.allSettled(connections.map((item) => item.logout()))
    await this.logger.close()
    // 有界等待正文任务收尾，再关闭 worker；热重载时确保旧 worker 已退出。
    if (bodyTasks.length > 0) {
      await Promise.race([
        Promise.allSettled(bodyTasks),
        sleep(BODY_SYNC_DISPOSE_WAIT_MS),
      ])
    }
    await this.store.close()
  }

  // ─── 启动与账号 ──────────────────────────────────────────────────

  private async bootstrap(): Promise<void> {
    try {
      await this.logger.init()
      await this.store.init()
      await this.refreshAccounts()
    } catch (error) {
      this.log(`邮件引擎初始化失败：${describeError(error)}`)
    } finally {
      this.resolveReady()
      if (this.disposed) return
      // 每账号按自己的间隔轮询（默认 5 分钟）；启动时先立即同步一轮。
      this.refreshPollers()
      void this.syncAll()
      // 已有本地数据的账号继续补历史；已经补完时第一轮 SEARCH 为空即退出。
      for (const account of this.enabledAccounts()) {
        this.startHistoryBackfill(account)
      }
    }
  }

  private async refreshAccounts(): Promise<void> {
    const stored = await this.settings.get<unknown>(ACCOUNTS_KEY, [])
    const accounts = parseAccounts(stored)
    this.accounts = new Map(accounts.map((account) => [account.id, account]))
    // 权威仍是 settings.json；DB 只做镜像，供同步/查询使用。
    await this.store.syncAccounts(accounts)

    // 配置中已消失的账号：关闭连接并清掉本地缓存（secrets 由页面删除）。
    const ids = new Set(accounts.map((account) => account.id))
    if (this.knownAccounts) {
      const removed = [...this.knownAccounts].filter((id) => !ids.has(id))
      await Promise.all(
        removed.map(async (id) => {
          this.cancelBodySync(id)
          try {
            await this.store.removeAccount(id)
          } catch (error) {
            this.log(`清理已删除账号的缓存失败：${describeError(error)}`)
          }
        }),
      )
    }
    this.knownAccounts = ids

    for (const [id, connection] of this.connections) {
      const account = this.accounts.get(id)
      if (!account?.enabled) {
        this.connections.delete(id)
        this.credentials.delete(id)
        this.signatures.delete(id)
        void connection.logout()
      }
    }

    for (const account of accounts) {
      const signature = signatureOf(account)
      const previous = this.signatures.get(account.id)
      this.signatures.set(account.id, signature)
      if (previous !== undefined && previous !== signature) {
        this.cancelBodySync(account.id)
        this.closeConnection(account.id)
      }
      if (!account.enabled) {
        this.cancelBodySync(account.id)
        continue
      }

      const password = await this.secretOf(imapSecretKey(account.id))
      if (!password) {
        this.credentials.delete(account.id)
        this.closeConnection(account.id)
        this.log(`账号「${account.label}」缺少 IMAP 密码，跳过同步`)
        continue
      }
      const oldPassword = this.credentials.get(account.id)
      this.credentials.set(account.id, password)
      if (oldPassword !== undefined && oldPassword !== password) {
        this.cancelBodySync(account.id)
        this.closeConnection(account.id)
        this.log(`账号「${account.label}」密码已更新，重建连接`)
      }
    }

    // 账号启用且有密码时保持一条 INBOX IDLE 监听；配置/密码变化时重建。
    if (this.watchInbox) this.syncWatchers()
    // 轮询间隔可能被修改；按最新配置重建每个账号的定时器。
    this.refreshPollers()
  }

  private async openConnection(
    accountId: string,
  ): Promise<ImapConnection | null> {
    const account = this.accounts.get(accountId)
    if (!account || !account.enabled) return null
    const existing = this.connections.get(accountId)
    if (existing && !existing.isClosed) return existing

    const password =
      this.credentials.get(accountId) ??
      (await this.secretOf(imapSecretKey(accountId)))
    if (!password) {
      this.log(`账号「${account.label}」缺少 IMAP 密码`)
      return null
    }
    this.credentials.set(accountId, password)

    const options: ImapConnectionOptions = {
      account,
      password,
      log: (message) => this.log(message),
    }
    const connection = this.createConnection(options)
    this.connections.set(accountId, connection)
    return connection
  }

  private closeConnection(accountId: string): void {
    const connection = this.connections.get(accountId)
    if (!connection) return
    this.connections.delete(accountId)
    void connection.logout()
  }

  // ─── 同步 ────────────────────────────────────────────────────────

  /**
   * Page API 触发的显式同步。不传 accountId 时同步全部启用账号；
   * 单个账号失败只填 error，不打断其他账号。
   */
  async sync(
    accountId?: string,
    folder = 'INBOX',
  ): Promise<AccountSyncOutcome[]> {
    if (this.disposed) throw new Error('邮件引擎已停止')
    let targets: MailAccount[]
    if (accountId) {
      const account = this.accounts.get(accountId)
      if (!account) throw new Error('邮件账号不存在')
      if (!account.enabled) throw new Error('邮件账号已停用')
      targets = [account]
    } else {
      targets = this.enabledAccounts()
    }
    const outcomes: AccountSyncOutcome[] = []
    for (const account of targets) {
      outcomes.push(await this.syncOne(account, folder))
    }
    if (outcomes.some((item) => item.added > 0 || item.rebuilt)) {
      await this.notifySynced(outcomes)
    }
    // 手动同步期间收到的 IDLE 通知也补跑一次，避免被这次同步吃掉。
    this.drainPendingInboxSync()
    return outcomes
  }

  /**
   * 从服务器向前补一批历史邮件（页面“加载更多”）。
   *
   * 首次同步每个文件夹只拉最近 50 封；本地分页耗尽后，由用户主动触发
   * 这一入口按需往前补，避免后台把大邮箱全部拉下来。只写本地索引，
   * 不动同步游标，也不发 mail:new（历史邮件不是新邮件）。
   */
  async loadMoreHistory(
    accountId: string,
    folder: string,
  ): Promise<{ added: number; hasMore: boolean }> {
    if (this.disposed) throw new Error('邮件引擎已停止')
    const account = this.accounts.get(accountId)
    if (!account) throw new Error('邮件账号不存在')
    if (!account.enabled) throw new Error('邮件账号已停用')
    if (this.syncing.has(accountId)) {
      throw new Error('该账号正在同步，请稍后再试')
    }
    if (this.loadingMore.has(accountId)) {
      throw new Error('正在加载更多邮件')
    }
    this.loadingMore.add(accountId)
    try {
      const beforeUid = await this.store.minUid(accountId, folder)
      if (beforeUid === null || beforeUid <= 1) {
        return { added: 0, hasMore: false }
      }
      const connection = await this.connection(accountId)
      if (!connection) throw new Error('账号不可用，请检查启用状态与密码')
      const result = await backfillFolder(
        connection,
        this.store,
        accountId,
        folder,
        beforeUid,
        {
          batchSize: HISTORY_BATCH_SIZE,
          log: (message) => this.log(`[${account.label}] ${message}`),
        },
      )
      return {
        added: result.fetched,
        hasMore: result.nextBeforeUid !== null,
      }
    } finally {
      this.loadingMore.delete(accountId)
    }
  }

  /** 删除账号前先停掉连接与密码缓存；store 清理由随后的 reload 完成。 */
  stopAccount(accountId: string): void {
    this.cancelBodySync(accountId)
    this.credentials.delete(accountId)
    this.signatures.delete(accountId)
    this.closeConnection(accountId)
    const poller = this.pollTimers.get(accountId)
    if (poller) {
      clearTimeout(poller.timer)
      this.pollTimers.delete(accountId)
    }
    const entry = this.watchers.get(accountId)
    if (entry) {
      this.watchers.delete(accountId)
      entry.watcher.stop()
    }
    this.pendingInboxSync.delete(accountId)
  }

  /** 为每个启用、开启 IDLE 且有密码的账号维护一条 INBOX 监听连接。 */
  private syncWatchers(): void {
    if (this.disposed) return
    const wanted = new Set<string>()
    for (const account of this.accounts.values()) {
      if (!account.enabled) continue
      // 缺省开启；账号设置里显式关闭后不再建立监听，已有的会被清理。
      if (account.sync?.idle === false) continue
      const password = this.credentials.get(account.id)
      if (!password) continue
      wanted.add(account.id)
      const signature = signatureOf(account)
      const current = this.watchers.get(account.id)
      if (
        current &&
        current.signature === signature &&
        current.password === password
      ) {
        continue
      }
      current?.watcher.stop()
      const watcher = new IdleWatcher({
        account,
        password,
        onNewMail: (accountId) => this.handleNewMail(accountId),
        log: (message) => this.log(message),
        // 诊断开关：确认服务器在 IDLE 期间推送哪些变更，默认关闭。
        debug: process.env['WORKEMAIL_IDLE_DEBUG'] === '1',
      })
      this.watchers.set(account.id, { watcher, signature, password })
      watcher.start()
    }
    for (const [id, entry] of [...this.watchers]) {
      if (wanted.has(id)) continue
      entry.watcher.stop()
      this.watchers.delete(id)
      this.pendingInboxSync.delete(id)
    }
  }

  /**
   * 为每个启用且有密码的账号维护一个轮询定时器。间隔取账号的
   * sync.intervalMinutes（5/10/30/60 分钟，缺省 5；0 表示永不轮询）。
   * 账号增删、间隔修改或密码变化时由 refreshAccounts 触发重建。
   */
  private refreshPollers(): void {
    if (this.disposed) return
    const wanted = new Set<string>()
    for (const account of this.accounts.values()) {
      if (!account.enabled) continue
      if (!this.credentials.get(account.id)) continue
      const intervalMinutes = pollIntervalOf(account)
      // 永不轮询：不加入 wanted，下方清理循环会移除已有的定时器。
      if (intervalMinutes <= 0) continue
      wanted.add(account.id)
      const intervalMs = intervalMinutes * 60_000
      const current = this.pollTimers.get(account.id)
      if (current && current.intervalMs === intervalMs) continue
      if (current) clearTimeout(current.timer)
      // 用 setTimeout 而不是 setInterval：同步耗时不会与下一轮叠加，
      // 且每次触发后可以按最新配置重新排期。
      const timer = setTimeout(() => {
        this.pollTimers.delete(account.id)
        void this.pollAccount(account.id)
      }, intervalMs)
      timer.unref()
      this.pollTimers.set(account.id, { timer, intervalMs })
    }
    for (const [id, entry] of [...this.pollTimers]) {
      if (wanted.has(id)) continue
      clearTimeout(entry.timer)
      this.pollTimers.delete(id)
    }
  }

  /** 单个账号的定时轮询；与 IDLE 触发的同步共用 syncOne 的互斥。 */
  private async pollAccount(accountId: string): Promise<void> {
    try {
      if (this.disposed) return
      // 账号配置可能被外部修改；轮询时低频刷新一次（最多每 60 秒），
      // 失败只记日志，不影响本轮同步。
      if (Date.now() - this.lastConfigRefreshAt >= 60_000) {
        this.lastConfigRefreshAt = Date.now()
        try {
          await this.refreshAccounts()
        } catch (error) {
          this.log(`刷新账号配置失败：${describeError(error)}`)
        }
      }
      const account = this.accounts.get(accountId)
      if (!account?.enabled) return
      const outcome = await this.syncOne(account, 'INBOX')
      if (outcome.error) return
      // 轮询成功即已覆盖该账号的全部新增，清掉可能残留的 IDLE 标记。
      this.pendingInboxSync.delete(accountId)
      if (outcome.added > 0 || outcome.rebuilt) {
        await this.notifySynced([outcome])
      }
    } catch (error) {
      this.log(`定时同步失败：${describeError(error)}`)
    } finally {
      // 重新排下一轮；配置/密码变化时 refreshPollers 会按新间隔重建。
      if (!this.disposed) this.refreshPollers()
    }
  }

  /** IDLE 报告 INBOX 有新邮件：并入当前同步，或立即做一次增量同步。 */
  private handleNewMail(accountId: string): void {
    if (this.disposed) return
    const account = this.accounts.get(accountId)
    if (!account?.enabled) return
    if (this.syncing.has(accountId)) {
      // 本轮同步可能已经越过这封新邮件，结束后再补一次。
      this.pendingInboxSync.add(accountId)
      return
    }
    void this.runInboxSync(account)
  }

  private async runInboxSync(account: MailAccount): Promise<void> {
    try {
      const outcome = await this.syncOne(account, 'INBOX')
      if (outcome.error) {
        // 同步失败或与轮询撞车：保留待同步标记，避免这次通知丢失；
        // 下一轮轮询或 IDLE 通知会再试。
        if (!this.disposed) this.pendingInboxSync.add(account.id)
        return
      }
      if (outcome.added > 0 || outcome.rebuilt) {
        await this.notifySynced([outcome])
      }
      if (!this.pendingInboxSync.delete(account.id)) return
      if (this.disposed) return
      const latest = this.accounts.get(account.id)
      if (!latest?.enabled) return
      void this.runInboxSync(latest)
    } catch (error) {
      if (!this.disposed) this.pendingInboxSync.add(account.id)
      this.log(`新邮件同步失败：${describeError(error)}`)
    }
  }

  private async syncAll(): Promise<void> {
    if (this.disposed || this.syncingAll) return
    this.syncingAll = true
    try {
      await this.refreshAccounts()
      const accounts = this.enabledAccounts()
      const outcomes = await Promise.all(
        accounts.map((account) => this.syncOne(account)),
      )
      const changed = outcomes.some(
        (outcome) => outcome.added > 0 || outcome.rebuilt,
      )
      if (changed) await this.notifySynced(outcomes)
    } catch (error) {
      this.log(`同步循环失败：${describeError(error)}`)
    } finally {
      this.syncingAll = false
    }
    // 本轮同步期间收到的 IDLE 通知：现在没有并发的全量同步了，补跑一次。
    this.drainPendingInboxSync()
  }

  /** 把同步期间积攒的 IDLE 通知逐个补跑；失败会重新入队。 */
  private drainPendingInboxSync(): void {
    if (this.disposed || this.pendingInboxSync.size === 0) return
    for (const accountId of [...this.pendingInboxSync]) {
      this.pendingInboxSync.delete(accountId)
      const account = this.accounts.get(accountId)
      if (!account?.enabled) continue
      void this.runInboxSync(account)
    }
  }

  private async syncOne(
    account: MailAccount,
    folder = 'INBOX',
  ): Promise<AccountSyncOutcome> {
    if (this.disposed || this.syncing.has(account.id)) {
      return {
        accountId: account.id,
        folder,
        added: 0,
        total: 0,
        rebuilt: false,
        error: '该账号正在同步',
        refs: [],
      }
    }
    this.syncing.add(account.id)
    this.emitSyncState(account.id, true)
    try {
      const connection = await this.connection(account.id)
      if (!connection) {
        return {
          accountId: account.id,
          folder,
          added: 0,
          total: 0,
          rebuilt: false,
          error: '账号不可用，请检查启用状态与密码',
          refs: [],
        }
      }
      const result = await syncFolder(connection, this.store, account.id, folder, {
        log: (message) => this.log(`[${account.label}] ${message}`),
      })
      if (folder === 'INBOX' && result.firstSync) {
        // 首次同步只拉标题；正文由用户手动同步或打开邮件时获取。
        this.startHistoryBackfill(account)
      }
      return {
        accountId: account.id,
        folder,
        added: result.added,
        total: result.total,
        rebuilt: result.rebuilt,
        refs: result.refs,
      }
    } catch (error) {
      const message = describeError(error)
      this.log(`账号「${account.label}」同步失败：${message}`)
      return {
        accountId: account.id,
        folder,
        added: 0,
        total: 0,
        rebuilt: false,
        error: message,
        refs: [],
      }
    } finally {
      this.syncing.delete(account.id)
      this.emitSyncState(account.id, false)
    }
  }

  /**
   * 手动同步正文：先取候选 UID（只含尚未缓存正文的邮件），再后台逐封
   * 拉取。任务在第一个 await 前占位，双击/多窗口只会启动一条循环。
   * 返回本次任务的总封数；0 表示范围内没有需要同步的正文。
   */
  async syncBodies(
    accountId: string,
    folder: string,
    scope: BodySyncScope,
  ): Promise<{ total: number }> {
    if (this.disposed) throw new Error('邮件引擎已停止')
    const account = this.accounts.get(accountId)
    if (!account) throw new Error('邮件账号不存在')
    if (!account.enabled) throw new Error('邮件账号已停用')
    if (!this.prefetchBody) throw new Error('正文同步尚未就绪')
    if (this.bodyTasks.has(accountId)) {
      throw new Error('该账号正在同步正文')
    }
    const task: BodyTask = {
      taskId: ++this.bodyTaskId,
      accountId,
      folder,
      scope,
      cancelled: false,
      promise: Promise.resolve(),
    }
    this.bodyTasks.set(accountId, task)
    try {
      // 点击同步时再核对一次：手动删除的缓存文件在这里重新纳入范围。
      // 核对失败只记日志，不影响本次同步。
      try {
        const fixed = await this.store.reconcileBodyCache(accountId, folder)
        if (fixed > 0) {
          this.log(`正文同步前核对：${fixed} 封缓存文件缺失，已重新标记`)
        }
      } catch (error) {
        this.log(`正文同步前缓存核对失败：${describeError(error)}`)
      }
      const uids = await this.store.listUidsNeedingBody(
        accountId,
        folder,
        bodyWindowOf(scope),
      )
      if (this.disposed || task.cancelled) {
        this.bodyTasks.delete(accountId)
        return { total: 0 }
      }
      if (uids.length === 0) {
        this.bodyTasks.delete(accountId)
        return { total: 0 }
      }
      const progress = this.bodyProgressOf(
        task,
        'running',
        0,
        uids.length,
        0,
      )
      this.bodyStates.set(accountId, progress)
      this.emitBodyProgress(progress)
      task.promise = this.runBodySync(task, uids)
      return { total: uids.length }
    } catch (error) {
      if (this.bodyTasks.get(accountId) === task) {
        this.bodyTasks.delete(accountId)
      }
      throw error
    }
  }

  /** 该账号是否有进行中的正文同步；清理缓存前用于拒绝并发操作。 */
  bodySyncingOf(accountId: string): boolean {
    return this.bodyTasks.has(accountId)
  }

  /**
   * 停止指定账号的正文同步；当前这封完成后退出。
   * 空闲时返回 cancelled: false，不视为错误。
   */
  cancelBodySync(accountId: string): { cancelled: boolean } {
    const task = this.bodyTasks.get(accountId)
    if (!task) return { cancelled: false }
    task.cancelled = true
    if (this.disposed) return { cancelled: true }
    const current = this.bodyStates.get(accountId)
    if (current && current.type === 'running') {
      const progress: BodySyncProgress = {
        ...current,
        type: 'cancelling',
        seq: ++this.bodyEventSeq,
      }
      this.bodyStates.set(accountId, progress)
      this.emitBodyProgress(progress)
    }
    return { cancelled: true }
  }

  private async runBodySync(
    task: BodyTask,
    uids: number[],
  ): Promise<void> {
    const { accountId, folder } = task
    const prefetch = this.prefetchBody
    let done = 0
    let failed = 0
    let consecutiveFailures = 0
    let terminal: 'done' | 'cancelled' | 'error' = 'done'
    let errorText: string | undefined
    try {
      if (!prefetch) throw new Error('正文同步尚未就绪')
      for (const uid of uids) {
        // 标题同步优先：等本轮结束再取正文，缩小 UIDVALIDITY 重建期间
        // 把旧正文写到新行的窗口。
        while (
          this.syncing.has(accountId) &&
          !this.disposed &&
          !task.cancelled
        ) {
          await sleep(this.bodySyncSyncWaitMs)
        }
        if (this.disposed || task.cancelled) {
          terminal = 'cancelled'
          break
        }
        if (!this.accounts.get(accountId)?.enabled) {
          terminal = 'cancelled'
          break
        }
        try {
          await prefetch({ accountId, folder, uid })
          done += 1
          consecutiveFailures = 0
        } catch (error) {
          failed += 1
          consecutiveFailures += 1
          this.log(`正文同步失败（UID ${uid}）：${describeError(error)}`)
          // 断网等持续失败：不要空跑整个范围。
          if (consecutiveFailures >= BODY_SYNC_FAILURE_LIMIT) {
            terminal = 'error'
            errorText = `连续 ${consecutiveFailures} 封下载失败：${describeError(error)}`
            break
          }
        }
        if (this.disposed || task.cancelled) {
          terminal = 'cancelled'
          break
        }
        const progress = this.bodyProgressOf(
          task,
          'running',
          done,
          uids.length,
          failed,
        )
        this.bodyStates.set(accountId, progress)
        this.emitBodyProgress(progress)
      }
    } catch (error) {
      terminal = 'error'
      errorText = describeError(error)
    } finally {
      if (this.bodyTasks.get(accountId) === task) {
        this.bodyTasks.delete(accountId)
      }
      const current = this.bodyStates.get(accountId)
      if (current?.taskId === task.taskId) {
        this.bodyStates.delete(accountId)
      }
      // 生命周期结束时不再通知页面；终态 exactly-once。
      if (!this.disposed) {
        const type =
          task.cancelled && terminal !== 'error' ? 'cancelled' : terminal
        this.emitBodyProgress(
          this.bodyProgressOf(
            task,
            type,
            done,
            uids.length,
            failed,
            errorText,
          ),
        )
      }
      this.log(
        `正文同步结束（${folder}）：完成 ${done}/${uids.length}，失败 ${failed}`,
      )
    }
  }

  private bodyProgressOf(
    task: BodyTask,
    type: BodySyncProgress['type'],
    done: number,
    total: number,
    failed: number,
    error?: string,
  ): BodySyncProgress {
    return {
      type,
      taskId: task.taskId,
      seq: ++this.bodyEventSeq,
      accountId: task.accountId,
      folder: task.folder,
      scope: task.scope,
      done,
      total,
      failed,
      ...(error ? { error } : {}),
    }
  }

  private emitBodyProgress(progress: BodySyncProgress): void {
    if (!this.onBodySyncProgress) return
    try {
      this.onBodySyncProgress(progress)
    } catch (error) {
      this.log(`正文同步进度通知失败：${describeError(error)}`)
    }
  }

  private startHistoryBackfill(account: MailAccount): void {
    if (this.disposed || this.historyTasks.has(account.id)) return
    const task = this.runHistoryBackfill(account.id)
    this.historyTasks.set(account.id, task)
    void task
      .finally(() => {
        if (this.historyTasks.get(account.id) === task) {
          this.historyTasks.delete(account.id)
        }
      })
      .catch(() => undefined)
  }

  /**
   * 历史回填：每批 50 封只取摘要，批间停 2 秒。只处理 INBOX；
   * 进度由本地最小 UID 推导，重启后接着补，补完即退出。
   */
  private async runHistoryBackfill(accountId: string): Promise<void> {
    while (!this.disposed) {
      const account = this.accounts.get(accountId)
      if (!account?.enabled) return
      // 增量同步优先；回填不占用 syncing 状态，避免 UI 长时间显示同步中。
      if (this.syncing.has(accountId)) {
        await sleep(this.historySyncWaitMs)
        continue
      }
      let nextBeforeUid: number | null
      try {
        const beforeUid = await this.store.minUid(accountId, 'INBOX')
        if (beforeUid === null) return
        const connection = await this.connection(accountId)
        if (!connection) return
        const result = await backfillFolder(
          connection,
          this.store,
          accountId,
          'INBOX',
          beforeUid,
          {
            batchSize: HISTORY_BATCH_SIZE,
            log: (message) => this.log(`[${account.label}] ${message}`),
          },
        )
        nextBeforeUid = result.nextBeforeUid
      } catch (error) {
        if (!this.disposed) {
          this.log(
            `账号「${account.label}」历史回填失败：${describeError(error)}`,
          )
        }
        return
      }
      if (nextBeforeUid === null) {
        if (!this.disposed) {
          this.log(`账号「${account.label}」历史回填完成`)
        }
        return
      }
      await sleep(this.historyBatchDelayMs)
    }
  }

  /** 密钥环不可用时按“没有密码”处理，不让整个引擎启动失败。 */
  private async secretOf(key: string): Promise<string | null> {
    try {
      return await this.secrets.get(key)
    } catch {
      return null
    }
  }

  /** 页面事件失败不能影响同步本身。 */
  private emitSyncState(accountId: string, syncing: boolean): void {
    if (!this.onSyncState) return
    try {
      this.onSyncState(accountId, syncing)
    } catch (error) {
      this.log(`同步状态通知失败：${describeError(error)}`)
    }
  }

  private async notifySynced(outcomes: AccountSyncOutcome[]): Promise<void> {
    if (!this.onSynced) return
    try {
      await this.onSynced(outcomes)
    } catch (error) {
      this.log(`同步后刷新列表失败：${describeError(error)}`)
    }
  }
}

/** 页面元数据只复制明确字段，避免未来给 MailAccount 加内部字段时外泄。 */
function accountInfoOf(
  account: MailAccount,
): Omit<MailAccountInfo, 'hasPassword' | 'hasSmtpPassword'> {
  return {
    id: account.id,
    label: account.label,
    email: account.email,
    ...(account.displayName ? { displayName: account.displayName } : {}),
    imap: { ...account.imap },
    ...(account.smtp ? { smtp: { ...account.smtp } } : {}),
    enabled: account.enabled,
    ...(account.sync ? { sync: { ...account.sync } } : {}),
  }
}

/** 账号端点变化即重建连接；不记录密码。 */
function signatureOf(account: MailAccount): string {
  return JSON.stringify({
    enabled: account.enabled,
    imap: account.imap,
  })
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}

/** 极简同步日志：串行 append，超过 1MB 轮转一次，写失败静默。 */
class SyncLogger {
  private queue: Promise<void> = Promise.resolve()
  private size = 0
  private initialized = false

  private readonly file: string

  constructor(file: string) {
    this.file = file
  }

  init(): Promise<void> {
    if (this.initialized) return this.queue
    this.initialized = true
    this.queue = stat(this.file)
      .then((info) => {
        this.size = info.size
      })
      .catch(() => undefined)
    return this.queue
  }

  write(message: string): void {
    const line = `${new Date().toISOString()} ${message}\n`
    this.queue = this.queue.then(async () => {
      try {
        if (this.size > MAX_LOG_BYTES) {
          await rename(this.file, `${this.file}.1`).catch(() => undefined)
          this.size = 0
        }
        await mkdir(dirname(this.file), { recursive: true })
        await appendFile(this.file, line, 'utf-8')
        this.size += Buffer.byteLength(line)
      } catch {
        // 日志失败不影响同步。
      }
    })
  }

  close(): Promise<void> {
    return this.queue
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}
