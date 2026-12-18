// ─── 激活期运行时 ───────────────────────────────────────────────────
//
// 宿主在 lifecycle.activate(scope) 时注入插件作用域；这里把引擎、存储、
// 正文传输与页面 API 装配成一个实例。命令不持有实例：运行时是模块级
// 单例，命令按需取用，停用时先摘除再收尾，避免后台任务写已关闭的库。
//
// 数据布局与旧插件一致（scope.dataDir / scope.tempDir 由宿主按插件 id
// 分配），旧库、设置、密钥与临时文件可以直接沿用。

import type { PluginScope } from '@work-studio/sdk'
import { ATTACHMENT_DIR_KEY } from './shared/types'
import { backfillLegacyBodyText } from './logic/body-backfill'
import { MailEngine } from './logic/engine'
import { EmailFiles } from './logic/files'
import {
  createEmailPageApi,
  type EmailPageApi,
} from './logic/page-api'
import { BodyCache } from './logic/store/body-cache'
import { LocalStore } from './logic/store/local-store'
import { SqliteMailStore } from './logic/store/sqlite-store'
import { EmailTransport } from './logic/transport'

export interface EmailRuntime {
  readonly api: EmailPageApi
  readonly engine: MailEngine
  readonly store: SqliteMailStore
  /** 联系人与草稿；资源适配器与助手删除命令共用。 */
  readonly local: LocalStore
  readonly transport: EmailTransport
  readonly files: EmailFiles
  dispose(): Promise<void>
}

let active: EmailRuntime | null = null

/** 命令入口：只有激活后才可用；停用期间一律拒绝。 */
export function requireRuntime(): EmailRuntime {
  if (!active) throw new Error('邮件插件尚未激活')
  return active
}

/** 宿主激活插件：建实例并启动后台同步。重复激活先收尾旧实例。 */
export async function activateEmailRuntime(
  scope: PluginScope,
): Promise<void> {
  if (active) await deactivateEmailRuntime()
  active = await createRuntime(scope)
}

/** 宿主停用插件：先摘除入口，再等引擎与 worker 收尾。 */
export async function deactivateEmailRuntime(): Promise<void> {
  const runtime = active
  active = null
  await runtime?.dispose()
}

async function createRuntime(scope: PluginScope): Promise<EmailRuntime> {
  const store = new SqliteMailStore({ dataDir: scope.dataDir })
  const local = new LocalStore(store)
  // 正文缓存不按容量淘汰：磁盘占用随邮件增长，由删除账号/文件夹时清理。
  const bodyCache = new BodyCache({ root: scope.dataDir })
  // 先完成旧正文/图片缓存迁移，再启动同步与对账，避免已缓存正文被误判缺失。
  await bodyCache.init()
  store.attachBodyCache(bodyCache)

  // 引擎与旧组合根使用同一套设置/密钥接口；scope 是同步内存视图，
  // 这里包成异步签名，页面 API 无需知道宿主的实现方式。
  const settings = {
    get: async <T>(key: string, fallback: T): Promise<T> =>
      scope.settings.get(key, fallback),
    set: async (key: string, value: unknown): Promise<void> => {
      scope.settings.set({ [key]: value })
    },
  }
  const secrets = {
    get: (key: string) => scope.secrets.get(key),
    set: (key: string, value: string | null) => scope.secrets.set(key, value),
    status: () => scope.secrets.availability(),
  }

  const engine = new MailEngine({
    store,
    dataDir: scope.dataDir,
    settings,
    secrets,
    onSynced: (outcomes) => {
      const refs = outcomes.flatMap((outcome) => outcome.refs)
      if (refs.length > 0) {
        // 事件绝不携带正文或凭证；页面收到后自行刷新状态与列表。
        scope.events.emit('mail:new', { count: refs.length, refs })
      }
    },
    onSyncState: (accountId, syncing) => {
      scope.events.emit('mail:sync', { accountId, syncing })
    },
    onBodySyncProgress: (progress) => {
      scope.events.emit('mail:bodies', progress)
    },
  })
  const transport = new EmailTransport({
    store,
    // 本地草稿不在 IMAP 索引里；资源适配器直接读草稿库。
    drafts: local,
    bodyCache,
    tempDir: scope.tempDir,
    accounts: () => engine.enabledAccounts(),
    account: (accountId) => engine.account(accountId),
    connection: (accountId) => engine.connection(accountId),
    // 每次下载都读最新设置：设置页保存后无需重启插件。
    attachmentDir: () => scope.settings.get(ATTACHMENT_DIR_KEY, ''),
    log: (message) => engine.log(message),
  })
  // 用户手动同步正文时，engine 通过这个入口逐封下载并更新搜索索引。
  engine.setBodyPrefetcher((ref) => transport.prefetch(ref))

  const files = new EmailFiles({
    tempDir: scope.tempDir,
    resolveInput: (token) => scope.files.resolveInput(token),
    resolveSave: (token) => scope.files.resolveSave(token),
  })
  // 宿主只分配 tempDir 路径，不保证目录存在；插件安装/更新还会清掉它。
  // 启动时先建好，写信附件、附件下载等落点不必再赌别处功能顺带创建。
  await files.ensureTempDir()
  const api = createEmailPageApi({
    engine,
    store,
    local,
    body: {
      payload: (ref) => transport.payloadOf(ref),
      payloadFast: (ref) => transport.payloadFastOf(ref),
      loadInlineImage: (ref, contentId) =>
        transport.loadInlineImage(ref, contentId),
    },
    bodyCache,
    dataDir: scope.dataDir,
    tempDir: scope.tempDir,
    files,
    largeAttachment: {
      saveTo: (ref, index, destination) =>
        transport.saveLargeAttachmentTo(ref, index, destination),
    },
    settings,
    secrets,
    log: (message) => engine.log(message),
    // 账号增删、文件夹枚举与手动同步后，页面和宿主侧栏需要重算计数。
    notifyListChanged: (event) => {
      scope.events.emit('mail:changed', event)
    },
    // 草稿增删与账号/文件夹变化无关，单独一个事件让页面只刷新草稿；
    // 详情页保存草稿后主界面的草稿计数也能即时更新。助手写草稿时
    // 事件带 openDraftId，主界面若已打开会载入该草稿供确认发送。
    notifyDraftsChanged: (event) => {
      scope.events.emit('mail:drafts', event ?? {})
    },
    // 助手写完草稿时把主界面拉到前台；旧宿主没有这个能力时只记录失败。
    openSelfPage: async (input) => {
      if (!scope.pages) throw new Error('宿主未提供页面打开能力')
      await scope.pages.open(input)
    },
    // 助手回复时详情页已打开的话宿主只激活标签、不更新 URL，
    // 需要插件事件通知页面立即取回复请求并弹出浮窗。
    notifyReplyRequested: (event) => {
      scope.events.emit('mail:reply', event)
    },
  })

  engine.start()
  // 存储就绪后补旧缓存里只有 HTML 的正文；失败不影响插件启动。
  void engine
    .ready()
    .then(() =>
      backfillLegacyBodyText(store, bodyCache, (message) =>
        engine.log(message),
      ),
    )
    .catch((error: unknown) => {
      engine.log(
        `旧缓存正文回填失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })

  let disposed = false
  return {
    api,
    engine,
    store,
    local,
    transport,
    files,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      await engine.dispose()
    },
  }
}
