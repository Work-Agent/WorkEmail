import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CachedBody } from '../src/shared/types'
import { BodyCache } from '../src/logic/store/body-cache'
import type { MailRef } from '../src/logic/store/store'

function bodyOf(text: string, uidValidity = 100): CachedBody {
  return {
    schema: 2,
    uidValidity,
    text,
    textTruncated: false,
    htmlTruncated: false,
    fetchedAt: 1,
  }
}

function refOf(uid: number): MailRef {
  return { accountId: 'acc-1', folder: 'INBOX', uid }
}

async function withCache(
  run: (cache: BodyCache, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'email-body-cache-'))
  const cache = new BodyCache({ root })
  await cache.init()
  try {
    await run(cache, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('写入后可读回；uidValidity 不一致返回 null', async () => {
  await withCache(async (cache) => {
    const bytes = await cache.write(refOf(1), bodyOf('正文'))
    assert.ok(bytes > 0)
    const cached = await cache.read(refOf(1), 100)
    assert.equal(cached?.text, '正文')
    assert.equal(await cache.read(refOf(1), 101), null)
    assert.ok((await cache.size()) > 0)
  })
})

test('写入不按容量淘汰：多封正文同时保留', async () => {
  await withCache(async (cache) => {
    await cache.write(refOf(1), bodyOf('第一封'))
    await cache.write(refOf(2), bodyOf('第二封'))
    assert.equal((await cache.read(refOf(1), 100))?.text, '第一封')
    assert.equal((await cache.read(refOf(2), 100))?.text, '第二封')
  })
})

test('removeMany / removeFolder 删除对应文件', async () => {
  await withCache(async (cache) => {
    await cache.write(refOf(1), bodyOf('一'))
    await cache.write(refOf(2), bodyOf('二'))
    await cache.removeMany([refOf(1)])
    assert.equal(await cache.read(refOf(1), 100), null)
    assert.ok(await cache.read(refOf(2), 100))
    await cache.removeFolder('acc-1', 'INBOX')
    assert.equal(await cache.read(refOf(2), 100), null)
  })
})

test('listBodyUids 只返回已完成的缓存文件，忽略临时文件与目录缺失', async () => {
  await withCache(async (cache, root) => {
    await cache.write(refOf(1), bodyOf('一'))
    await cache.write(refOf(2), bodyOf('二'))
    const bodies = join(
      root,
      'cache',
      'acc-1',
      'folders',
      'INBOX',
      'bodies',
    )
    // 写入中途的临时文件和无关文件都不算正文缓存。
    await writeFile(join(bodies, '3.json.123.tmp'), '{}')
    await writeFile(join(bodies, 'notes.txt'), 'x')

    assert.deepEqual((await cache.listBodyUids('acc-1', 'INBOX')).sort(), [
      1, 2,
    ])
    await cache.remove(refOf(1))
    assert.deepEqual(await cache.listBodyUids('acc-1', 'INBOX'), [2])
    // 从未写入或已整体删除的文件夹视为空。
    assert.deepEqual(await cache.listBodyUids('acc-1', 'Archive'), [])
  })
})

test('检测到 P0 index.json 时删除整个 cache 目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'email-body-cache-legacy-'))
  const legacy = join(root, 'cache', 'acc-1', 'folders', 'INBOX')
  await mkdir(join(legacy, 'bodies'), { recursive: true })
  await writeFile(join(legacy, 'index.json'), '{}')
  await writeFile(join(legacy, 'bodies', '1.json'), '{}')
  const cache = new BodyCache({ root })
  try {
    await cache.init()
    const cacheRoot = join(root, 'cache')
    const accounts = await readdir(cacheRoot).catch(() => [])
    assert.deepEqual(accounts, [])
    assert.equal(await cache.read(refOf(1), 100), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('usage 按账号统计字节与封数，clearAll 清空缓存', async () => {
  await withCache(async (cache) => {
    await cache.write(refOf(1), bodyOf('一'))
    await cache.write(
      { accountId: 'acc-2', folder: 'Sent', uid: 9 },
      bodyOf('二'),
    )
    const usage = await cache.usage()
    const first = usage.find((item) => item.dir === 'acc-1')
    const second = usage.find((item) => item.dir === 'acc-2')
    assert.ok(first && second)
    assert.equal(first.files, 1)
    assert.equal(second.files, 1)
    assert.ok(first.bytes > 0 && second.bytes > 0)
    assert.equal(
      await cache.size(),
      usage.reduce((total, item) => total + item.bytes, 0),
    )
    await cache.clearAll()
    assert.deepEqual(await cache.usage(), [])
    assert.equal(await cache.size(), 0)
    assert.equal(await cache.read(refOf(1), 100), null)
    // 清空后仍可继续写入。
    await cache.write(refOf(1), bodyOf('重写'))
    assert.equal((await cache.read(refOf(1), 100))?.text, '重写')
  })
})

test('写入使用原子临时文件，目录结构符合约定', async () => {
  await withCache(async (cache, root) => {
    await cache.write(refOf(7), bodyOf('原子'))
    const folderDir = join(root, 'cache', 'acc-1', 'folders', 'INBOX')
    const files = await readdir(join(folderDir, 'bodies'))
    assert.deepEqual(files, ['7.json'])
    const info = await stat(join(folderDir, 'folder.json'))
    assert.ok(info.isFile())
    const leftovers = files.filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })
})
