// ─── SQLite 主进程代理（P1） ────────────────────────────────────────
//
// DatabaseSync 只在 sqlite-worker.ts 里运行；本类负责：
//   - 串行请求队列（一次只有一个 SQL 在 worker 里执行）
//   - UI 查询 2s / 搜索 5s / 写操作 15s / 初始化 10s 超时
//   - 超时或 worker 崩溃时 terminate 并重建，失败请求立即报错
//   - 启动 integrity_check 失败时隔离损坏库并重建一次
//   - 事务提交后清理正文缓存文件（DB 标记由 worker 负责）
//
// 所有路径、SQL 与数据库句柄都留在逻辑层，不暴露给页面或模型。

import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { BodyCacheLike } from './body-cache'
import type {
  AttachmentRow,
  Cursor,
  FolderState,
  FolderSyncBatch,
  LargeAttachmentSaveRow,
  MailQuery,
  MailRef,
  MailSummary,
  MessageResourceInput,
  MessageResourceKind,
  MessageResourceRow,
  MessageRow,
  Page,
  StoreStats,
} from './store'
import type { MailAccount } from '../../shared/types'
import type {
  ApplyResult,
  WorkerOp,
  WorkerResponse,
} from './sqlite-worker'
import type { SqliteExecutor } from './local-store'

export interface SqliteStoreTimeouts {
  ui: number
  search: number
  write: number
  init: number
}

export const DEFAULT_STORE_TIMEOUTS: SqliteStoreTimeouts = {
  ui: 2000,
  search: 5000,
  write: 15000,
  init: 10000,
}

export class StoreError extends Error {
  readonly corrupt: boolean

  constructor(message: string, options?: { corrupt?: boolean }) {
    super(message)
    this.name = 'StoreError'
    this.corrupt = options?.corrupt ?? false
  }
}

export class StoreTimeoutError extends StoreError {
  constructor(message = '存储响应超时') {
    super(message)
    this.name = 'StoreTimeoutError'
  }
}

export interface SqliteMailStoreOptions {
  /** 插件数据目录；数据库固定为 <dataDir>/mail.db。 */
  dataDir: string
  /** 测试可指向 sqlite-worker.ts；生产默认同目录 sqlite-worker.js。 */
  workerUrl?: URL | string
  workerFactory?: () => Worker
  timeouts?: Partial<SqliteStoreTimeouts>
}

interface QueuedRequest {
  op: WorkerOp
  payload: unknown
  timeout: number
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  generation: number
}

export class SqliteMailStore implements SqliteExecutor {
  private readonly dbPath: string
  private readonly workerUrl: URL | string | undefined
  private readonly workerFactory: (() => Worker) | undefined
  private readonly timeouts: SqliteStoreTimeouts

  private worker: Worker | null = null
  private workerReady: Promise<void> | null = null
  private generation = 0
  private nextId = 0

  private readonly queue: QueuedRequest[] = []
  private readonly pending = new Map<number, PendingRequest>()
  private activeId: number | null = null
  private pumping = false

  private initialized = false
  private closed = false
  private bodyCache: BodyCacheLike | null = null

  constructor(options: SqliteMailStoreOptions) {
    this.dbPath = join(options.dataDir, 'mail.db')
    this.workerUrl = options.workerUrl
    this.workerFactory = options.workerFactory
    this.timeouts = { ...DEFAULT_STORE_TIMEOUTS, ...options.timeouts }
  }

  /** 正文缓存由组合根创建后注入；store 不负责它的生命周期。 */
  attachBodyCache(cache: BodyCacheLike | null): void {
    this.bodyCache = cache
  }

  async init(): Promise<void> {
    if (this.initialized) return
    mkdirSync(dirname(this.dbPath), { recursive: true })
    try {
      await this.ensureWorker()
    } catch (error) {
      if (!(error instanceof StoreError) || !error.corrupt) throw error
      // 损坏库只隔离一次；第二次仍失败说明不是文件问题，向上抛出。
      this.quarantineDatabase()
      await this.ensureWorker()
    }
    this.initialized = true
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const worker = this.worker
    this.worker = null
    this.workerReady = null
    this.generation++
    this.activeId = null
    this.rejectQueue(new StoreError('存储已关闭'))
    this.failPending(new StoreError('存储已关闭'))
    // terminate 会等 worker 退出；SQLite 的 WAL 在进程退出后可安全恢复。
    if (worker) await worker.terminate().catch(() => undefined)
  }

  // ─── MailStore ─────────────────────────────────────────────────

  syncAccounts(accounts: MailAccount[]): Promise<void> {
    return this.request<void>('syncAccounts', accounts)
  }

  upsertFolder(state: FolderState): Promise<void> {
    return this.request<void>('upsertFolder', state)
  }

  getFolder(accountId: string, folder: string): Promise<FolderState | null> {
    return this.request<FolderState | null>('getFolder', { accountId, folder })
  }

  listFolders(accountId: string): Promise<FolderState[]> {
    return this.request<FolderState[]>('listFolders', { accountId })
  }

  setFolderCounts(
    accountId: string,
    folder: string,
    counts: { totalCount: number; unreadCount: number },
  ): Promise<void> {
    return this.request<void>('setFolderCounts', {
      accountId,
      folder,
      totalCount: counts.totalCount,
      unreadCount: counts.unreadCount,
    })
  }

  async applyFolderSync(batch: FolderSyncBatch): Promise<void> {
    const result = await this.request<ApplyResult>('applyFolderSync', batch)
    await this.removeCachedBodies(result?.resetRefs ?? [])
  }

  async upsertMessages(rows: MessageRow[]): Promise<void> {
    const result = await this.request<ApplyResult>('upsertMessages', rows)
    await this.removeCachedBodies(result?.resetRefs ?? [])
  }

  updateFlags(
    ref: MailRef,
    flags: string[],
    modseq?: number,
  ): Promise<void> {
    return this.request<void>('updateFlags', {
      ref,
      flags,
      ...(modseq !== undefined ? { modseq } : {}),
    })
  }

  syncReadState(
    accountId: string,
    folder: string,
    unreadUids: number[],
  ): Promise<number> {
    return this.request<number>('syncReadState', {
      accountId,
      folder,
      unreadUids,
    })
  }

  getMessage(ref: MailRef): Promise<MessageRow | null> {
    return this.request<MessageRow | null>('getMessage', ref)
  }

  getDeletedMessage(ref: MailRef): Promise<MessageRow | null> {
    return this.request<MessageRow | null>('getDeletedMessage', ref)
  }

  listMessages(accountId: string, folder: string): Promise<MessageRow[]> {
    return this.request<MessageRow[]>('listMessages', { accountId, folder })
  }

  listMessagesByUids(
    accountId: string,
    folder: string,
    uids: number[],
  ): Promise<MessageRow[]> {
    return this.request<MessageRow[]>('listMessagesByUids', {
      accountId,
      folder,
      uids,
    })
  }

  minUid(accountId: string, folder: string): Promise<number | null> {
    return this.request<number | null>('minUid', { accountId, folder })
  }

  listMessagesMissingBodyText(limit: number): Promise<MessageRow[]> {
    return this.request<MessageRow[]>('listMessagesMissingBodyText', { limit })
  }

  listUidsNeedingBody(
    accountId: string,
    folder: string,
    limit?: number,
  ): Promise<number[]> {
    return this.request<number[]>(
      'listUidsNeedingBody',
      { accountId, folder, ...(limit !== undefined ? { limit } : {}) },
      this.timeouts.search,
    )
  }

  bodySyncPlan(
    accountId: string,
    folder: string,
  ): Promise<{ recent50: number; recent200: number; all: number }> {
    return this.request(
      'bodySyncPlan',
      { accountId, folder },
      this.timeouts.search,
    )
  }

  listDeletedRefs(accountId: string, folder: string): Promise<MailRef[]> {
    return this.request<MailRef[]>('listDeletedRefs', { accountId, folder })
  }

  listFolder(
    accountId: string,
    folder: string,
    cursor?: Cursor,
    limit?: number,
  ): Promise<Page<MailSummary>> {
    return this.request<Page<MailSummary>>('listFolder', {
      accountId,
      folder,
      ...(cursor ? { cursor } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
  }

  search(query: MailQuery): Promise<Page<MailSummary>> {
    return this.request<Page<MailSummary>>('search', query, this.timeouts.search)
  }

  async removeMessages(
    refs: MailRef[],
    mode: 'soft' | 'expunge',
  ): Promise<void> {
    await this.request<void>('removeMessages', { refs, mode })
    if (mode === 'expunge') await this.removeCachedBodies(refs)
  }

  async resetFolder(
    accountId: string,
    folder: string,
    uidValidity: number,
  ): Promise<void> {
    await this.request<void>('resetFolder', { accountId, folder, uidValidity })
    await this.bodyCache?.removeFolder(accountId, folder).catch(() => undefined)
  }

  async removeAccount(accountId: string): Promise<void> {
    await this.request<void>('removeAccount', { accountId })
    await this.bodyCache?.removeAccount(accountId).catch(() => undefined)
  }

  setBodyCache(ref: MailRef, cached: boolean, bytes: number): Promise<void> {
    return this.request<void>('setBodyCache', { ref, cached, bytes })
  }

  /**
   * 核对 DB 标记与磁盘缓存文件：标记为已缓存但文件不存在（被手动删除）
   * 的邮件重置为未缓存，让「正文同步」重新收录。返回重置的封数。
   */
  async reconcileBodyCache(
    accountId?: string,
    folder?: string,
  ): Promise<number> {
    if (!this.bodyCache) return 0
    const refs = await this.request<MailRef[]>('listBodyCachedRefs', {
      ...(accountId ? { accountId } : {}),
      ...(folder ? { folder } : {}),
    })
    if (refs.length === 0) return 0
    // 同一文件夹只读一次目录；不同文件夹的缓存目录互不影响。
    const byFolder = new Map<
      string,
      { accountId: string; folder: string; uids: number[] }
    >()
    for (const ref of refs) {
      const key = `${ref.accountId}\u0000${ref.folder}`
      const group = byFolder.get(key)
      if (group) group.uids.push(ref.uid)
      else {
        byFolder.set(key, {
          accountId: ref.accountId,
          folder: ref.folder,
          uids: [ref.uid],
        })
      }
    }
    const missing: MailRef[] = []
    for (const group of byFolder.values()) {
      let onDisk: Set<number>
      try {
        onDisk = new Set(
          await this.bodyCache.listBodyUids(group.accountId, group.folder),
        )
      } catch {
        // 目录暂时不可读时保留现有标记，等下次核对再处理。
        continue
      }
      for (const uid of group.uids) {
        if (!onDisk.has(uid)) {
          missing.push({
            accountId: group.accountId,
            folder: group.folder,
            uid,
          })
        }
      }
    }
    if (missing.length === 0) return 0
    return this.request<number>('resetBodyCacheFlagsFor', { refs: missing })
  }

  resetBodyCacheFlags(accountId?: string): Promise<number> {
    return this.request<number>('resetBodyCacheFlags', {
      ...(accountId ? { accountId } : {}),
    })
  }

  setBodyText(ref: MailRef, text: string): Promise<void> {
    return this.request<void>('setBodyText', { ref, text })
  }

  upsertAttachments(ref: MailRef, items: AttachmentRow[]): Promise<void> {
    return this.request<void>('upsertAttachments', { ref, items })
  }

  listAttachments(ref: MailRef): Promise<AttachmentRow[]> {
    return this.request<AttachmentRow[]>('listAttachments', ref)
  }

  setAttachmentSaved(
    ref: MailRef,
    part: string,
    savedPath: string,
    contentSha256?: string,
  ): Promise<void> {
    return this.request<void>('setAttachmentSaved', {
      ref,
      part,
      savedPath,
      ...(contentSha256 ? { contentSha256 } : {}),
    })
  }

  listLargeAttachmentSaves(
    ref: MailRef,
  ): Promise<LargeAttachmentSaveRow[]> {
    return this.request<LargeAttachmentSaveRow[]>(
      'listLargeAttachmentSaves',
      ref,
    )
  }

  setLargeAttachmentSaved(input: {
    ref: MailRef
    itemId: string
    filename: string
    size: number
    savedPath: string
    contentSha256?: string
  }): Promise<void> {
    return this.request<void>('setLargeAttachmentSaved', input)
  }

  listResources(
    ref: MailRef,
    kind?: MessageResourceKind,
  ): Promise<MessageResourceRow[]> {
    return this.request<MessageResourceRow[]>('listResources', {
      ref,
      ...(kind ? { kind } : {}),
    })
  }

  upsertResources(
    ref: MailRef,
    items: MessageResourceInput[],
  ): Promise<void> {
    return this.request<void>('upsertResources', { ref, items })
  }

  listResourcesBySavedPath(
    savedPath: string,
  ): Promise<MessageResourceRow[]> {
    return this.request<MessageResourceRow[]>(
      'listResourcesBySavedPath',
      { savedPath },
    )
  }

  listResourcesByContentHash(
    contentSha256: string,
  ): Promise<MessageResourceRow[]> {
    return this.request<MessageResourceRow[]>(
      'listResourcesByContentHash',
      { contentSha256 },
    )
  }

  migrateMessage(
    fromRef: MailRef,
    toRef: MailRef,
    uidValidity: number,
  ): Promise<void> {
    return this.request<void>('migrateMessage', {
      fromRef,
      toRef,
      uidValidity,
    })
  }

  async stats(): Promise<StoreStats> {
    const stats = await this.request<StoreStats>('stats', null)
    const bodyCacheBytes = this.bodyCache
      ? await this.bodyCache.size().catch(() => 0)
      : 0
    return { ...stats, bodyCacheBytes }
  }

  // ─── 通用执行器（LocalStore 使用） ─────────────────────────────

  request<T>(op: WorkerOp, payload: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) {
      return Promise.reject(new StoreError('存储已关闭'))
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        op,
        payload,
        timeout: timeoutMs ?? this.timeoutFor(op),
        resolve: (value) => resolve(value as T),
        reject,
      })
      void this.pump()
    })
  }

  // ─── worker 生命周期 ───────────────────────────────────────────

  private ensureWorker(): Promise<void> {
    if (this.closed) return Promise.reject(new StoreError('存储已关闭'))
    if (!this.workerReady) {
      this.workerReady = this.startWorker().catch((error: unknown) => {
        this.workerReady = null
        throw error
      })
    }
    return this.workerReady
  }

  private async startWorker(): Promise<void> {
    const worker = this.createWorker()
    const generation = ++this.generation
    this.worker = worker
    worker.on('message', (message: WorkerResponse) =>
      this.onMessage(generation, message),
    )
    worker.on('error', (error) => this.onWorkerError(generation, error))
    worker.on('exit', (code) => this.onWorkerExit(generation, code))
    try {
      await this.dispatchDirect(
        worker,
        generation,
        'init',
        { dbPath: this.dbPath },
        this.timeouts.init,
      )
    } catch (error) {
      if (this.worker === worker) {
        this.worker = null
        this.workerReady = null
        this.generation++
      }
      await worker.terminate().catch(() => undefined)
      if (error instanceof StoreError) throw error
      throw new StoreError(
        `存储初始化失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private createWorker(): Worker {
    if (this.workerFactory) return this.workerFactory()
    const url =
      this.workerUrl ?? new URL('./sqlite-worker.js', import.meta.url)
    return new Worker(url)
  }

  private dispatchDirect(
    worker: Worker,
    generation: number,
    op: WorkerOp,
    payload: unknown,
    timeout: number,
  ): Promise<unknown> {
    const id = ++this.nextId
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new StoreTimeoutError(`存储操作超时：${op}`))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer, generation })
      worker.postMessage({ id, op, payload })
    })
  }

  private onMessage(generation: number, message: WorkerResponse): void {
    if (generation !== this.generation) return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.ok) {
      pending.resolve(message.data)
    } else {
      pending.reject(
        new StoreError(message.error, { corrupt: message.corrupt }),
      )
    }
    if (this.activeId === message.id) {
      this.activeId = null
      void this.pump()
    }
  }

  private onWorkerError(generation: number, error: Error): void {
    if (generation !== this.generation) return
    void this.restartWorker(
      new StoreError(`存储进程异常：${error.message}`),
    )
  }

  private onWorkerExit(generation: number, code: number): void {
    if (generation !== this.generation) return
    if (this.closed) return
    void this.restartWorker(
      new StoreError(`存储进程已退出（code ${code}）`),
    )
  }

  private async restartWorker(reason: Error): Promise<void> {
    const worker = this.worker
    this.worker = null
    this.workerReady = null
    this.generation++
    this.activeId = null
    this.failPending(reason)
    this.rejectQueue(reason)
    if (worker) await worker.terminate().catch(() => undefined)
  }

  // ─── 串行队列 ─────────────────────────────────────────────────

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (!this.closed && this.activeId === null && this.queue.length > 0) {
        await this.ensureWorker()
        if (this.closed || this.activeId !== null || this.queue.length === 0) {
          break
        }
        const item = this.queue.shift()!
        this.dispatchQueued(item)
      }
    } catch (error) {
      this.rejectQueue(
        error instanceof Error ? error : new StoreError(String(error)),
      )
    } finally {
      this.pumping = false
    }
  }

  private dispatchQueued(item: QueuedRequest): void {
    const worker = this.worker
    if (!worker) {
      item.reject(new StoreError('存储尚未就绪'))
      return
    }
    const id = ++this.nextId
    this.activeId = id
    const timer = setTimeout(() => this.onTimeout(id), item.timeout)
    this.pending.set(id, {
      resolve: item.resolve,
      reject: item.reject,
      timer,
      generation: this.generation,
    })
    worker.postMessage({ id, op: item.op, payload: item.payload })
  }

  private onTimeout(id: number): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.reject(new StoreTimeoutError('存储响应超时，正在重启'))
    if (this.activeId === id) this.activeId = null
    void this.restartWorker(new StoreTimeoutError('存储响应超时，已重启'))
  }

  private failPending(reason: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(reason)
    }
    this.pending.clear()
  }

  private rejectQueue(reason: Error): void {
    const queued = this.queue.splice(0)
    for (const item of queued) item.reject(reason)
  }

  private timeoutFor(op: WorkerOp): number {
    switch (op) {
      case 'search':
      case 'contacts.search':
      case 'listUidsNeedingBody':
      case 'bodySyncPlan':
        return this.timeouts.search
      case 'applyFolderSync':
      case 'upsertMessages':
      case 'syncAccounts':
      case 'updateFlags':
      case 'syncReadState':
      case 'removeMessages':
      case 'resetFolder':
      case 'removeAccount':
      case 'setBodyCache':
      case 'resetBodyCacheFlagsFor':
      case 'setBodyText':
      case 'upsertAttachments':
      case 'setAttachmentSaved':
      case 'setLargeAttachmentSaved':
      case 'upsertResources':
      case 'migrateMessage':
      case 'upsertFolder':
      case 'contacts.save':
      case 'contacts.delete':
      case 'contacts.touch':
      case 'drafts.save':
      case 'drafts.delete':
        return this.timeouts.write
      case 'init':
        return this.timeouts.init
      default:
        return this.timeouts.ui
    }
  }

  // ─── 正文缓存清理 ─────────────────────────────────────────────

  private async removeCachedBodies(refs: MailRef[]): Promise<void> {
    if (!this.bodyCache || refs.length === 0) return
    await this.bodyCache.removeMany(refs).catch(() => undefined)
  }

  private quarantineDatabase(): void {
    if (this.dbPath === ':memory:' || !existsSync(this.dbPath)) return
    const stamp = Date.now()
    for (const suffix of ['', '-wal', '-shm']) {
      const source = `${this.dbPath}${suffix}`
      if (!existsSync(source)) continue
      try {
        renameSync(source, `${this.dbPath}.corrupt-${stamp}${suffix}`)
      } catch {
        // 隔离失败时仍尝试重建；下一次启动继续处理。
      }
    }
  }
}
