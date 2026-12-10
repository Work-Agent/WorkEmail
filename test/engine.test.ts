import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MailEngine, type MailEngineOptions } from '../src/logic/engine'
import type { BodySyncProgress, CachedBody } from '../src/shared/types'
import type { ImapConnection } from '../src/logic/sync/connection'
import { BodyCache } from '../src/logic/store/body-cache'
import { SqliteMailStore } from '../src/logic/store/sqlite-store'
import { FIRST_SYNC_WINDOW } from '../src/logic/sync/sync'
import { accountOf, summaryOf } from './fixtures'
import { FakeClient, FakeConnection, fakeMessage } from './fake-imap'

const WORKER_URL = new URL(
  '../src/logic/store/sqlite-worker.ts',
  import.meta.url,
)

class FakeSettings {
  accounts: unknown = []
  fail = false

  async get<T>(key: string, fallback: T): Promise<T> {
    if (this.fail) throw new Error('settings unavailable')
    return (key === 'accounts' ? this.accounts : fallback) as T
  }
}

class FakeSecrets {
  readonly passwords = new Map<string, string>()

  async get(key: string): Promise<string | null> {
    return this.passwords.get(key) ?? null
  }
}

/** 正文缓存文件的最小合法内容；写入后供核对逻辑确认文件存在。 */
function cachedBodyOf(text: string): CachedBody {
  return {
    schema: 2,
    uidValidity: 100,
    text,
    textTruncated: false,
    htmlTruncated: false,
    fetchedAt: 1,
  }
}

type EngineOverrides = Partial<
  Pick<
    MailEngineOptions,
    | 'createConnection'
    | 'historyBatchDelayMs'
    | 'historySyncWaitMs'
    | 'watchInbox'
    | 'onBodySyncProgress'
    | 'bodySyncSyncWaitMs'
  >
>

async function withEngine(
  run: (
    engine: MailEngine,
    settings: FakeSettings,
    secrets: FakeSecrets,
    dataDir: string,
  ) => Promise<void>,
  overrides: EngineOverrides = {},
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), 'email-engine-'))
  const settings = new FakeSettings()
  const secrets = new FakeSecrets()
  const store = new SqliteMailStore({ dataDir, workerUrl: WORKER_URL })
  store.attachBodyCache(new BodyCache({ root: dataDir }))
  const engine = new MailEngine({
    store,
    dataDir,
    settings,
    secrets,
    ...overrides,
  })
  try {
    await run(engine, settings, secrets, dataDir)
  } finally {
    await engine.dispose()
    await rm(dataDir, { recursive: true, force: true })
  }
}

test('无账号：ready 完成、无连接、dispose 幂等', async () => {
  await withEngine(async (engine) => {
    engine.start()
    await engine.ready()
    assert.deepEqual(engine.enabledAccounts(), [])
    assert.equal(await engine.connection('acc-1'), null)
    await engine.dispose()
    await engine.dispose()
  })
})

test('无密码账号：可列出，但连接为 null 并写日志', async () => {
  await withEngine(async (engine, settings, _secrets, dataDir) => {
    settings.accounts = [accountOf()]
    engine.start()
    await engine.ready()
    assert.equal(engine.enabledAccounts().length, 1)
    assert.equal(await engine.connection('acc-1'), null)
    await engine.dispose()
    const log = await readFile(join(dataDir, 'logs', 'sync.log'), 'utf-8')
    assert.ok(log.includes('缺少 IMAP 密码'))
  })
})

test('reload 重新读取账号配置', async () => {
  await withEngine(async (engine, settings) => {
    assert.deepEqual(engine.enabledAccounts(), [])

    settings.accounts = [accountOf()]
    await engine.reload()
    assert.equal(engine.enabledAccounts().length, 1)

    settings.accounts = [accountOf({ enabled: false })]
    await engine.reload()
    assert.deepEqual(engine.enabledAccounts(), [])
  })
})

test('账号从配置移除后清理本地缓存', async () => {
  await withEngine(async (engine, settings, _secrets, dataDir) => {
    settings.accounts = [accountOf()]
    await engine.reload()

    const cacheDir = join(dataDir, 'cache', 'acc-1')
    await mkdir(join(cacheDir, 'folders', 'INBOX'), { recursive: true })
    await writeFile(join(cacheDir, 'folders', 'INBOX', 'index.json'), '{}')

    settings.accounts = []
    await engine.reload()

    await assert.rejects(stat(cacheDir), { code: 'ENOENT' })
  })
})

test('初始化失败时 ready 仍然 resolve', async () => {
  await withEngine(async (engine, settings, _secrets, dataDir) => {
    settings.fail = true
    engine.start()
    await engine.ready()
    assert.deepEqual(engine.enabledAccounts(), [])
    await engine.dispose()
    const log = await readFile(join(dataDir, 'logs', 'sync.log'), 'utf-8')
    assert.ok(log.includes('邮件引擎初始化失败'))
  })
})

test('设置变化时关闭旧连接并记录密码更新', async () => {
  await withEngine(async (engine, settings, secrets, dataDir) => {
    settings.accounts = [accountOf()]
    secrets.passwords.set('account:acc-1:imap', 'old-password')
    await engine.reload()

    secrets.passwords.set('account:acc-1:imap', 'new-password')
    await engine.reload()
    await engine.dispose()

    const log = await readFile(join(dataDir, 'logs', 'sync.log'), 'utf-8')
    assert.ok(log.includes('密码已更新'))
    assert.ok(!log.includes('old-password'))
    assert.ok(!log.includes('new-password'))
  })
})

test('首次同步只拉标题并回填历史；正文不自动预取', async () => {
  const messages = Array.from({ length: 120 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)
  const prefetched: number[] = []
  await withEngine(
    async (engine, settings, secrets) => {
      settings.accounts = [
        accountOf({
          imap: {
            host: '127.0.0.1',
            port: 1,
            secure: false,
            starttls: false,
            login: 'me@example.com',
          },
        }),
      ]
      secrets.passwords.set('account:acc-1:imap', 'password')
      engine.setBodyPrefetcher(async (ref) => {
        prefetched.push(ref.uid)
      })
      await engine.reload()

      const [first] = await engine.sync('acc-1')
      assert.equal(first?.added, FIRST_SYNC_WINDOW)
      // 首次同步只拉最近 50 封标题；正文等用户手动同步或打开邮件。
      assert.deepEqual(prefetched, [])

      // 历史回填在后台把其余 70 封标题补齐，同样不读取正文。
      await waitFor(async () => {
        const rows = await engine.store.listMessages('acc-1', 'INBOX')
        return rows.length === 120
      })
      assert.deepEqual(prefetched, [])

      // 新邮件只同步标题，不再读取正文。
      client.messages.set(121, fakeMessage(121))
      client.serverUidNext = 122
      const [incremental] = await engine.sync('acc-1')
      assert.equal(incremental?.added, 1)
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.deepEqual(prefetched, [])
    },
    {
      createConnection: () =>
        new FakeConnection(client) as unknown as ImapConnection,
      watchInbox: false,
      historyBatchDelayMs: 0,
      historySyncWaitMs: 0,
    },
  )
})

test('loadMoreHistory 按需向前补一批历史，不改同步游标', async () => {
  const messages = Array.from({ length: 100 }, (_, index) =>
    fakeMessage(index + 1),
  )
  const client = new FakeClient(100, messages)
  await withEngine(
    async (engine, settings, secrets) => {
      settings.accounts = [
        accountOf({
          imap: {
            host: '127.0.0.1',
            port: 1,
            secure: false,
            starttls: false,
            login: 'me@example.com',
          },
        }),
      ]
      secrets.passwords.set('account:acc-1:imap', 'password')
      await engine.reload()

      // 预置最近 50 封，模拟首次同步窗口；不触发 firstSync 的后台回填。
      await engine.store.upsertFolder({
        accountId: 'acc-1',
        name: 'INBOX',
        uidValidity: 100,
        uidNext: 101,
        totalCount: 100,
        unreadCount: 0,
      })
      await engine.store.upsertMessages(
        messages.slice(50).map((message) => summaryOf({ uid: message.uid })),
      )

      const result = await engine.loadMoreHistory('acc-1', 'INBOX')
      assert.deepEqual(result, { added: 50, hasMore: false })
      assert.equal(
        (await engine.store.listMessages('acc-1', 'INBOX')).length,
        100,
      )
      // 回填只补本地索引，不推进增量同步游标。
      assert.equal(
        (await engine.store.getFolder('acc-1', 'INBOX'))?.uidNext,
        101,
      )
    },
    {
      createConnection: () =>
        new FakeConnection(client) as unknown as ImapConnection,
      watchInbox: false,
    },
  )
})

test('syncBodies 按时间倒序逐封下载并发送进度与终态', async () => {
  const calls: number[] = []
  const events: BodySyncProgress[] = []
  await withEngine(
    async (engine, settings, _secrets, dataDir) => {
      settings.accounts = [accountOf()]
      await engine.reload()
      await engine.store.upsertMessages([
        summaryOf({ uid: 1, date: 1_000 }),
        summaryOf({ uid: 2, date: 2_000 }),
        summaryOf({ uid: 3, date: 3_000 }),
      ])
      // 已缓存要同时有文件和 DB 标记；只有标记会被同步前核对重置。
      await new BodyCache({ root: dataDir }).write(
        { accountId: 'acc-1', folder: 'INBOX', uid: 3 },
        cachedBodyOf('已缓存'),
      )
      await engine.store.setBodyCache(
        { accountId: 'acc-1', folder: 'INBOX', uid: 3 },
        true,
        128,
      )
      engine.setBodyPrefetcher(async (ref) => {
        calls.push(ref.uid)
      })

      const result = await engine.syncBodies('acc-1', 'INBOX', 'recent50')
      assert.equal(result.total, 2)
      await waitFor(() => events.some((event) => event.type === 'done'))

      // 已缓存正文的 UID 3 跳过；其余按日期倒序。
      assert.deepEqual(calls, [2, 1])
      assert.deepEqual(
        events.map((event) => [
          event.type,
          event.done,
          event.total,
          event.failed,
        ]),
        [
          ['running', 0, 2, 0],
          ['running', 1, 2, 0],
          ['running', 2, 2, 0],
          ['done', 2, 2, 0],
        ],
      )
      // 终态 exactly-once，任务结束后快照为空。
      assert.equal(events.filter((event) => event.type === 'done').length, 1)
      assert.equal((await engine.state()).bodySync.length, 0)
    },
    {
      onBodySyncProgress: (progress) => events.push(progress),
    },
  )
})

test('syncBodies 范围内没有待同步正文时返回 0 且不启动任务', async () => {
  const events: BodySyncProgress[] = []
  let called = 0
  await withEngine(
    async (engine, settings, _secrets, dataDir) => {
      settings.accounts = [accountOf()]
      await engine.reload()
      await engine.store.upsertMessages([
        summaryOf({ uid: 1, date: 1_000 }),
        summaryOf({ uid: 2, date: 2_000 }),
      ])
      const cache = new BodyCache({ root: dataDir })
      for (const uid of [1, 2]) {
        await cache.write(
          { accountId: 'acc-1', folder: 'INBOX', uid },
          cachedBodyOf(`已缓存 ${uid}`),
        )
        await engine.store.setBodyCache(
          { accountId: 'acc-1', folder: 'INBOX', uid },
          true,
          128,
        )
      }
      engine.setBodyPrefetcher(async () => {
        called += 1
      })

      assert.deepEqual(await engine.syncBodies('acc-1', 'INBOX', 'all'), {
        total: 0,
      })
      assert.equal(called, 0)
      assert.deepEqual(events, [])
      assert.deepEqual(engine.cancelBodySync('acc-1'), { cancelled: false })
    },
    {
      onBodySyncProgress: (progress) => events.push(progress),
    },
  )
})

test('正文同步前核对：缓存文件被手动删除的邮件重新纳入同步', async () => {
  const calls: number[] = []
  const events: BodySyncProgress[] = []
  await withEngine(
    async (engine, settings, _secrets, dataDir) => {
      settings.accounts = [accountOf()]
      await engine.reload()
      await engine.store.upsertMessages([
        summaryOf({ uid: 1, date: 1_000 }),
        summaryOf({ uid: 2, date: 2_000 }),
      ])
      const cache = new BodyCache({ root: dataDir })
      for (const uid of [1, 2]) {
        await cache.write(
          { accountId: 'acc-1', folder: 'INBOX', uid },
          cachedBodyOf(`正文 ${uid}`),
        )
        await engine.store.setBodyCache(
          { accountId: 'acc-1', folder: 'INBOX', uid },
          true,
          128,
        )
      }
      // 只删文件、不动 DB 标记：模拟用户在缓存目录手动清理。
      await cache.remove({ accountId: 'acc-1', folder: 'INBOX', uid: 2 })
      engine.setBodyPrefetcher(async (ref) => {
        calls.push(ref.uid)
      })

      const result = await engine.syncBodies('acc-1', 'INBOX', 'recent50')
      assert.equal(result.total, 1)
      await waitFor(() => events.some((event) => event.type === 'done'))
      // 文件仍在的 UID 1 继续跳过，被删的 UID 2 重新下载。
      assert.deepEqual(calls, [2])
      assert.equal(
        (await engine.store.getMessage({
          accountId: 'acc-1',
          folder: 'INBOX',
          uid: 2,
        }))?.bodyCached,
        false,
      )
      assert.equal(
        (await engine.store.getMessage({
          accountId: 'acc-1',
          folder: 'INBOX',
          uid: 1,
        }))?.bodyCached,
        true,
      )
    },
    {
      onBodySyncProgress: (progress) => events.push(progress),
    },
  )
})

test('syncBodies 运行中出现在 state，重复启动报错，取消后停止', async () => {
  const events: BodySyncProgress[] = []
  const calls: number[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await withEngine(
    async (engine, settings) => {
      settings.accounts = [accountOf()]
      await engine.reload()
      await engine.store.upsertMessages([
        summaryOf({ uid: 1, date: 1_000 }),
        summaryOf({ uid: 2, date: 2_000 }),
      ])
      engine.setBodyPrefetcher(async (ref) => {
        calls.push(ref.uid)
        await gate
      })

      assert.deepEqual(await engine.syncBodies('acc-1', 'INBOX', 'all'), {
        total: 2,
      })
      const snapshot = await engine.state()
      assert.equal(snapshot.bodySync.length, 1)
      assert.equal(snapshot.bodySync[0]?.type, 'running')
      assert.equal(snapshot.bodySync[0]?.total, 2)
      assert.equal(snapshot.bodySyncSeq, events[events.length - 1]?.seq)

      await assert.rejects(
        engine.syncBodies('acc-1', 'INBOX', 'all'),
        /正在同步正文/,
      )

      assert.deepEqual(engine.cancelBodySync('acc-1'), { cancelled: true })
      assert.equal(events[events.length - 1]?.type, 'cancelling')
      assert.deepEqual(engine.cancelBodySync('acc-1'), { cancelled: true })

      // 放行第一封：当前这封完成即退出，不再下载下一封。
      release()
      await waitFor(() =>
        events.some((event) => event.type === 'cancelled'),
      )
      const terminals = events.filter((event) => event.type === 'cancelled')
      assert.equal(terminals.length, 1)
      assert.equal(terminals[0]?.done, 1)
      assert.equal(terminals[0]?.total, 2)
      assert.deepEqual(calls, [2])
      assert.equal((await engine.state()).bodySync.length, 0)
      assert.deepEqual(engine.cancelBodySync('acc-1'), { cancelled: false })
    },
    {
      onBodySyncProgress: (progress) => events.push(progress),
    },
  )
})

test('syncBodies 单封失败后继续并计入 failed', async () => {
  const events: BodySyncProgress[] = []
  await withEngine(
    async (engine, settings) => {
      settings.accounts = [accountOf()]
      await engine.reload()
      await engine.store.upsertMessages([
        summaryOf({ uid: 1, date: 1_000 }),
        summaryOf({ uid: 2, date: 2_000 }),
        summaryOf({ uid: 3, date: 3_000 }),
      ])
      engine.setBodyPrefetcher(async (ref) => {
        if (ref.uid === 2) throw new Error('下载失败')
      })

      await engine.syncBodies('acc-1', 'INBOX', 'all')
      await waitFor(() => events.some((event) => event.type === 'done'))
      const terminals = events.filter((event) => event.type === 'done')
      assert.equal(terminals.length, 1)
      assert.equal(terminals[0]?.done, 2)
      assert.equal(terminals[0]?.failed, 1)
      assert.equal(terminals[0]?.total, 3)
    },
    {
      onBodySyncProgress: (progress) => events.push(progress),
    },
  )
})

test('syncBodies 连续失败 5 次后终止', async () => {
  const events: BodySyncProgress[] = []
  const calls: number[] = []
  await withEngine(
    async (engine, settings) => {
      settings.accounts = [accountOf()]
      await engine.reload()
      await engine.store.upsertMessages(
        Array.from({ length: 6 }, (_, index) =>
          summaryOf({ uid: index + 1, date: 1_000 + index }),
        ),
      )
      engine.setBodyPrefetcher(async (ref) => {
        calls.push(ref.uid)
        throw new Error('断网')
      })

      await engine.syncBodies('acc-1', 'INBOX', 'all')
      await waitFor(() => events.some((event) => event.type === 'error'))
      const terminals = events.filter((event) => event.type === 'error')
      assert.equal(terminals.length, 1)
      assert.equal(terminals[0]?.done, 0)
      assert.equal(terminals[0]?.failed, 5)
      assert.match(terminals[0]?.error ?? '', /连续 5 封下载失败/)
      // 第 6 封不再尝试。
      assert.equal(calls.length, 5)
      assert.equal((await engine.state()).bodySync.length, 0)
    },
    {
      onBodySyncProgress: (progress) => events.push(progress),
    },
  )
})

test('dispose 取消进行中的正文同步且不发终态', async () => {
  const events: BodySyncProgress[] = []
  const calls: number[] = []
  await withEngine(async (engine, settings) => {
    settings.accounts = [accountOf()]
    await engine.reload()
    await engine.store.upsertMessages(
      Array.from({ length: 20 }, (_, index) =>
        summaryOf({ uid: index + 1, date: 1_000 + index }),
      ),
    )
    engine.setBodyPrefetcher(async (ref) => {
      calls.push(ref.uid)
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    assert.deepEqual(await engine.syncBodies('acc-1', 'INBOX', 'all'), {
      total: 20,
    })
    await engine.dispose()
    const afterDispose = calls.length
    assert.ok(afterDispose < 20)

    await new Promise((resolve) => setTimeout(resolve, 100))
    // 退出收尾后不再继续下载，也不向页面发终态。
    assert.equal(calls.length, afterDispose)
    assert.equal(
      events.some(
        (event) =>
          event.type === 'done' ||
          event.type === 'cancelled' ||
          event.type === 'error',
      ),
      false,
    )
    await assert.rejects(
      engine.syncBodies('acc-1', 'INBOX', 'all'),
      /邮件引擎已停止/,
    )
  }, {
    onBodySyncProgress: (progress) => events.push(progress),
  })
})

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待条件超时')
}
