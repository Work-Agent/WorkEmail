import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  CachedBody,
  EmailInlineImage,
  RemoteImageCacheInput,
} from '../src/shared/types'
import { MAX_INLINE_IMAGE_BYTES } from '../src/shared/limits'
import { BodyCache, folderDirName } from '../src/logic/store/body-cache'
import type { MailRef } from '../src/logic/store/store'
import { PNG_BYTES } from './fixtures'

function bodyOf(text: string, uidValidity = 100): CachedBody {
  return {
    schema: 3,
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
    const bodies = join(folderDir, 'bodies')
    const files = await readdir(bodies)
    assert.deepEqual(files, ['7'])
    const body = JSON.parse(
      await readFile(join(bodies, '7', 'body.json'), 'utf-8'),
    ) as Record<string, unknown>
    assert.equal(body.schema, 3)
    assert.equal(body.text, '原子')
    assert.equal('inlineImages' in body, false)
    const info = await stat(join(folderDir, 'folder.json'))
    assert.ok(info.isFile())
    const all = await readdir(bodies, { recursive: true })
    const leftovers = all.filter((name) => String(name).endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })
})

function remoteImageOf(
  url: string,
  bytes: Buffer = PNG_BYTES,
  contentType = 'image/png',
): RemoteImageCacheInput {
  return {
    url,
    contentType,
    size: bytes.byteLength,
    dataUrl: `data:${contentType};base64,${bytes.toString('base64')}`,
  }
}

function paddedPng(bytes: number): Buffer {
  const buffer = Buffer.alloc(bytes)
  PNG_BYTES.copy(buffer)
  return buffer
}

function resourcesDirOf(
  root: string,
  account = 'acc-1',
  folder = 'INBOX',
  uid = 1,
): string {
  return join(
    root,
    'cache',
    account,
    'folders',
    folder,
    'bodies',
    String(uid),
    'resources',
  )
}

async function remoteDirFiles(
  root: string,
  account = 'acc-1',
  folder = 'INBOX',
  uid = 1,
): Promise<string[]> {
  const names = await readdir(resourcesDirOf(root, account, folder, uid)).catch(
    () => [] as string[],
  )
  return names.filter((name) => name.startsWith('remote-'))
}

test('远程图片缓存：写入读回、uidValidity 隔离与目录结构', async () => {
  await withCache(async (cache, root) => {
    const url = 'https://cdn.example/photo.png'
    assert.equal(
      await cache.writeRemoteImage(refOf(1), 100, remoteImageOf(url)),
      true,
    )
    const cached = await cache.readRemoteImage(refOf(1), 100, url)
    assert.equal(cached?.url, url)
    assert.equal(cached?.contentType, 'image/png')
    assert.equal(cached?.size, PNG_BYTES.byteLength)
    assert.match(cached?.dataUrl ?? '', /^data:image\/png;base64,/)
    assert.ok((cached?.fetchedAt ?? 0) > 0)

    assert.equal(await cache.readRemoteImage(refOf(1), 101, url), null)
    assert.equal(
      await cache.readRemoteImage(refOf(1), 100, 'https://cdn.example/other.png'),
      null,
    )
    // 读取到旧 uidValidity 的缓存会清掉过期条目。
    assert.deepEqual(await remoteDirFiles(root), [])
  })
})

test('远程图片缓存：拒绝非法数据、超过单张 5MB 与单封 20MB', async () => {
  await withCache(async (cache) => {
    assert.equal(
      await cache.writeRemoteImage(
        refOf(1),
        100,
        remoteImageOf('https://cdn.example/fake.png', Buffer.from('not-image')),
      ),
      false,
    )
    assert.equal(
      await cache.writeRemoteImage(
        refOf(1),
        100,
        remoteImageOf('https://cdn.example/mismatch.png', PNG_BYTES, 'image/jpeg'),
      ),
      false,
    )
    const tooBig = paddedPng(MAX_INLINE_IMAGE_BYTES + 1)
    assert.equal(
      await cache.writeRemoteImage(
        refOf(1),
        100,
        remoteImageOf('https://cdn.example/big.png', tooBig),
      ),
      false,
    )

    const each = paddedPng(4 * 1024 * 1024)
    for (let index = 0; index < 5; index += 1) {
      assert.equal(
        await cache.writeRemoteImage(
          refOf(1),
          100,
          remoteImageOf(`https://cdn.example/${index}.png`, each),
        ),
        true,
      )
    }
    // 5 × 4 MB 已达单封 20 MB 上限。
    assert.equal(
      await cache.writeRemoteImage(
        refOf(1),
        100,
        remoteImageOf('https://cdn.example/overflow.png', PNG_BYTES),
      ),
      false,
    )
    // 同一封换一张图仍超限，但另一封不受影响。
    assert.equal(
      await cache.writeRemoteImage(
        refOf(2),
        100,
        remoteImageOf('https://cdn.example/2.png', PNG_BYTES),
      ),
      true,
    )
  })
})

test('远程图片缓存：损坏文件读取返回 null 并清理', async () => {
  await withCache(async (cache, root) => {
    const url = 'https://cdn.example/corrupt.png'
    await cache.writeRemoteImage(refOf(1), 100, remoteImageOf(url))
    const dir = resourcesDirOf(root)
    const files = await readdir(dir)
    const bin = files.find(
      (name) => name.startsWith('remote-') && name.endsWith('.bin'),
    )
    assert.ok(bin)
    await writeFile(join(dir, bin), Buffer.alloc(PNG_BYTES.byteLength, 0x41))
    assert.equal(await cache.readRemoteImage(refOf(1), 100, url), null)
    assert.deepEqual(await remoteDirFiles(root), [])
  })
})

test('远程图片缓存：TTL 过期与启动清理', async () => {
  const root = await mkdtemp(join(tmpdir(), 'email-remote-ttl-'))
  let now = 1_700_000_000_000
  const url = 'https://cdn.example/ttl.png'
  try {
    const cache = new BodyCache({
      root,
      remoteTtlMs: 1000,
      now: () => now,
    })
    await cache.init()
    await cache.writeRemoteImage(refOf(1), 100, remoteImageOf(url))
    assert.ok(await cache.readRemoteImage(refOf(1), 100, url))
    now += 1001
    assert.equal(await cache.readRemoteImage(refOf(1), 100, url), null)
    assert.deepEqual(await remoteDirFiles(root), [])

    // 写入另一张后超 TTL，重新初始化时启动清理会删除文件。
    await cache.writeRemoteImage(
      refOf(1),
      100,
      remoteImageOf('https://cdn.example/ttl2.png'),
    )
    now += 1001
    const reopened = new BodyCache({
      root,
      remoteTtlMs: 1000,
      now: () => now,
    })
    await reopened.init()
    assert.deepEqual(await remoteDirFiles(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('远程图片缓存：全局配额超限按 LRU 淘汰最久未使用的图片', async () => {
  const root = await mkdtemp(join(tmpdir(), 'email-remote-lru-'))
  let now = 1_700_000_000_000
  try {
    const cache = new BodyCache({
      root,
      remoteQuotaBytes: PNG_BYTES.byteLength * 2,
      now: () => now,
    })
    await cache.init()
    const a = 'https://cdn.example/a.png'
    const b = 'https://cdn.example/b.png'
    const c = 'https://cdn.example/c.png'
    await cache.writeRemoteImage(refOf(1), 100, remoteImageOf(a))
    now += 1000
    await cache.writeRemoteImage(refOf(2), 100, remoteImageOf(b))
    now += 1000
    // 读取 a 刷新它的 LRU 时间，b 成为最久未使用。
    assert.ok(await cache.readRemoteImage(refOf(1), 100, a))
    now += 1000
    await cache.writeRemoteImage(refOf(3), 100, remoteImageOf(c))

    assert.ok(await cache.readRemoteImage(refOf(1), 100, a))
    assert.equal(await cache.readRemoteImage(refOf(2), 100, b), null)
    assert.ok(await cache.readRemoteImage(refOf(3), 100, c))
    assert.equal((await remoteDirFiles(root, 'acc-1', 'INBOX', 2)).length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('远程图片缓存：usage 计入字节不计封数，删除正文/文件夹/账号/清空时一并清理', async () => {
  await withCache(async (cache) => {
    await cache.write(refOf(1), bodyOf('一'))
    const url = 'https://cdn.example/one.png'
    await cache.writeRemoteImage(refOf(1), 100, remoteImageOf(url))
    const usage = await cache.usage()
    const first = usage.find((item) => item.dir === 'acc-1')
    assert.equal(first?.files, 1)
    assert.ok((first?.bytes ?? 0) > PNG_BYTES.byteLength)

    await cache.remove(refOf(1))
    assert.equal(await cache.readRemoteImage(refOf(1), 100, url), null)
    assert.deepEqual(
      (await cache.usage()).filter((item) => item.bytes > 0 || item.files > 0),
      [],
    )

    const two = { accountId: 'acc-2', folder: 'INBOX', uid: 2 }
    await cache.writeRemoteImage(
      two,
      200,
      remoteImageOf('https://cdn.example/two.png'),
    )
    assert.ok(
      await cache.readRemoteImage(
        two,
        200,
        'https://cdn.example/two.png',
      ),
    )
    await cache.removeFolder('acc-2', 'INBOX')
    assert.equal(
      await cache.readRemoteImage(
        two,
        200,
        'https://cdn.example/two.png',
      ),
      null,
    )

    const three = { accountId: 'acc-3', folder: 'Archive', uid: 3 }
    const threeUrl = 'https://cdn.example/three.png'
    await cache.writeRemoteImage(three, 300, remoteImageOf(threeUrl))
    await cache.clearAll()
    assert.equal(await cache.readRemoteImage(three, 300, threeUrl), null)
    assert.deepEqual(await cache.usage(), [])

    const four = { accountId: 'acc-4', folder: 'INBOX', uid: 4 }
    const fourUrl = 'https://cdn.example/four.png'
    await cache.writeRemoteImage(four, 400, remoteImageOf(fourUrl))
    await cache.removeAccount('acc-4')
    assert.equal(await cache.readRemoteImage(four, 400, fourUrl), null)
    assert.deepEqual(await cache.usage(), [])
  })
})

function inlineImageOf(
  contentId: string,
  bytes: Buffer = PNG_BYTES,
  contentType = 'image/png',
): EmailInlineImage {
  return {
    contentId,
    contentType,
    size: bytes.byteLength,
    dataUrl: `data:${contentType};base64,${bytes.toString('base64')}`,
  }
}

function bodyWithInline(
  text: string,
  images: EmailInlineImage[],
  uidValidity = 100,
): CachedBody {
  return {
    ...bodyOf(text, uidValidity),
    html: '<p><img src="cid:logo@example"></p>',
    inlineImages: images,
  }
}

async function fileExists(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null)
  return info?.isFile() === true
}

test('内嵌图独立存 .bin/.json，正文 JSON 不包含 base64，读取时补回 dataUrl', async () => {
  await withCache(async (cache, root) => {
    const image = inlineImageOf('<Logo@Example>', PNG_BYTES)
    await cache.write(refOf(1), bodyWithInline('带内嵌图', [image]))

    const bodyPath = join(
      root,
      'cache/acc-1/folders/INBOX/bodies/1/body.json',
    )
    const bodyRaw = await readFile(bodyPath, 'utf-8')
    const stored = JSON.parse(bodyRaw) as Record<string, unknown>
    assert.equal(stored.schema, 3)
    assert.equal('inlineImages' in stored, false)
    assert.equal(bodyRaw.includes('base64'), false)

    const resourcesDir = resourcesDirOf(root, 'acc-1', 'INBOX', 1)
    const names = await readdir(resourcesDir)
    const jsonName = names.find(
      (name) => name.startsWith('inline-') && name.endsWith('.json'),
    )
    const binName = names.find(
      (name) => name.startsWith('inline-') && name.endsWith('.bin'),
    )
    assert.ok(jsonName && binName)
    assert.equal(
      jsonName.replace(/\.json$/, '.bin'),
      binName,
    )
    const expectedHash = createHash('sha256')
      .update('inline:logo@example')
      .digest('hex')
    assert.equal(jsonName, `inline-${expectedHash}.json`)
    assert.deepEqual(await readFile(join(resourcesDir, binName)), PNG_BYTES)
    const meta = JSON.parse(
      await readFile(join(resourcesDir, jsonName), 'utf-8'),
    ) as Record<string, unknown>
    assert.equal(meta.schema, 1)
    assert.equal(meta.kind, 'inline')
    assert.equal(meta.uidValidity, 100)
    assert.equal(meta.key, 'Logo@Example')
    assert.equal(meta.contentType, 'image/png')
    assert.equal(meta.size, PNG_BYTES.byteLength)

    const cached = await cache.read(refOf(1), 100)
    assert.equal(cached?.text, '带内嵌图')
    assert.equal(cached?.inlineImages?.length, 1)
    assert.equal(cached?.inlineImages?.[0]?.contentId, 'Logo@Example')
    assert.equal(cached?.inlineImages?.[0]?.dataUrl, image.dataUrl)
    assert.equal(await cache.read(refOf(1), 101), null)

    // 重写正文移除内嵌图后，旧的内嵌图配对文件会被清理。
    await cache.write(refOf(1), bodyOf('移除图片'))
    const after = await readdir(resourcesDir).catch(() => [] as string[])
    assert.deepEqual(after, [])
    assert.equal((await cache.read(refOf(1), 100))?.inlineImages, undefined)
  })
})

test('内嵌图损坏时读取跳过并清理，不影响正文；重写正文不会删除远程图', async () => {
  await withCache(async (cache, root) => {
    await cache.write(
      refOf(1),
      bodyWithInline('正文', [inlineImageOf('logo@example')]),
    )
    const resourcesDir = resourcesDirOf(root)
    const binName = (await readdir(resourcesDir)).find(
      (name) => name.startsWith('inline-') && name.endsWith('.bin'),
    )
    assert.ok(binName)
    await writeFile(
      join(resourcesDir, binName),
      Buffer.alloc(PNG_BYTES.byteLength, 0x41),
    )
    const cached = await cache.read(refOf(1), 100)
    assert.equal(cached?.text, '正文')
    assert.equal(cached?.inlineImages, undefined)
    assert.deepEqual(await readdir(resourcesDir), [])

    const url = 'https://cdn.example/keep.png'
    await cache.writeRemoteImage(refOf(1), 100, remoteImageOf(url))
    await cache.write(refOf(1), bodyOf('更新正文'))
    assert.ok(await cache.readRemoteImage(refOf(1), 100, url))
  })
})

test('旧 schema 2 正文缓存迁移：拆分内嵌图并保留正文与状态', async () => {
  const root = await mkdtemp(join(tmpdir(), 'email-body-cache-v2-'))
  const legacyDir = join(root, 'cache', 'acc-1', 'folders', 'INBOX')
  await mkdir(join(legacyDir, 'bodies'), { recursive: true })
  const legacyPath = join(legacyDir, 'bodies', '7.json')
  const image = inlineImageOf('<Logo@X>')
  await writeFile(
    legacyPath,
    JSON.stringify({
      schema: 2,
      uidValidity: 100,
      text: '旧正文',
      html: '<img src="cid:Logo@X">',
      inlineImages: [
        image,
        // 非法条目迁移时跳过，不阻断正文。
        {
          contentId: 'broken@x',
          contentType: 'image/png',
          size: 1,
          dataUrl: 'data:image/png;base64,AAAA',
        },
      ],
      inlineImagesPending: [
        {
          contentId: 'pending@x',
          part: '3',
          contentType: 'image/png',
          encoding: 'base64',
          reportedSize: 12,
        },
      ],
      inlineImagesSkipped: [
        {
          contentId: 'skip@x',
          contentType: 'image/png',
          size: 99,
          reason: 'over_budget',
        },
      ],
      textTruncated: true,
      htmlTruncated: false,
      fetchedAt: 42,
    }),
  )
  const cache = new BodyCache({ root })
  try {
    await cache.init()
    assert.equal(await fileExists(legacyPath), false)
    const bodyPath = join(legacyDir, 'bodies', '7', 'body.json')
    assert.equal(await fileExists(bodyPath), true)
    const bodyRaw = await readFile(bodyPath, 'utf-8')
    const stored = JSON.parse(bodyRaw) as Record<string, unknown>
    assert.equal(stored.schema, 3)
    assert.equal('inlineImages' in stored, false)
    assert.equal(bodyRaw.includes('data:image'), false)
    assert.equal(bodyRaw.includes(PNG_BYTES.toString('base64').slice(0, 32)), false)
    assert.deepEqual(stored.inlineImagesPending, [
      {
        contentId: 'pending@x',
        part: '3',
        contentType: 'image/png',
        encoding: 'base64',
        reportedSize: 12,
      },
    ])
    assert.deepEqual(stored.inlineImagesSkipped, [
      {
        contentId: 'skip@x',
        contentType: 'image/png',
        size: 99,
        reason: 'over_budget',
      },
    ])
    assert.equal(stored.textTruncated, true)
    assert.equal(stored.fetchedAt, 42)

    const resourcesDir = resourcesDirOf(root, 'acc-1', 'INBOX', 7)
    const names = await readdir(resourcesDir)
    assert.equal(
      names.filter((name) => name.startsWith('inline-')).length,
      2,
    )
    assert.ok(names.some((name) => name.endsWith('.bin')))
    const bin = names.find((name) => name.endsWith('.bin'))
    assert.ok(bin)
    assert.deepEqual(await readFile(join(resourcesDir, bin)), PNG_BYTES)
    assert.deepEqual(await cache.listBodyUids('acc-1', 'INBOX'), [7])

    const cached = await cache.read(refOf(7), 100)
    assert.equal(cached?.text, '旧正文')
    assert.equal(cached?.html, '<img src="cid:Logo@X">')
    assert.equal(cached?.inlineImages?.length, 1)
    assert.equal(cached?.inlineImages?.[0]?.contentId, 'Logo@X')
    assert.equal(cached?.inlineImages?.[0]?.dataUrl, image.dataUrl)
    assert.equal(cached?.inlineImagesPending?.length, 1)
    assert.equal(cached?.inlineImagesSkipped?.length, 1)
    assert.equal(cached?.textTruncated, true)
    assert.equal(cached?.fetchedAt, 42)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('旧 schema 2 正文缓存损坏时丢弃；写入失败时保留旧文件供下次重试', async () => {
  const root = await mkdtemp(join(tmpdir(), 'email-body-cache-v2-bad-'))
  const legacyDir = join(root, 'cache', 'acc-1', 'folders', 'INBOX')
  const bodies = join(legacyDir, 'bodies')
  await mkdir(bodies, { recursive: true })
  await writeFile(join(bodies, '1.json'), '{broken json')
  await writeFile(
    join(bodies, '2.json'),
    JSON.stringify({ schema: 2, uidValidity: 100 }),
  )
  const retryPath = join(bodies, '7.json')
  await writeFile(
    retryPath,
    JSON.stringify({
      schema: 2,
      uidValidity: 100,
      text: '等待重试',
      inlineImages: [inlineImageOf('retry@x')],
    }),
  )
  // 用同名文件占住 UID 目录，模拟迁移写入失败。
  await writeFile(join(bodies, '7'), 'occupied')
  const cache = new BodyCache({ root })
  try {
    await cache.init()
    assert.equal(await fileExists(join(bodies, '1.json')), false)
    assert.equal(await fileExists(join(bodies, '2.json')), false)
    assert.equal(await fileExists(retryPath), true)
    assert.deepEqual(await cache.listBodyUids('acc-1', 'INBOX'), [])

    await rm(join(bodies, '7'), { force: true })
    const retried = new BodyCache({ root })
    await retried.init()
    assert.equal(await fileExists(retryPath), false)
    assert.deepEqual(await retried.listBodyUids('acc-1', 'INBOX'), [7])
    const cached = await retried.read(refOf(7), 100)
    assert.equal(cached?.text, '等待重试')
    assert.equal(cached?.inlineImages?.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function legacyRemoteHash(url: string): string {
  return createHash('sha256').update(url).digest('hex')
}

async function writeLegacyRemote(
  folderDir: string,
  uid: number,
  url: string,
  options: {
    bytes?: Buffer
    contentType?: string
    uidValidity?: number
    mtimeMs?: number
    fetchedAt?: number
  } = {},
): Promise<{ metaPath: string; binPath: string }> {
  const dir = join(folderDir, 'remote-images', String(uid))
  await mkdir(dir, { recursive: true })
  const hash = legacyRemoteHash(url)
  const bytes = options.bytes ?? PNG_BYTES
  const contentType = options.contentType ?? 'image/png'
  const metaPath = join(dir, `${hash}.json`)
  const binPath = join(dir, `${hash}.bin`)
  await writeFile(binPath, bytes)
  await writeFile(
    metaPath,
    JSON.stringify({
      schema: 1,
      uidValidity: options.uidValidity ?? 100,
      url,
      contentType,
      size: bytes.byteLength,
      fetchedAt: options.fetchedAt ?? 1,
    }),
  )
  if (options.mtimeMs !== undefined) {
    const stamp = new Date(options.mtimeMs)
    await utimes(metaPath, stamp, stamp)
  }
  return { metaPath, binPath }
}

test('旧 remote-images 缓存迁移到新 resources 布局并保留 TTL/LRU 时间', async () => {
  const root = await mkdtemp(join(tmpdir(), 'email-remote-legacy-'))
  const now = 1_700_000_000_000
  const folderDir = join(root, 'cache', 'acc-1', 'folders', 'INBOX')
  const url = 'https://cdn.example/legacy.png'
  const oldMtime = now - 5000
  try {
    const { metaPath, binPath } = await writeLegacyRemote(
      folderDir,
      9,
      url,
      { mtimeMs: oldMtime, fetchedAt: 77 },
    )
    const cache = new BodyCache({
      root,
      remoteTtlMs: 10_000,
      now: () => now,
    })
    await cache.init()

    assert.equal(await fileExists(metaPath), false)
    assert.equal(await fileExists(binPath), false)
    assert.deepEqual(
      await readdir(join(folderDir, 'remote-images')).catch(() => []),
      [],
    )

    const resourcesDir = resourcesDirOf(root, 'acc-1', 'INBOX', 9)
    const base = `remote-${legacyRemoteHash(url)}`
    const newMetaPath = join(resourcesDir, `${base}.json`)
    const newBinPath = join(resourcesDir, `${base}.bin`)
    assert.deepEqual(await readFile(newBinPath), PNG_BYTES)
    const meta = JSON.parse(await readFile(newMetaPath, 'utf-8')) as Record<
      string,
      unknown
    >
    assert.equal(meta.schema, 1)
    assert.equal(meta.kind, 'remote')
    assert.equal(meta.key, url)
    assert.equal(meta.uidValidity, 100)
    assert.equal(meta.fetchedAt, 77)
    // 保留旧 meta 的 mtime，TTL/LRU 不因迁移重置。
    assert.equal((await stat(newMetaPath)).mtimeMs, oldMtime)

    const cached = await cache.readRemoteImage(refOf(9), 100, url)
    assert.equal(cached?.dataUrl, remoteImageOf(url).dataUrl)
    assert.equal(cached?.fetchedAt, 77)
    assert.deepEqual(
      await cache.listBodyUids('acc-1', 'INBOX'),
      [],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('旧 remote-images 迁移丢弃损坏与过期条目，写入失败保留旧文件重试', async () => {
  const root = await mkdtemp(join(tmpdir(), 'email-remote-legacy-bad-'))
  const now = 1_700_000_000_000
  const folderDir = join(root, 'cache', 'acc-1', 'folders', 'INBOX')
  try {
    const expired = await writeLegacyRemote(
      folderDir,
      1,
      'https://cdn.example/expired.png',
      { mtimeMs: now - 20_000 },
    )
    const corrupt = await writeLegacyRemote(
      folderDir,
      1,
      'https://cdn.example/corrupt.png',
      {
        bytes: Buffer.from('not-image'),
        contentType: 'image/png',
      },
    )
    const retryUrl = 'https://cdn.example/retry.png'
    const retry = await writeLegacyRemote(folderDir, 2, retryUrl)
    // 占住目标 resources 路径，让迁移写入失败。
    const blockedUidDir = join(folderDir, 'bodies', '2')
    await mkdir(blockedUidDir, { recursive: true })
    await writeFile(join(blockedUidDir, 'resources'), 'occupied')

    const cache = new BodyCache({
      root,
      remoteTtlMs: 10_000,
      now: () => now,
    })
    await cache.init()
    assert.equal(await fileExists(expired.metaPath), false)
    assert.equal(await fileExists(expired.binPath), false)
    assert.equal(await fileExists(corrupt.metaPath), false)
    assert.equal(await fileExists(corrupt.binPath), false)
    // 写入失败的那张保留旧文件，下次启动再试。
    assert.equal(await fileExists(retry.metaPath), true)
    assert.equal(await fileExists(retry.binPath), true)
    assert.equal(
      await cache.readRemoteImage(refOf(2), 100, retryUrl),
      null,
    )

    await rm(join(blockedUidDir, 'resources'), { force: true })
    const reopened = new BodyCache({
      root,
      remoteTtlMs: 10_000,
      now: () => now,
    })
    await reopened.init()
    assert.equal(await fileExists(retry.metaPath), false)
    assert.equal(await fileExists(retry.binPath), false)
    assert.equal(
      (
        await reopened.readRemoteImage(refOf(2), 100, retryUrl)
      )?.url,
      retryUrl,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('内嵌图与远程图共享单封 20 MB 预算', async () => {
  await withCache(async (cache) => {
    const inlineBytes = paddedPng(4 * 1024 * 1024)
    await cache.write(
      refOf(1),
      bodyWithInline(
        '多张内嵌图',
        Array.from({ length: 4 }, (_, index) =>
          inlineImageOf(`big-${index}@x`, inlineBytes),
        ),
      ),
    )
    const cached = await cache.read(refOf(1), 100)
    assert.equal(cached?.inlineImages?.length, 4)
    assert.equal(
      await cache.writeRemoteImage(
        refOf(1),
        100,
        remoteImageOf(
          'https://cdn.example/over-total.png',
          paddedPng(5 * 1024 * 1024),
        ),
      ),
      false,
    )
    assert.equal(
      await cache.writeRemoteImage(
        refOf(1),
        100,
        remoteImageOf(
          'https://cdn.example/fits.png',
          paddedPng(2 * 1024 * 1024),
        ),
      ),
      true,
    )

    // 先缓存远程图后，正文写入内嵌图同样受共享预算约束。
    await cache.write(
      refOf(2),
      bodyWithInline('无内嵌图', []),
    )
    assert.equal(
      await cache.writeRemoteImage(
        refOf(2),
        100,
        remoteImageOf(
          'https://cdn.example/reserved.png',
          paddedPng(2 * 1024 * 1024),
        ),
      ),
      true,
    )
    await cache.write(
      refOf(2),
      bodyWithInline(
        '多张内嵌图',
        Array.from({ length: 5 }, (_, index) =>
          inlineImageOf(`fill-${index}@x`, inlineBytes),
        ),
      ),
    )
    const filled = await cache.read(refOf(2), 100)
    assert.equal(filled?.inlineImages?.length, 4)
    assert.equal(
      (
        await cache.readRemoteImage(
          refOf(2),
          100,
          'https://cdn.example/reserved.png',
        )
      )?.size,
      2 * 1024 * 1024,
    )
  })
})

test('move：迁移正文与资源缓存到新 UID，改写 uidValidity 并保留 mtime', async () => {
  await withCache(async (cache, root) => {
    const fromRef: MailRef = { accountId: 'acc-1', folder: 'INBOX', uid: 1 }
    const toRef: MailRef = {
      accountId: 'acc-1',
      folder: '归档/重要',
      uid: 9,
    }
    const remoteUrl = 'https://cdn.example/pic.png'
    await cache.write(
      fromRef,
      bodyWithInline('源正文', [inlineImageOf('<Logo@Example>')]),
    )
    assert.equal(
      await cache.writeRemoteImage(fromRef, 100, remoteImageOf(remoteUrl)),
      true,
    )
    // 目标 UID 残留旧缓存：迁移后应被源缓存覆盖。
    await cache.write(toRef, bodyOf('目标旧缓存', 100))

    const fromDir = join(
      root,
      'cache',
      'acc-1',
      'folders',
      folderDirName('INBOX'),
      'bodies',
      '1',
    )
    const toDir = join(
      root,
      'cache',
      'acc-1',
      'folders',
      folderDirName('归档/重要'),
      'bodies',
      '9',
    )
    const fromBody = join(fromDir, 'body.json')
    const fromResources = join(fromDir, 'resources')
    const remoteMetaName = (await readdir(fromResources)).find(
      (name) => name.startsWith('remote-') && name.endsWith('.json'),
    )
    assert.ok(remoteMetaName)
    const past = new Date(Date.now() - 10 * 60 * 1000)
    await utimes(fromBody, past, past)
    await utimes(join(fromResources, remoteMetaName), past, past)
    const bodyMtimeBefore = (await stat(fromBody)).mtimeMs
    const remoteMtimeBefore = (
      await stat(join(fromResources, remoteMetaName))
    ).mtimeMs

    await cache.move(fromRef, toRef, 200)

    assert.equal(await stat(fromDir).catch(() => null), null)
    assert.deepEqual(await cache.listBodyUids('acc-1', 'INBOX'), [])
    assert.equal(await cache.read(fromRef, 100), null)

    const toBody = join(toDir, 'body.json')
    const storedBody = JSON.parse(await readFile(toBody, 'utf-8')) as Record<
      string,
      unknown
    >
    assert.equal(storedBody['text'], '源正文')
    assert.equal(storedBody['uidValidity'], 200)
    const toResources = join(toDir, 'resources')
    const names = await readdir(toResources)
    assert.equal(names.length, 4)
    for (const name of names.filter((item) => item.endsWith('.json'))) {
      const meta = JSON.parse(
        await readFile(join(toResources, name), 'utf-8'),
      ) as Record<string, unknown>
      assert.equal(meta['uidValidity'], 200)
    }
    // 改写元数据后恢复原 mtime，保证远程图 TTL 语义不变。
    assert.ok(
      Math.abs((await stat(toBody)).mtimeMs - bodyMtimeBefore) < 1,
      'body.json mtime 应保留',
    )
    assert.ok(
      Math.abs(
        (await stat(join(toResources, remoteMetaName))).mtimeMs -
          remoteMtimeBefore,
      ) < 1,
      '远程图 meta mtime 应保留',
    )

    const cached = await cache.read(toRef, 200)
    assert.equal(cached?.text, '源正文')
    assert.equal(cached?.inlineImages?.[0]?.contentId, 'Logo@Example')
    assert.equal(await cache.read(toRef, 100), null)
    const remote = await cache.readRemoteImage(toRef, 200, remoteUrl)
    assert.ok(remote)
    assert.equal(await cache.readRemoteImage(toRef, 100, remoteUrl), null)

    // 相同位置、跨账号与源目录缺失都是无操作。
    await cache.move(toRef, toRef, 999)
    assert.equal((await cache.read(toRef, 200))?.text, '源正文')
    const otherAccount: MailRef = {
      accountId: 'acc-2',
      folder: '归档/重要',
      uid: 9,
    }
    await cache.move(toRef, otherAccount, 200)
    assert.ok(await cache.read(toRef, 200))
    assert.equal(await cache.read(otherAccount, 200), null)
    await cache.move(
      { accountId: 'acc-1', folder: 'Archive', uid: 99 },
      { accountId: 'acc-1', folder: 'Archive', uid: 100 },
      200,
    )
    assert.deepEqual(await cache.listBodyUids('acc-1', 'Archive'), [])
  })
})
