import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import type { PluginContext } from '@work-studio/sdk'
import type { ImapFlow } from 'imapflow'
import type { BodyNode } from '../src/logic/mime/body-parts'
import type { DraftRow, DraftsStore } from '../src/logic/store/local-store'
import type { MessageRow } from '../src/logic/store/store'
import type { CachedBody } from '../src/shared/types'
import { MemoryStore } from './memory-store'
import type { ImapConnection } from '../src/logic/sync/connection'
import { MAX_INLINE_IMAGE_BYTES } from '../src/logic/mime/inline-image'
import { sha256Hex } from '../src/logic/content-hash'
import { EmailTransport, type MailBackend } from '../src/logic/transport'
import { inlineResourceKey, remoteResourceKey } from '../src/logic/resource-keys'
import {
  DRAFTS_REF,
  draftRef,
  folderRef,
  messageRef,
} from '../src/logic/ref'
import {
  accountOf,
  PNG_BASE64,
  PNG_BYTES,
  summaryOf,
} from './fixtures'

interface PartQuery {
  key: string
  maxLength?: number
}

class FakeClient {
  readonly calls: Array<{ uid: number; query: Record<string, unknown> }> = []
  readonly parts = new Map<string, Buffer>()
  readonly structures: BodyNode[] = []

  async fetchOne(
    uid: number,
    query: Record<string, unknown>,
  ): Promise<Record<string, unknown> | false> {
    this.calls.push({ uid, query })
    if (query['bodyStructure']) {
      const structure = this.structures.shift()
      return structure ? { bodyStructure: structure } : false
    }
    if (Array.isArray(query['bodyParts'])) {
      const bodyParts = new Map<string, Buffer>()
      for (const item of query['bodyParts'] as PartQuery[]) {
        const value = this.parts.get(item.key.toUpperCase())
        if (value) bodyParts.set(item.key, value)
      }
      return { bodyParts }
    }
    return false
  }

  partQueries(): PartQuery[][] {
    return this.calls
      .filter((call) => Array.isArray(call.query['bodyParts']))
      .map((call) => call.query['bodyParts'] as PartQuery[])
  }

  /** 附件下载：返回该 part 的完整字节流，模拟 imapflow 的 download。 */
  async download(
    _uid: number,
    part: string,
    _options?: { uid?: boolean },
  ): Promise<{ content: Readable } | false> {
    const value = this.parts.get(part)
    if (!value) return false
    return { content: Readable.from([value]) }
  }
}

/** 工作区写入替身：fs.write 记录字节，access.find 按记录返回文件条目。 */
function fetchContextOf(): {
  ctx: Pick<PluginContext, 'fs' | 'access'>
  written: Map<string, Uint8Array>
} {
  const written = new Map<string, Uint8Array>()
  const ctx = {
    fs: {
      read: async () => {
        throw new Error('测试不读工作区文件')
      },
      write: async (ref: string, bytes: Uint8Array) => {
        written.set(ref, bytes)
      },
    },
    access: {
      find: async (directory: string, name: string) => {
        const ref = `${directory}/${name}`
        const bytes = written.get(ref)
        if (!bytes) return []
        return [
          {
            type: 'file',
            name,
            ref: `file:///workspace/${ref}`,
            size: bytes.byteLength,
          },
        ]
      },
    },
  } as unknown as Pick<PluginContext, 'fs' | 'access'>
  return { ctx, written }
}

function connectionOf(client: FakeClient): ImapConnection {
  return {
    withMailbox: async (
      _folder: string,
      task: (value: ImapFlow) => Promise<unknown>,
    ) => task(client as unknown as ImapFlow),
    logout: async () => undefined,
  } as unknown as ImapConnection
}

function setup(
  summary: MessageRow,
  seed?: (store: MemoryStore) => Promise<void>,
  options?: { tempDir?: string; attachmentDir?: string },
) {
  const store = new MemoryStore()
  const account = accountOf()
  const client = new FakeClient()
  const logs: string[] = []
  const backend: MailBackend = {
    store,
    bodyCache: store,
    tempDir: options?.tempDir ?? '/tmp',
    attachmentDir: () => options?.attachmentDir ?? '',
    accounts: () => [account],
    account(accountId) {
      return accountId === account.id ? account : null
    },
    async connection(accountId) {
      return accountId === account.id ? connectionOf(client) : null
    },
    log(message) {
      logs.push(message)
    },
  }
  const transport = new EmailTransport(backend)
  const seedTask = (async () => {
    await store.upsertMessages([summary])
    await seed?.(store)
  })()
  return { store, client, logs, transport, seedTask }
}

test('payloadOf：只请求正文 part，不碰普通附件', async () => {
  const summary = summaryOf({
    uid: 5,
    flags: ['\\Seen'],
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 10 },
      { part: '2', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 20 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'huge.pdf',
        contentType: 'application/pdf',
        size: 1024 * 1024 * 1024,
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
    hasAttachment: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('纯文本正文'))
  client.parts.set('2', Buffer.from('<p>HTML 正文</p>'))

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 5))
  const requests = client.partQueries().flat().map((item) => item.key)
  assert.deepEqual(requests, ['1', '2'])
  assert.ok(!requests.includes('3'))
  assert.equal(payload.body.text, '纯文本正文')
  assert.equal(payload.body.html, '<p>HTML 正文</p>')
  assert.equal(payload.attachments[0].filename, 'huge.pdf')

  const cached = await store.readBody('acc-1', 'INBOX', 5, 100)
  assert.equal(cached?.text, '纯文本正文')
  assert.equal((await store.messageOf('acc-1', 'INBOX', 5))?.snippet, '纯文本正文')
})

test('单 part 邮件的正文用 TEXT 取回', async () => {
  const summary = summaryOf({
    uid: 2,
    singlePart: true,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('单段正文'))

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 2))
  assert.equal(client.partQueries()[0]?.[0]?.key, 'TEXT')
  assert.equal(payload.body.text, '单段正文')
})

test('内嵌图片：只请求 HTML 实际引用的 cid part 并转 data URL', async () => {
  const summary = summaryOf({
    uid: 3,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 4 },
      { part: '2', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 40 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'logo.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'logo',
        isInline: true,
      },
      {
        part: '4',
        filename: 'unused.png',
        contentType: 'image/png',
        size: 10,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'unused',
        isInline: true,
      },
      {
        part: '5',
        filename: 'big.pdf',
        contentType: 'application/pdf',
        size: 50 * 1024 * 1024,
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
    hasAttachment: true,
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('看下图'))
  client.parts.set(
    '2',
    Buffer.from('<p>看下图</p><img src="cid:logo" alt="Logo">'),
  )
  client.parts.set('3', Buffer.from(PNG_BASE64))
  client.parts.set('4', Buffer.from(PNG_BASE64))

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 3))
  const queries = client.partQueries()
  assert.deepEqual(
    queries.map((batch) => batch.map((item) => item.key)),
    [['1', '2'], ['3']],
  )
  assert.ok(!queries.flat().some((item) => item.key === '4'))
  assert.ok(!queries.flat().some((item) => item.key === '5'))

  assert.equal(payload.body.inlineImages!.length, 1)
  assert.equal(payload.body.inlineImages![0].contentId, 'logo')
  assert.match(payload.body.inlineImages![0].dataUrl, /^data:image\/png;base64,/)
})

test('声明超预算的内嵌图片不发起请求', async () => {
  const summary = summaryOf({
    uid: 4,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '9',
        filename: 'big.png',
        contentType: 'image/png',
        size: MAX_INLINE_IMAGE_BYTES + 1,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'big',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:big">'))

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 4))
  const keys = client.partQueries().flat().map((item) => item.key)
  assert.ok(!keys.includes('9'))

  assert.equal(payload.body.inlineImagesSkipped![0].reason, 'over_budget')
  assert.equal(payload.body.inlineImagesSkipped![0].part, '9')
  assert.equal(payload.body.inlineImagesOmitted, true)
})

test('点击占位按需加载超预算内嵌图并写回正文缓存', async () => {
  const summary = summaryOf({
    uid: 17,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '9',
        filename: 'big.png',
        contentType: 'image/png',
        size: MAX_INLINE_IMAGE_BYTES + 1,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'big',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:big">'))
  client.parts.set('9', Buffer.from(PNG_BASE64))

  const first = await transport.payloadOf(messageRef('acc-1', 'INBOX', 17))
  assert.equal(first.body.inlineImagesSkipped?.[0].reason, 'over_budget')
  const before = client.partQueries().length

  const image = await transport.loadInlineImage(
    messageRef('acc-1', 'INBOX', 17),
    'big',
  )
  assert.match(image.dataUrl, /^data:image\/png;base64,/)
  assert.equal(image.size, PNG_BYTES.byteLength)
  assert.equal(image.cached, true)
  assert.equal(client.partQueries().length, before + 1)

  const cached = await store.readBody('acc-1', 'INBOX', 17, 100)
  assert.equal(cached?.inlineImages?.[0].contentId, 'big')
  assert.equal(cached?.inlineImagesSkipped, undefined)
  assert.equal(cached?.inlineImagesOmitted, undefined)
})

test('正文先返回，内嵌图列入 pending 后逐张加载并写回缓存', async () => {
  const summary = summaryOf({
    uid: 19,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'pic',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:pic" alt="配图">'))
  client.parts.set('3', Buffer.from(PNG_BASE64))

  const fast = await transport.payloadFastOf(
    messageRef('acc-1', 'INBOX', 19),
  )
  // 只发了正文 FETCH，图片留到后续逐张加载。
  assert.ok(
    !client.partQueries().flat().some((item) => item.key === '3'),
  )
  assert.equal(fast.body.inlineImages, undefined)
  assert.deepEqual(fast.body.inlineImagesPending, [
    {
      contentId: 'pic',
      part: '3',
      contentType: 'image/png',
      encoding: 'base64',
      reportedSize: PNG_BYTES.byteLength,
      alt: '配图',
    },
  ])

  const pendingCache = await store.readBody('acc-1', 'INBOX', 19, 100)
  assert.equal(pendingCache?.inlineImagesPending?.[0].contentId, 'pic')
  assert.equal(pendingCache?.html, '<img src="cid:pic" alt="配图">')

  const image = await transport.loadInlineImage(
    messageRef('acc-1', 'INBOX', 19),
    'pic',
  )
  assert.match(image.dataUrl, /^data:image\/png;base64,/)
  assert.equal(image.cached, true)

  const loadedCache = await store.readBody('acc-1', 'INBOX', 19, 100)
  assert.equal(loadedCache?.inlineImages?.[0].contentId, 'pic')
  assert.equal(loadedCache?.inlineImagesPending, undefined)

  const reopened = await transport.payloadFastOf(
    messageRef('acc-1', 'INBOX', 19),
  )
  assert.equal(reopened.body.inlineImagesPending, undefined)
  assert.equal(reopened.body.inlineImages?.[0].contentId, 'pic')
})

test('资源 read 返回本页正文与内嵌图', async () => {
  const summary = summaryOf({
    uid: 21,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'pic',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<p>正文</p><img src="cid:pic">'))
  client.parts.set('3', Buffer.from(PNG_BASE64))

  const items = await transport.read(messageRef('acc-1', 'INBOX', 21))
  // 正文用短占位标出图片位置，图片紧随其后作为独立条目。
  assert.equal(items[0]?.type, 'email')
  assert.equal(items[0]?.text, '正文\n\n[[图片 1]]')
  assert.equal(items[0]?.nextOffset, undefined)
  assert.deepEqual(items[0]?.images, [
    {
      index: 1,
      contentType: 'image/png',
      size: PNG_BYTES.byteLength,
      status: 'attached',
    },
  ])
  const image = items[1]
  assert.equal(image?.type, 'image')
  assert.equal(image?.title, '图片 1')
  const block = image?.['image'] as { data: string; mimeType: string }
  assert.equal(block.mimeType, 'image/png')
  assert.ok(Buffer.from(block.data, 'base64').equals(PNG_BYTES))
  // 图片按需加载并写回正文缓存，详情页随后打开可直接复用。
  assert.ok(client.partQueries().flat().some((item) => item.key === '3'))
  const cached = await store.readBody('acc-1', 'INBOX', 21, 100)
  assert.equal(cached?.inlineImages?.[0]?.contentId, 'pic')
})

test('资源 read：远程图片命中缓存直接返回，不联网也不重新下载', async () => {
  const url = 'https://cdn.example/remote.png'
  const html = `<p>正文</p><img src="${url}" alt="远程">`
  const summary = summaryOf({ uid: 50, bodyCached: true })
  const { client, store, transport, seedTask } = setup(summary, async (target) => {
    await seedCachedHtml(target, summary, html)
    await target.writeRemoteImage(
      { accountId: 'acc-1', folder: 'INBOX', uid: 50 },
      100,
      {
        url,
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        dataUrl: `data:image/png;base64,${PNG_BASE64}`,
      },
    )
  })
  await seedTask

  const items = await transport.read(messageRef('acc-1', 'INBOX', 50))
  assert.equal(items[0]?.type, 'email')
  assert.equal(items[0]?.text, '正文\n\n[[图片 1]]')
  assert.deepEqual(items[0]?.images, [
    {
      index: 1,
      alt: '远程',
      contentType: 'image/png',
      size: PNG_BYTES.byteLength,
      status: 'attached',
    },
  ])
  const image = items[1]
  assert.equal(image?.type, 'image')
  const block = image?.['image'] as { data: string; mimeType: string }
  assert.equal(block.mimeType, 'image/png')
  assert.ok(Buffer.from(block.data, 'base64').equals(PNG_BYTES))
  assert.equal(client.calls.length, 0)
  // 缓存命中保持原样，不会触发清理或覆盖写入。
  assert.ok(
    await store.readRemoteImage(
      { accountId: 'acc-1', folder: 'INBOX', uid: 50 },
      100,
      url,
    ),
  )
  const remoteRows = await store.listResources(
    { accountId: 'acc-1', folder: 'INBOX', uid: 50 },
    'remote',
  )
  const remoteRow = remoteRows.find(
    (row) => row.resourceKey === remoteResourceKey(url),
  )
  assert.ok(remoteRow)
  assert.equal(remoteRow.kind, 'remote')
  assert.equal(remoteRow.url, url)
  assert.equal(remoteRow.cacheState, 'cached')
  assert.equal(remoteRow.contentType, 'image/png')
  assert.equal(remoteRow.size, PNG_BYTES.byteLength)
  assert.equal(remoteRow.uidValidity, 100)
  assert.match(remoteRow.cachePath ?? '', /resources\/remote-/)
  assert.equal(typeof remoteRow.fetchedAt, 'number')
})

test('资源 read：远程图片走安全代理失败时只标记该图，不打断正文', async () => {
  const url = 'http://127.0.0.1/remote.png'
  const html = `<p>正文</p><img src="${url}" alt="内网">`
  const summary = summaryOf({ uid: 51, bodyCached: true })
  const { client, store, transport, seedTask } = setup(summary, async (target) => {
    await seedCachedHtml(target, summary, html)
  })
  await seedTask

  const items = await transport.read(messageRef('acc-1', 'INBOX', 51))
  assert.equal(items.length, 1)
  assert.equal(items[0]?.text, '正文\n\n[[图片 1]]')
  const meta = (items[0]?.images as Array<Record<string, unknown>>)[0]
  assert.equal(meta?.['status'], 'unavailable')
  assert.match(String(meta?.['reason'] ?? ''), /远程图片加载失败.*不可访问/)
  assert.equal(client.calls.length, 0)
  const remoteRow = (
    await store.listResources(
      { accountId: 'acc-1', folder: 'INBOX', uid: 51 },
      'remote',
    )
  ).find((row) => row.resourceKey === remoteResourceKey(url))
  assert.ok(remoteRow)
  assert.equal(remoteRow.cacheState, 'failed')
  assert.equal(remoteRow.cachePath, undefined)
  assert.match(remoteRow.lastError ?? '', /不可访问/)
})

test('资源 read：隐藏追踪像素不占位也不触发加载', async () => {
  const visibleUrl = 'https://cdn.example/visible.png'
  const html =
    '<p>a<img src="http://127.0.0.1/track.gif" width="1" height="1">b</p>' +
    `<p><img src="${visibleUrl}" alt="可见"></p>`
  const summary = summaryOf({ uid: 52, bodyCached: true })
  const { client, transport, seedTask } = setup(summary, async (target) => {
    await seedCachedHtml(target, summary, html)
    await target.writeRemoteImage(
      { accountId: 'acc-1', folder: 'INBOX', uid: 52 },
      100,
      {
        url: visibleUrl,
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        dataUrl: `data:image/png;base64,${PNG_BASE64}`,
      },
    )
  })
  await seedTask

  const items = await transport.read(messageRef('acc-1', 'INBOX', 52))
  assert.equal(items[0]?.text, 'ab\n\n[[图片 1]]')
  assert.equal(items.length, 2)
  assert.equal(
    (items[0]?.images as Array<Record<string, unknown>>)[0]?.['status'],
    'attached',
  )
  assert.equal(client.calls.length, 0)
})

test('资源 read：内嵌图与远程图共享单封 20 MB 总量预算', async () => {
  const each = Buffer.alloc(4 * 1024 * 1024)
  PNG_BYTES.copy(each)
  const eachBase64 = each.toString('base64')
  const urls = Array.from(
    { length: 5 },
    (_, index) => `https://cdn.example/big-${index + 1}.png`,
  )
  const html =
    '<p>正文</p><img src="cid:inline">' +
    urls.map((url, index) => `<img src="${url}" alt="远程 ${index + 1}">`).join('')
  const summary = summaryOf({ uid: 53, bodyCached: true })
  const { client, transport, seedTask } = setup(summary, async (target) => {
    const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 53 }
    await target.setBodyCache(ref, true, 10)
    await target.write(ref, {
      schema: 3,
      uidValidity: 100,
      text: '正文',
      html,
      inlineImages: [
        {
          contentId: 'inline',
          contentType: 'image/png',
          size: PNG_BYTES.byteLength,
          dataUrl: `data:image/png;base64,${PNG_BASE64}`,
        },
      ],
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: Date.now(),
    })
    for (const url of urls) {
      assert.equal(
        await target.writeRemoteImage(ref, 100, {
          url,
          contentType: 'image/png',
          size: each.byteLength,
          dataUrl: `data:image/png;base64,${eachBase64}`,
        }),
        true,
      )
    }
  })
  await seedTask

  const items = await transport.read(messageRef('acc-1', 'INBOX', 53))
  const metas = items[0]?.images as Array<Record<string, unknown>>
  assert.equal(metas.length, 6)
  assert.equal(metas[0]?.['status'], 'attached')
  for (let index = 1; index <= 4; index += 1) {
    assert.equal(metas[index]?.['status'], 'attached')
  }
  assert.equal(metas[5]?.['status'], 'unavailable')
  assert.match(
    String(metas[5]?.['reason'] ?? ''),
    /超过单封 20 MB 图片总量上限/,
  )
  // 1 个正文条目 + 5 张随页返回的图片（内嵌 1 + 远程 4）。
  assert.equal(items.length, 6)
  assert.equal(client.calls.length, 0)
})

test('资源 read 按 offset 分页纯文本正文', async () => {
  const body = 'x'.repeat(9000)
  const summary = summaryOf({
    uid: 30,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: body.length },
    ],
    singlePart: true,
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from(body))

  const ref = messageRef('acc-1', 'INBOX', 30)
  const first = await transport.read(ref)
  assert.equal(first.length, 1)
  assert.equal(String(first[0]?.text).length, 4000)
  assert.equal(first[0]?.textOffset, 0)
  assert.equal(first[0]?.textTotal, 9000)
  assert.equal(first[0]?.nextOffset, 4000)

  const second = await transport.read(ref, {
    offset: Number(first[0]?.nextOffset),
  })
  assert.equal(second[0]?.textOffset, 4000)
  assert.equal(String(second[0]?.text).length, 4000)
  assert.equal(second[0]?.nextOffset, 8000)

  const third = await transport.read(ref, {
    offset: Number(second[0]?.nextOffset),
  })
  assert.equal(String(third[0]?.text).length, 1000)
  assert.equal(third[0]?.nextOffset, undefined)

  // 越界 offset 返回末尾空页，不重复输出。
  const end = await transport.read(ref, { offset: 99999 })
  assert.equal(end[0]?.text, '')
  assert.equal(end[0]?.textOffset, 9000)
  assert.equal(end[0]?.note, '已到正文末尾')
})

test('资源 read 每页最多 6 张内嵌图，offset 接续下一页', async () => {
  const parts: Array<{
    part: string
    filename: string
    contentType: string
    size: number
    encoding: string
    disposition: 'inline'
    contentId: string
    isInline: true
  }> = []
  let html = '<p>看图</p>'
  for (let index = 1; index <= 7; index += 1) {
    parts.push({
      part: String(index + 2),
      filename: `pic-${index}.png`,
      contentType: 'image/png',
      size: PNG_BYTES.byteLength,
      encoding: 'base64',
      disposition: 'inline',
      contentId: `pic-${index}`,
      isInline: true,
    })
    html += `<p>第 ${index} 张</p><img src="cid:pic-${index}">`
  }
  const summary = summaryOf({
    uid: 31,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: html.length },
    ],
    attachments: parts,
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from(html))
  for (const item of parts) client.parts.set(item.part, Buffer.from(PNG_BASE64))

  const ref = messageRef('acc-1', 'INBOX', 31)
  const first = await transport.read(ref)
  assert.equal(first[0]?.type, 'email')
  const firstImages = first.slice(1)
  assert.equal(firstImages.length, 6)
  assert.deepEqual(
    firstImages.map((item) => item.title),
    ['图片 1', '图片 2', '图片 3', '图片 4', '图片 5', '图片 6'],
  )
  const nextOffset = Number(first[0]?.nextOffset)
  assert.ok(Number.isFinite(nextOffset))
  const firstText = String(first[0]?.text)
  // 第 7 张占位不在本页，且页面不会切出半个占位。
  assert.ok(!firstText.includes('[[图片 7]]'))
  assert.ok(!/\[\[图片\s*\d*$/.test(firstText))

  const second = await transport.read(ref, { offset: nextOffset })
  assert.equal(second[0]?.textOffset, nextOffset)
  const secondImages = second.slice(1)
  assert.equal(secondImages.length, 1)
  assert.equal(secondImages[0]?.title, '图片 7')
  assert.equal(second[0]?.nextOffset, undefined)

  // 第二页只补下载第 7 张，前 6 张直接复用缓存。
  const requested = client.partQueries().flat().map((item) => item.key)
  assert.equal(requested.filter((key) => key === '9').length, 1)
  assert.equal(requested.filter((key) => key === '3').length, 1)
  const cached = await store.readBody('acc-1', 'INBOX', 31, 100)
  assert.equal(cached?.inlineImages?.length, 7)
})

test('资源 read 对超大内嵌图只留占位并说明原因', async () => {
  const summary = summaryOf({
    uid: 32,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '9',
        filename: 'big.png',
        contentType: 'image/png',
        size: MAX_INLINE_IMAGE_BYTES + 1,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'big',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<p>正文</p><img src="cid:big">'))

  const items = await transport.read(messageRef('acc-1', 'INBOX', 32))
  assert.equal(items.length, 1)
  assert.match(String(items[0]?.text), /\[\[图片 1\]\]/)
  assert.deepEqual(items[0]?.images, [
    {
      index: 1,
      contentType: 'image/png',
      size: MAX_INLINE_IMAGE_BYTES + 1,
      status: 'unavailable',
      reason: '图片超过 5 MB，未发送',
    },
  ])
  assert.ok(!client.partQueries().flat().some((item) => item.key === '9'))
})

test('完整读取遇到只拉了部分图片的缓存时会补齐并清空 pending', async () => {
  const summary = summaryOf({
    uid: 20,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'pic',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:pic">'))
  client.parts.set('3', Buffer.from(PNG_BASE64))

  await transport.payloadFastOf(messageRef('acc-1', 'INBOX', 20))
  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 20))
  assert.equal(payload.body.inlineImages?.[0].contentId, 'pic')
  assert.equal(payload.body.inlineImagesPending, undefined)

  const cached = await store.readBody('acc-1', 'INBOX', 20, 100)
  assert.equal(cached?.inlineImages?.[0].contentId, 'pic')
  assert.equal(cached?.inlineImagesPending, undefined)
})

test('缓存里的内嵌图被删除后，重新打开会重新下载', async () => {
  const summary = summaryOf({
    uid: 22,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'pic',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:pic">'))
  client.parts.set('3', Buffer.from(PNG_BASE64))

  // 先建立完整缓存（正文 + 内嵌图）。
  await transport.payloadFastOf(messageRef('acc-1', 'INBOX', 22))
  await transport.loadInlineImage(messageRef('acc-1', 'INBOX', 22), 'pic')
  const cached = await store.readBody('acc-1', 'INBOX', 22, 100)
  assert.equal(cached?.inlineImages?.[0]?.contentId, 'pic')

  // 模拟用户手动删除缓存里的图片条目。
  const stripped = { ...cached! }
  delete stripped.inlineImages
  await store.write({ accountId: 'acc-1', folder: 'INBOX', uid: 22 }, stripped)

  // 首屏重新标记为待加载，而不是显示“引用已失效”。
  const reopened = await transport.payloadFastOf(
    messageRef('acc-1', 'INBOX', 22),
  )
  assert.equal(reopened.body.inlineImages, undefined)
  assert.equal(reopened.body.inlineImagesPending?.[0]?.contentId, 'pic')
  assert.equal(reopened.body.inlineImagesSkipped, undefined)

  // 完整读取直接补齐缺失的图片并写回缓存。
  const complete = await transport.payloadOf(
    messageRef('acc-1', 'INBOX', 22),
  )
  assert.equal(complete.body.inlineImages?.[0]?.contentId, 'pic')
  assert.equal(complete.body.inlineImagesPending, undefined)
  assert.match(
    complete.body.inlineImages![0].dataUrl,
    /^data:image\/png;base64,/,
  )
  const repaired = await store.readBody('acc-1', 'INBOX', 22, 100)
  assert.equal(repaired?.inlineImages?.[0]?.contentId, 'pic')
  assert.equal(repaired?.inlineImagesPending, undefined)
})

test('缓存条目的 contentId 被删除后，仍能从正文重新识别 cid', async () => {
  const summary = summaryOf({
    uid: 23,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'pic',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:pic">'))
  client.parts.set('3', Buffer.from(PNG_BASE64))

  await transport.payloadFastOf(messageRef('acc-1', 'INBOX', 23))
  await transport.loadInlineImage(messageRef('acc-1', 'INBOX', 23), 'pic')
  const cached = await store.readBody('acc-1', 'INBOX', 23, 100)

  // 连缓存条目的 contentId 一起删除，只留下一段无主的 dataUrl；
  // 同时塞一个损坏的 skipped 条目，确认缓存读取不会崩。
  const broken = {
    ...cached!,
    inlineImages: cached!.inlineImages!.map(({ contentId, ...rest }) => {
      void contentId
      return rest
    }),
    inlineImagesSkipped: [{ reason: 'missing' }],
  } as unknown as CachedBody
  await store.write({ accountId: 'acc-1', folder: 'INBOX', uid: 23 }, broken)

  // cid 的来源是正文 HTML，不依赖缓存条目；重新打开仍能识别并下载。
  const reopened = await transport.payloadFastOf(
    messageRef('acc-1', 'INBOX', 23),
  )
  assert.equal(reopened.body.inlineImages, undefined)
  assert.equal(reopened.body.inlineImagesPending?.[0]?.contentId, 'pic')

  const image = await transport.loadInlineImage(
    messageRef('acc-1', 'INBOX', 23),
    'pic',
  )
  assert.match(image.dataUrl, /^data:image\/png;base64,/)
  const repaired = await store.readBody('acc-1', 'INBOX', 23, 100)
  assert.equal(repaired?.inlineImages?.[0]?.contentId, 'pic')
})

test('按需加载图片缓存写入失败时仍返回图片并标记 cached=false', async () => {
  const summary = summaryOf({
    uid: 18,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '9',
        filename: 'big.png',
        contentType: 'image/png',
        size: MAX_INLINE_IMAGE_BYTES + 1,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'big',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:big">'))
  client.parts.set('9', Buffer.from(PNG_BASE64))
  await transport.payloadOf(messageRef('acc-1', 'INBOX', 18))
  store.write = async () => {
    throw new Error('磁盘已满')
  }

  const image = await transport.loadInlineImage(
    messageRef('acc-1', 'INBOX', 18),
    'big',
  )
  assert.match(image.dataUrl, /^data:image\/png;base64,/)
  assert.equal(image.cached, false)
})

test('实际返回超过 maxLength 的图片被丢弃并记录实际大小', async () => {
  const summary = summaryOf({
    uid: 6,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'lie.png',
        contentType: 'image/png',
        size: 10,
        encoding: '7bit',
        disposition: 'inline',
        contentId: 'lie',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:lie">'))
  client.parts.set('3', Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 1, 0x41))

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 6))
  assert.equal(payload.body.inlineImagesSkipped!.length, 1)
  assert.equal(payload.body.inlineImagesSkipped![0].reason, 'over_budget')
  assert.equal(
    payload.body.inlineImagesSkipped![0].size,
    MAX_INLINE_IMAGE_BYTES + 1,
  )
})

test('累计实际字节达到 20MB 后不再请求后续批次', async () => {
  const padded = (bytes: number): Buffer => {
    const value = Buffer.alloc(bytes, 0)
    PNG_BYTES.copy(value)
    return value
  }
  const attachments = Array.from({ length: 5 }, (_, index) => ({
    part: String(index + 3),
    filename: `img-${index}.png`,
    contentType: 'image/png',
    size: 1,
    encoding: '7bit',
    disposition: 'inline' as const,
    contentId: `img-${index}`,
    isInline: true,
  }))
  const summary = summaryOf({
    uid: 7,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments,
    singlePart: true,
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set(
    'TEXT',
    Buffer.from(
      attachments.map((item) => `<img src="cid:${item.contentId}">`).join(''),
    ),
  )
  for (const item of attachments) {
    client.parts.set(item.part, padded(5 * 1024 * 1024))
  }

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 7))
  const imageBatches = client.partQueries().filter((batch) =>
    batch.some((item) => item.key !== 'TEXT'),
  )
  assert.equal(imageBatches.length, 1)
  assert.deepEqual(
    imageBatches[0]?.map((item) => item.key),
    ['3', '4', '5', '6'],
  )
  assert.equal(payload.body.inlineImages!.length, 4)
  assert.equal(payload.body.inlineImagesSkipped!.length, 1)
  assert.equal(payload.body.inlineImagesSkipped![0].part, '7')
  assert.equal(payload.body.inlineImagesSkipped![0].reason, 'over_total')
})

test('octet-stream 内嵌图按 magic bytes 判定：真图内联、非图拒绝', async () => {
  const summary = summaryOf({
    uid: 12,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'blob',
        contentType: 'application/octet-stream',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'blob',
        isInline: true,
      },
      {
        part: '4',
        filename: 'fake',
        contentType: 'application/octet-stream',
        size: 24,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'fake',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set(
    'TEXT',
    Buffer.from('<img src="cid:blob"><img src="cid:fake">'),
  )
  client.parts.set('3', Buffer.from(PNG_BASE64))
  client.parts.set(
    '4',
    Buffer.from(Buffer.from('<html>not image</html>').toString('base64')),
  )

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 12))
  assert.equal(payload.body.inlineImages!.length, 1)
  assert.equal(payload.body.inlineImages![0].contentId, 'blob')
  assert.match(payload.body.inlineImages![0].dataUrl, /^data:image\/png;base64,/)
  assert.equal(payload.body.inlineImagesSkipped![0].contentId, 'fake')
  assert.equal(payload.body.inlineImagesSkipped![0].reason, 'unsafe_type')
})

test('声明为 image/png 但实际不是 PNG 时仍拒绝', async () => {
  const summary = summaryOf({
    uid: 13,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'fake.png',
        contentType: 'image/png',
        size: 24,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'fake',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from('<img src="cid:fake">'))
  client.parts.set(
    '3',
    Buffer.from(Buffer.from('<html>not image</html>').toString('base64')),
  )

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 13))
  assert.equal(payload.body.inlineImages, undefined)
  assert.equal(payload.body.inlineImagesSkipped![0].reason, 'unsafe_type')
})

test('HTML part 超过 4MB 时省略 HTML 并标记 too_large', async () => {
  const summary = summaryOf({
    uid: 8,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 4 },
      { part: '2', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 5 * 1024 * 1024 },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('纯文本'))
  client.parts.set('2', Buffer.from('<p>只有一半'))

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 8))
  assert.equal(payload.body.html, undefined)
  assert.equal(payload.body.htmlOmitted, 'too_large')
  assert.equal(payload.body.text, '纯文本')
})

test('索引结构过期：重新取 BODYSTRUCTURE 后重试正文 part', async () => {
  const summary = summaryOf({
    uid: 10,
    bodyParts: [
      { part: '9', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('刷新后的正文'))
  client.structures.push({
    type: 'multipart/alternative',
    childNodes: [
      { type: 'text/plain', parameters: { charset: 'utf-8' }, size: 8 },
    ],
  })

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 10))
  assert.equal(payload.body.text, '刷新后的正文')
  assert.ok(
    client.calls.some((call) => call.query['bodyStructure'] === true),
  )
})

test('HTML part 拉取失败时降级为纯文本并标记 offline', async () => {
  const summary = summaryOf({
    uid: 11,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 4 },
      { part: '2', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('纯文本'))

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 11))
  assert.equal(payload.body.html, undefined)
  assert.equal(payload.body.htmlOmitted, 'offline')
})

test('正文缓存命中时不发起 FETCH', async () => {
  const summary = summaryOf({ uid: 12, bodyCached: true })
  const { client, transport, seedTask } = setup(summary, async (store) => {
    await store.write({ accountId: 'acc-1', folder: 'INBOX', uid: 12 }, {
      schema: 3,
      uidValidity: 100,
      text: '缓存正文',
      textTruncated: false,
      htmlTruncated: false,
      fetchedAt: 1,
    })
  })
  await seedTask

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 12))
  assert.equal(client.calls.length, 0)
  assert.equal(payload.body.text, '缓存正文')
})

test('只有 HTML 的邮件在入库时生成纯文本正文', async () => {
  const summary = summaryOf({
    uid: 13,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 60 },
    ],
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set(
    '1',
    Buffer.from(
      '<p>第一段正文</p><p>第二段 <a href="https://example.com">链接</a></p>',
    ),
  )

  const payload = await transport.payloadOf(messageRef('acc-1', 'INBOX', 13))
  assert.ok(payload.body.text.includes('第一段正文'))
  assert.ok(payload.body.text.includes('第二段'))
  assert.ok(payload.body.text.includes('链接'))

  // cache、DB 与 payload 使用同一份文本。
  const cached = await store.readBody('acc-1', 'INBOX', 13, 100)
  assert.equal(cached?.text, payload.body.text)
  const row = await store.messageOf('acc-1', 'INBOX', 13)
  assert.equal(row?.bodyText, payload.body.text)
  assert.ok(row?.snippet)
})

test('prefetch 触发下载并写入缓存与正文，不构造 payload', async () => {
  const summary = summaryOf({
    uid: 14,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 10 },
    ],
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('预取正文'))

  await transport.prefetch({ accountId: 'acc-1', folder: 'INBOX', uid: 14 })
  assert.equal(client.partQueries().length, 1)
  const cached = await store.readBody('acc-1', 'INBOX', 14, 100)
  assert.equal(cached?.text, '预取正文')
  assert.equal(
    (await store.messageOf('acc-1', 'INBOX', 14))?.bodyText,
    '预取正文',
  )
})

test('prefetch 在缓存文件写入失败时抛错，任务可计入失败', async () => {
  const summary = summaryOf({
    uid: 15,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('正文'))
  store.write = async () => {
    throw new Error('磁盘已满')
  }

  await assert.rejects(
    transport.prefetch({ accountId: 'acc-1', folder: 'INBOX', uid: 15 }),
    /正文缓存写入失败/,
  )
})

test('read 与 prefetch 并发同一 UID 只发起一次 FETCH', async () => {
  const summary = summaryOf({
    uid: 16,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 8 },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('并发正文'))

  // 卡住第一次 FETCH，确保两个入口都进入 inflight 去重路径。
  const original = client.fetchOne.bind(client)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  client.fetchOne = async (uid, query) => {
    await gate
    return original(uid, query)
  }

  const reading = transport.payloadOf(messageRef('acc-1', 'INBOX', 16))
  const prefetching = transport.prefetch({
    accountId: 'acc-1',
    folder: 'INBOX',
    uid: 16,
  })
  release()
  const [payload] = await Promise.all([reading, prefetching])
  assert.equal(client.partQueries().length, 1)
  assert.equal(payload.body.text, '并发正文')
})

test('ls/read 按日期倒序返回文件夹邮件；适配器没有写入入口', async () => {
  const older = summaryOf({ uid: 1, date: 1000, subject: '旧邮件' })
  const newer = summaryOf({ uid: 2, date: 2000, subject: '新邮件' })
  const store = new MemoryStore()
  await store.upsertMessages([older, newer])
  const account = accountOf()
  const transport = new EmailTransport({
    store,
    bodyCache: store,
    tempDir: '/tmp',
    attachmentDir: () => '',
    accounts: () => [account],
    account: (id) => (id === account.id ? account : null),
    connection: async () => null,
    log: () => undefined,
  })

  const entries = await transport.ls(folderRef('acc-1', 'INBOX'))
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['新邮件', '旧邮件'],
  )
  assert.equal(entries[0]?.ref, messageRef('acc-1', 'INBOX', 2))

  const items = await transport.read(folderRef('acc-1', 'INBOX'))
  assert.deepEqual(
    items.map((item) => item.title),
    ['新邮件', '旧邮件'],
  )
  // ResourceAdapter 只读：没有写回入口。
  assert.equal('write' in transport, false)
})

test('资源 read：未保存的普通附件计入 pendingAttachments', async () => {
  const summary = summaryOf({
    uid: 41,
    hasAttachment: true,
    bodyParts: [
      { part: '1', type: 'text/plain', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: '报告.pdf',
        contentType: 'application/pdf',
        size: 10,
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
      {
        part: '4',
        filename: 'pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'pic',
        isInline: true,
      },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('正文'))

  const items = await transport.read(messageRef('acc-1', 'INBOX', 41))
  const attachments = items[0]?.attachments as Array<Record<string, unknown>>
  assert.equal(attachments.length, 2)
  // 内嵌图随正文返回，不要求模型再下载；只有普通附件计入待处理数。
  assert.equal(items[0]?.pendingAttachments, 1)
})

test('附件下载：插件临时目录不存在时自动创建，不再报 ENOENT', async () => {
  const summary = summaryOf({
    uid: 1,
    hasAttachment: true,
    attachments: [
      {
        part: '3',
        filename: '报告.xlsx',
        contentType: 'application/octet-stream',
        size: Buffer.byteLength('附件内容'),
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
  })
  // 模拟 Mac 上的干净环境：plugins/tmp/email 整条父链都不存在。
  const root = await mkdtemp(join(tmpdir(), 'email-temp-'))
  const tempDir = join(root, 'plugins', 'tmp', 'email')
  try {
    const { client, transport, seedTask } = setup(summary, undefined, {
      tempDir,
    })
    await seedTask
    client.parts.set('3', Buffer.from('附件内容'))

    const { ctx, written } = fetchContextOf()

    const result = await transport.fetchAttachments(
      messageRef('acc-1', 'INBOX', 1),
      '3',
      ctx,
    )

    assert.equal(result.attachments.length, 1)
    assert.equal(result.attachments[0]?.error, undefined)
    assert.equal(
      result.attachments[0]?.ref,
      'file:///workspace/emailAttachment/报告.xlsx',
    )
    assert.deepEqual([...written.keys()], ['emailAttachment/报告.xlsx'])
    // 临时目录已创建，且下载用的 .part 文件已清理。
    assert.ok((await stat(tempDir)).isDirectory())
    assert.deepEqual(await readdir(tempDir), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('附件下载：指定 part 时内嵌图走正文链路并写入工作区', async () => {
  const summary = summaryOf({
    uid: 6,
    hasAttachment: true,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'logo.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'logo',
        isInline: true,
      },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('1', Buffer.from('<img src="cid:logo">'))
  client.parts.set('3', Buffer.from(PNG_BASE64))

  const { ctx, written } = fetchContextOf()
  const result = await transport.fetchAttachments(
    messageRef('acc-1', 'INBOX', 6),
    '3',
    ctx,
  )

  assert.equal(result.attachments.length, 1)
  assert.equal(result.attachments[0]?.error, undefined)
  assert.equal(result.attachments[0]?.name, 'logo.png')
  assert.equal(
    result.attachments[0]?.ref,
    'file:///workspace/emailAttachment/logo.png',
  )
  const saved = written.get('emailAttachment/logo.png')
  assert.ok(saved)
  assert.deepEqual(Buffer.from(saved), PNG_BYTES)
})

test('附件下载：不传 part 时只处理普通附件，内嵌图保持随正文返回', async () => {
  const summary = summaryOf({
    uid: 7,
    hasAttachment: true,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: 4 },
    ],
    attachments: [
      {
        part: '3',
        filename: 'logo.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'logo',
        isInline: true,
      },
      {
        part: '4',
        filename: '报告.xlsx',
        contentType: 'application/octet-stream',
        size: Buffer.byteLength('附件内容'),
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('4', Buffer.from('附件内容'))

  const { ctx, written } = fetchContextOf()
  const result = await transport.fetchAttachments(
    messageRef('acc-1', 'INBOX', 7),
    undefined,
    ctx,
  )

  assert.deepEqual(
    result.attachments.map((item) => item.part),
    ['4'],
  )
  assert.deepEqual([...written.keys()], ['emailAttachment/报告.xlsx'])
  // 内嵌图没有发起 part 请求。
  assert.ok(
    !client.partQueries().flat().some((query) => query.key === '3'),
  )
})

test('附件下载：页面路径不套用助手单次预算，按 part 直接落盘', async () => {
  const summary = summaryOf({
    uid: 9,
    hasAttachment: true,
    attachments: [
      {
        part: '3',
        filename: '大文件.bin',
        contentType: 'application/octet-stream',
        // 超过助手的单附件读取上限；页面下载不应被这个预算拦住。
        size: 30 * 1024 * 1024,
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
  })
  const { client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('3', Buffer.from('实际内容'))

  const { ctx, written } = fetchContextOf()
  const ref = messageRef('acc-1', 'INBOX', 9)
  // 助手路径仍按读取预算拒绝，保证 AI 上下文边界不变。
  const agent = await transport.fetchAttachments(ref, '3', ctx)
  assert.match(agent.attachments[0]?.error ?? '', /超过 25 MB/)
  assert.deepEqual([...written.keys()], [])

  // 页面「下载」只负责落盘，与助手共用同一目标目录。
  const result = await transport.downloadAttachmentTo(ref, '3', ctx)
  assert.equal(result.attachments.length, 1)
  assert.equal(result.attachments[0]?.error, undefined)
  assert.equal(result.attachments[0]?.name, '大文件.bin')
  assert.equal(
    result.attachments[0]?.ref,
    'file:///workspace/emailAttachment/大文件.bin',
  )
  assert.deepEqual([...written.keys()], ['emailAttachment/大文件.bin'])
})

test('附件下载：用户设置的下载目录优先于旧的保存路径', async () => {
  const summary = summaryOf({
    uid: 11,
    hasAttachment: true,
    attachments: [
      {
        part: '3',
        filename: '报告.xlsx',
        contentType: 'application/octet-stream',
        size: Buffer.byteLength('附件内容'),
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
  })
  const root = await mkdtemp(join(tmpdir(), 'email-dir-'))
  const oldDir = join(root, 'old')
  const configuredDir = join(root, 'configured')
  const oldPath = join(oldDir, '报告.xlsx')
  const expected = join(configuredDir, '报告.xlsx')
  try {
    await mkdir(oldDir)
    const ref = messageRef('acc-1', 'INBOX', 11)
    const mailRef = { accountId: 'acc-1', folder: 'INBOX', uid: 11 }
    const { client, transport, seedTask, store } = setup(summary, undefined, {
      attachmentDir: configuredDir,
    })
    await seedTask
    client.parts.set('3', Buffer.from('附件内容'))
    // 旧记录指向已丢失的文件，模拟用户之后修改了附件下载目录。
    await store.setAttachmentSaved(mailRef, '3', oldPath)

    const { ctx, written } = fetchContextOf()
    const result = await transport.fetchAttachments(ref, '3', ctx)

    assert.equal(result.attachments[0]?.error, undefined)
    assert.equal(result.attachments[0]?.ref, pathToFileURL(expected).href)
    assert.equal(await readFile(expected, 'utf8'), '附件内容')
    const rows = await store.listAttachments(mailRef)
    assert.equal(
      rows.find((row) => row.part === '3')?.savedPath,
      expected,
    )
    assert.equal(
      (await store.listResources(mailRef, 'attachment'))[0]?.contentSha256,
      sha256Hex('附件内容'),
    )
    // 既不写工作区，也不写回旧目录。
    assert.deepEqual([...written.keys()], [])
    assert.equal(await stat(oldPath).catch(() => null), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('附件下载：未设置目录时丢失的旧副本写回原路径', async () => {
  const summary = summaryOf({
    uid: 12,
    hasAttachment: true,
    attachments: [
      {
        part: '3',
        filename: '报告.xlsx',
        contentType: 'application/octet-stream',
        size: Buffer.byteLength('附件内容'),
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
  })
  const root = await mkdtemp(join(tmpdir(), 'email-dir-'))
  const oldDir = join(root, 'old')
  const oldPath = join(oldDir, '报告.xlsx')
  try {
    await mkdir(oldDir)
    const ref = messageRef('acc-1', 'INBOX', 12)
    const mailRef = { accountId: 'acc-1', folder: 'INBOX', uid: 12 }
    const { client, transport, seedTask, store } = setup(summary)
    await seedTask
    client.parts.set('3', Buffer.from('附件内容'))
    await store.setAttachmentSaved(mailRef, '3', oldPath)

    const { ctx, written } = fetchContextOf()
    const result = await transport.fetchAttachments(ref, '3', ctx)

    assert.equal(result.attachments[0]?.ref, pathToFileURL(oldPath).href)
    assert.equal(await readFile(oldPath, 'utf8'), '附件内容')
    assert.deepEqual([...written.keys()], [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ─── 本地草稿资源 ───────────────────────────────────────────────────

function draftOf(overrides: Partial<DraftRow> = {}): DraftRow {
  return {
    id: 'draft-1',
    accountId: 'acc-1',
    references: [],
    to: [{ addr: 'to@example.com' }],
    cc: [],
    bcc: [],
    subject: '草稿标题',
    bodyText: '纯文本正文',
    attachments: [],
    updatedAt: 1000,
    ...overrides,
  }
}

/** 内存草稿库；transport 只读草稿，删除走页面 API，这里不模拟写入。 */
function draftStoreOf(rows: DraftRow[]): DraftsStore {
  const byId = new Map(rows.map((row) => [row.id, row]))
  return {
    saveDraft: async () => {
      throw new Error('not used')
    },
    listDrafts: async (accountId) =>
      [...byId.values()].filter(
        (row) => accountId === null || row.accountId === accountId,
      ),
    getDraft: async (id) => byId.get(id) ?? null,
    removeDraft: async (id) => {
      byId.delete(id)
    },
  }
}

function draftTransportOf(drafts: DraftsStore): EmailTransport {
  const store = new MemoryStore()
  const account = accountOf()
  return new EmailTransport({
    store,
    drafts,
    bodyCache: store,
    tempDir: '/tmp',
    attachmentDir: () => '',
    accounts: () => [account],
    account: (id) => (id === account.id ? account : null),
    connection: async () => null,
    log: () => undefined,
  })
}

test('本地草稿：email:// 根目录与 drafts 目录可发现、可列出', async () => {
  const transport = draftTransportOf(
    draftStoreOf([
      draftOf({ id: 'd1', subject: '较早', updatedAt: 1000 }),
      draftOf({ id: 'd2', subject: '较新', updatedAt: 3000 }),
    ]),
  )

  const root = await transport.ls('email://')
  assert.deepEqual(
    root.map((entry) => entry.name),
    ['工作邮箱', '本地草稿'],
  )
  assert.equal(root[1]?.ref, DRAFTS_REF)

  const entries = await transport.ls(DRAFTS_REF)
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['较新', '较早'],
  )
  assert.deepEqual(
    entries.map((entry) => entry.ref),
    [draftRef('d2'), draftRef('d1')],
  )

  const items = await transport.read(DRAFTS_REF)
  assert.deepEqual(
    items.map((item) => item.title),
    ['较新', '较早'],
  )
  assert.equal(items[0]?.type, 'draft')
  assert.equal(items[0]?.account, '工作邮箱')

  // 根资源的 read 也提供草稿目录入口。
  const rootItems = await transport.read('email://')
  assert.ok(rootItems.some((item) => item.ref === DRAFTS_REF))
})

test('本地草稿：read 返回正文、内嵌图与附件引用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'email-draft-'))
  try {
    const attachment = join(dir, '报告.txt')
    await writeFile(attachment, '附件内容')
    const html =
      '<p>你好</p>' +
      `<p><img src="data:image/png;base64,${PNG_BASE64}" alt="logo"></p>` +
      '<p><img src="data:image/svg+xml;base64,PHN2Zz4="></p>'
    const transport = draftTransportOf(
      draftStoreOf([
        draftOf({
          id: 'd1',
          subject: '带图草稿',
          bodyText: '不应使用',
          bodyHtml: html,
          attachments: [{ path: attachment, name: '报告.txt', size: 12 }],
          bcc: [{ addr: 'bcc@example.com' }],
        }),
      ]),
    )

    const items = await transport.read(draftRef('d1'))
    const draft = items[0]!
    assert.equal(draft.type, 'draft')
    assert.equal(draft.title, '带图草稿')
    assert.deepEqual(draft.to, ['to@example.com'])
    assert.deepEqual(draft.bcc, ['bcc@example.com'])
    // 有 HTML 时以 HTML 为准，正文转成纯文本。
    assert.match(String(draft.text), /你好/)
    assert.ok(!String(draft.text).includes('不应使用'))
    assert.match(String(draft.note), /内嵌图片/)

    const attachments = draft.attachments as Array<Record<string, unknown>>
    assert.equal(attachments[0]?.name, '报告.txt')
    assert.match(String(attachments[0]?.ref), /^file:\/\//)

    // PNG 通过真实字节校验；SVG 即使声明为 image 也按不可用返回。
    const images = draft.images as Array<Record<string, unknown>>
    assert.equal(images.length, 2)
    assert.equal(images[0]?.status, 'attached')
    assert.equal(images[1]?.status, 'unavailable')
    const imageItems = items.filter((item) => item.type === 'image')
    assert.equal(imageItems.length, 1)
    assert.equal(
      (imageItems[0]?.image as { mimeType: string }).mimeType,
      'image/png',
    )

    // 不暴露 HTML；附件只给 file:// 引用，不带原始磁盘路径字段。
    assert.equal(draft.html, undefined)
    assert.equal(draft.bodyHtml, undefined)
    assert.ok(!('path' in attachments[0]!))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('本地草稿：正文按页返回，可用 offset 继续', async () => {
  const transport = draftTransportOf(
    draftStoreOf([
      draftOf({ id: 'long', bodyText: '字'.repeat(10), bodyHtml: undefined }),
    ]),
  )
  const first = await transport.read(draftRef('long'), { limit: 4 })
  assert.equal(first[0]?.text, '字字字字')
  assert.equal(first[0]?.nextOffset, 4)

  const second = await transport.read(draftRef('long'), {
    limit: 4,
    offset: first[0]?.nextOffset as number,
  })
  assert.equal(second[0]?.text, '字字字字')
  assert.equal(second[0]?.textOffset, 4)
})

test('本地草稿：缺失草稿、无效引用与搜索都明确报错', async () => {
  const transport = draftTransportOf(
    draftStoreOf([draftOf({ id: 'd1' })]),
  )
  await assert.rejects(
    transport.read(draftRef('missing')),
    /本地草稿不存在/,
  )
  await assert.rejects(
    transport.read('email://drafts/a/b'),
    /无效的本地草稿引用/,
  )
  await assert.rejects(
    transport.grep(DRAFTS_REF, '你好'),
    /本地草稿不支持搜索/,
  )
})

test('本地草稿：后端没有草稿库时不出现草稿目录', async () => {
  const store = new MemoryStore()
  const account = accountOf()
  const transport = new EmailTransport({
    store,
    bodyCache: store,
    tempDir: '/tmp',
    attachmentDir: () => '',
    accounts: () => [account],
    account: (id) => (id === account.id ? account : null),
    connection: async () => null,
    log: () => undefined,
  })

  const root = await transport.ls('email://')
  assert.deepEqual(
    root.map((entry) => entry.name),
    ['工作邮箱'],
  )
  await assert.rejects(transport.ls(DRAFTS_REF), /本地草稿不可用/)
})

test('本地草稿：单次最多返回 6 张内嵌图，多余的标记为不可用', async () => {
  const image = `<img src="data:image/png;base64,${PNG_BASE64}">`
  const transport = draftTransportOf(
    draftStoreOf([
      draftOf({
        id: 'many',
        bodyText: undefined,
        bodyHtml: `<p>图</p>${image.repeat(8)}`,
      }),
    ]),
  )
  const items = await transport.read(draftRef('many'))
  const images = items[0]?.images as Array<Record<string, unknown>>
  assert.equal(images.length, 8)
  assert.equal(
    images.filter((item) => item.status === 'attached').length,
    6,
  )
  assert.match(String(images[6]?.reason), /6 张图片上限/)
  assert.equal(items.filter((item) => item.type === 'image').length, 6)
})

// ─── 超大附件保存记录与免授权定位 ─────────────────────────────────

/** 阿里企业邮超大附件正文块：标题 span + 下载页链接。 */
function largeHtmlOf(
  items: Array<{ id: string; name: string; size: string }>,
): string {
  return items
    .map(
      (item) =>
        `<p><span title="${item.name}(${item.size})">${item.name}</span>` +
        `<a href="https://work.aliyun.com/alimail/openLinks/downloadMimeMetaDiskBigAttach?id=${item.id}">进入下载页面</a></p>`,
    )
    .join('')
}

/** 直接写入正文缓存并标记已缓存，避免测试触发 IMAP 正文拉取。 */
async function seedCachedHtml(
  store: MemoryStore,
  summary: MessageRow,
  html: string,
): Promise<void> {
  const ref = {
    accountId: summary.accountId,
    folder: summary.folder,
    uid: summary.uid,
  }
  await store.setBodyCache(ref, true, 10)
  await store.write(ref, {
    schema: 3,
    uidValidity: summary.uidValidity,
    text: '见附件',
    html,
    textTruncated: false,
    htmlTruncated: false,
    fetchedAt: Date.now(),
  })
}

test('locate：只查本地状态，区分已保存、文件缺失与大小不符', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'email-locate-'))
  try {
    const ordinaryFile = join(tempDir, '报告.pdf')
    const largeFile = join(tempDir, '包.zip')
    await writeFile(ordinaryFile, 'PDFDATA')
    await writeFile(largeFile, 'ZIPDATA')
    const summary = summaryOf({
      uid: 7,
      bodyCached: true,
      hasAttachment: true,
      attachments: [
        {
          part: '2',
          filename: '报告.pdf',
          contentType: 'application/pdf',
          size: 7,
          encoding: 'base64',
          disposition: 'attachment',
          isInline: false,
        },
      ],
    })
    const { store, client, transport, seedTask } = setup(
      summary,
      async (target) => {
        const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 7 }
        await seedCachedHtml(
          target,
          summary,
          largeHtmlOf([
            { id: 'item-ok', name: '包.zip', size: '7KB' },
            { id: 'item-missing', name: '缺失.zip', size: '1KB' },
            { id: 'item-mismatch', name: '不符.zip', size: '2KB' },
          ]),
        )
        await target.setAttachmentSaved(ref, '2', ordinaryFile)
        await target.setLargeAttachmentSaved({
          ref,
          itemId: 'item-ok',
          filename: '包.zip',
          size: 7,
          savedPath: largeFile,
        })
        await target.setLargeAttachmentSaved({
          ref,
          itemId: 'item-missing',
          filename: '缺失.zip',
          size: 5,
          savedPath: join(tempDir, 'missing.zip'),
        })
        await target.setLargeAttachmentSaved({
          ref,
          itemId: 'item-mismatch',
          filename: '不符.zip',
          size: 999,
          savedPath: largeFile,
        })
      },
    )
    await seedTask

    const located = await transport.locateAttachments(
      messageRef('acc-1', 'INBOX', 7),
    )
    // 纯本地：不产生任何 IMAP 请求。
    assert.equal(client.calls.length, 0)
    assert.equal(located.pendingAttachments, 0)
    assert.equal(located.attachments[0]?.saved, true)
    assert.equal(
      located.attachments[0]?.ref,
      pathToFileURL(ordinaryFile).href,
    )
    assert.deepEqual(
      located.largeAttachments.map((item) => [
        item.name,
        item.saved,
        item.size ?? null,
      ]),
      [
        ['包.zip', true, 7],
        ['缺失.zip', false, null],
        ['不符.zip', false, null],
      ],
    )
    assert.equal(located.pendingLargeAttachments, 2)
    // 返回里不能出现服务商下载地址；本地路径只以 file:// 引用形式出现。
    const serialized = JSON.stringify(located)
    assert.ok(!serialized.includes('work.aliyun.com'))
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('按保存路径反查来源邮件：支持 file://、绝对路径规范化、跨邮件与软删标记', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'email-saved-locate-'))
  try {
    const savedPath = join(tempDir, '设计 图.png')
    const active = summaryOf({
      uid: 7,
      subject: '设计稿',
      from: [{ name: '设计师', addr: 'design@example.com' }],
    })
    const deleted = summaryOf({
      uid: 9,
      subject: '旧稿',
      deletedAt: 123,
    })
    const { store, client, transport, seedTask } = setup(
      active,
      async (target) => {
        await target.upsertMessages([deleted])
        await target.upsertResources(
          { accountId: 'acc-1', folder: 'INBOX', uid: 7 },
          [
            {
              resourceKey: 'inline:pic',
              kind: 'inline',
              contentId: 'pic',
              filename: '设计 图.png',
              contentType: 'image/png',
              size: PNG_BYTES.byteLength,
              savedPath,
              savedAt: 100,
            },
          ],
        )
        await target.upsertResources(
          { accountId: 'acc-1', folder: 'INBOX', uid: 9 },
          [
            {
              resourceKey: 'remote:old',
              kind: 'remote',
              filename: '旧图.png',
              contentType: 'image/png',
              size: 10,
              savedPath,
              savedAt: 200,
            },
          ],
        )
      },
    )
    await seedTask

    const result = await transport.locateSavedFile(
      pathToFileURL(savedPath).href,
    )
    assert.equal(result.path, savedPath)
    assert.deepEqual(
      result.matches.map((item) => [
        item.kind,
        item.email.ref,
        item.email.deleted ?? false,
        item.savedAt,
        item.name,
      ]),
      [
        ['remote', 'email://acc-1/INBOX/9', true, 200, '旧图.png'],
        ['inline', 'email://acc-1/INBOX/7', false, 100, '设计 图.png'],
      ],
    )
    const activeMatch = result.matches[1]
    assert.equal(activeMatch?.email.subject, '设计稿')
    assert.equal(activeMatch?.email.from, '设计师 <design@example.com>')
    assert.equal(activeMatch?.email.date, active.date)
    assert.equal(activeMatch?.contentType, 'image/png')
    assert.equal(activeMatch?.size, PNG_BYTES.byteLength)
    // 纯本地查询，不触达 IMAP。
    assert.equal(client.calls.length, 0)

    // 裸绝对路径与带 .. 的路径都规范化为保存时的路径。
    const bare = await transport.locateSavedFile(savedPath)
    assert.deepEqual(bare, result)
    const dotted = await transport.locateSavedFile(
      join(tempDir, 'sub', '..', '设计 图.png'),
    )
    assert.equal(dotted.path, savedPath)
    assert.equal(dotted.matches.length, 2)

    await assert.rejects(
      async () => transport.locateSavedFile('relative.png'),
      /绝对路径/,
    )
    await assert.rejects(
      async () => transport.locateSavedFile('   '),
      /缺少本地文件路径/,
    )
    const none = await transport.locateSavedFile(
      join(tempDir, 'missing.png'),
    )
    assert.deepEqual(none.matches, [])
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('read：超大附件返回可读 ref，待下载数只计没有副本的条目', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'email-read-large-'))
  try {
    const largeFile = join(tempDir, '包.zip')
    await writeFile(largeFile, 'ZIPDATA')
    const summary = summaryOf({ uid: 8, bodyCached: true })
    const { store, transport, seedTask } = setup(summary, async (target) => {
      const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 8 }
      await seedCachedHtml(
        target,
        summary,
        largeHtmlOf([
          { id: 'item-ok', name: '包.zip', size: '7KB' },
          { id: 'item-new', name: '新文件.zip', size: '1KB' },
        ]),
      )
      await target.setLargeAttachmentSaved({
        ref,
        itemId: 'item-ok',
        filename: '包.zip',
        size: 7,
        savedPath: largeFile,
      })
    })
    await seedTask

    const items = await transport.read(messageRef('acc-1', 'INBOX', 8))
    assert.deepEqual(items[0]?.largeAttachments, [
      {
        index: 0,
        name: '包.zip',
        sizeLabel: '7KB',
        size: 7,
        ref: pathToFileURL(largeFile).href,
      },
      { index: 1, name: '新文件.zip', sizeLabel: '1KB' },
    ])
    assert.equal(items[0]?.pendingLargeAttachments, 1)

    // 全部保存后 pending 仍输出，值为 0，助手据此不再调用 fetchLarge。
    await store.setLargeAttachmentSaved({
      ref: { accountId: 'acc-1', folder: 'INBOX', uid: 8 },
      itemId: 'item-new',
      filename: '新文件.zip',
      size: 7,
      savedPath: largeFile,
    })
    const again = await transport.read(messageRef('acc-1', 'INBOX', 8))
    assert.equal(again[0]?.pendingLargeAttachments, 0)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('fetchLarge：保存记录可读时直接复用，不访问服务商', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'email-fetch-large-'))
  const originalFetch = globalThis.fetch
  let networkCalls = 0
  globalThis.fetch = (async () => {
    networkCalls += 1
    throw new Error('不应访问网络')
  }) as typeof fetch
  try {
    const largeFile = join(tempDir, '包.zip')
    await writeFile(largeFile, 'ZIPDATA')
    const summary = summaryOf({ uid: 9, bodyCached: true })
    const { transport, seedTask } = setup(summary, async (target) => {
      const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 9 }
      await seedCachedHtml(
        target,
        summary,
        largeHtmlOf([{ id: 'item-ok', name: '包.zip', size: '7KB' }]),
      )
      await target.setLargeAttachmentSaved({
        ref,
        itemId: 'item-ok',
        filename: '包.zip',
        size: 7,
        savedPath: largeFile,
      })
    })
    await seedTask

    const result = await transport.fetchLargeAttachment(
      messageRef('acc-1', 'INBOX', 9),
      0,
      fetchContextOf().ctx,
    )
    assert.equal(networkCalls, 0)
    assert.equal(result.attachments[0]?.size, 7)
    assert.equal(result.attachments[0]?.ref, pathToFileURL(largeFile).href)
  } finally {
    globalThis.fetch = originalFetch
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('saveLargeTo：优先复制本地副本并把新目标写回保存记录', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'email-save-large-'))
  try {
    const source = join(tempDir, '包.zip')
    const destination = join(tempDir, '另存.zip')
    await writeFile(source, 'ZIPDATA')
    const summary = summaryOf({ uid: 10, bodyCached: true })
    const { store, transport, seedTask } = setup(summary, async (target) => {
      const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 10 }
      await seedCachedHtml(
        target,
        summary,
        largeHtmlOf([{ id: 'item-ok', name: '包.zip', size: '7KB' }]),
      )
      await target.setLargeAttachmentSaved({
        ref,
        itemId: 'item-ok',
        filename: '包.zip',
        size: 7,
        savedPath: source,
      })
    })
    await seedTask

    const saved = await transport.saveLargeAttachmentTo(
      messageRef('acc-1', 'INBOX', 10),
      0,
      destination,
    )
    assert.equal(saved.name, '包.zip')
    assert.equal(saved.size, 7)
    assert.equal(await readFile(destination, 'utf8'), 'ZIPDATA')
    const records = await store.listLargeAttachmentSaves({
      accountId: 'acc-1',
      folder: 'INBOX',
      uid: 10,
    })
    assert.equal(records[0]?.savedPath, destination)
    assert.equal(records[0]?.size, 7)
    const largeResource = (
      await store.listResources(
        { accountId: 'acc-1', folder: 'INBOX', uid: 10 },
        'large',
      )
    )[0]
    assert.equal(largeResource?.savedPath, destination)
    assert.equal(largeResource?.contentSha256, sha256Hex('ZIPDATA'))
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('saveLargeTo：保存记录写入失败只记日志，不影响文件写出', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'email-save-large-fail-'))
  try {
    const source = join(tempDir, '包.zip')
    const destination = join(tempDir, '另存.zip')
    await writeFile(source, 'ZIPDATA')
    const summary = summaryOf({ uid: 10, bodyCached: true })
    const { store, transport, seedTask, logs } = setup(
      summary,
      async (target) => {
        const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 10 }
        await seedCachedHtml(
          target,
          summary,
          largeHtmlOf([{ id: 'item-ok', name: '包.zip', size: '7KB' }]),
        )
        await target.setLargeAttachmentSaved({
          ref,
          itemId: 'item-ok',
          filename: '包.zip',
          size: 7,
          savedPath: source,
        })
      },
    )
    await seedTask
    store.setLargeAttachmentSaved = async () => {
      throw new Error('资源表不可写')
    }

    const saved = await transport.saveLargeAttachmentTo(
      messageRef('acc-1', 'INBOX', 10),
      0,
      destination,
    )
    assert.equal(saved.name, '包.zip')
    assert.equal(saved.size, 7)
    assert.equal(await readFile(destination, 'utf8'), 'ZIPDATA')
    assert.ok(
      logs.some((line) => line.includes('超大附件保存记录写入失败')),
      '应记录保存记录写入失败日志',
    )
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('正文资源状态：首屏登记内嵌图占位与远程图元数据，分步加载后更新为 cached', async () => {
  const remoteUrl = 'https://cdn.example/status.png'
  const html = `<p>正文</p><img src="cid:pic"><img src="${remoteUrl}">`
  const summary = summaryOf({
    uid: 61,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: html.length },
    ],
    attachments: [
      {
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'pic',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from(html))
  client.parts.set('3', Buffer.from(PNG_BASE64))
  const ref = { accountId: 'acc-1', folder: 'INBOX', uid: 61 }

  await transport.payloadFastOf(messageRef('acc-1', 'INBOX', 61))
  const initial = await store.listResources(ref)
  const pendingInline = initial.find(
    (row) => row.resourceKey === inlineResourceKey('pic'),
  )
  assert.ok(pendingInline)
  assert.equal(pendingInline.kind, 'inline')
  assert.equal(pendingInline.contentId, 'pic')
  assert.equal(pendingInline.part, '3')
  assert.equal(pendingInline.cacheState, 'none')
  assert.equal(pendingInline.cachePath, undefined)
  assert.equal(pendingInline.uidValidity, undefined)
  const remoteMeta = initial.find(
    (row) => row.resourceKey === remoteResourceKey(remoteUrl),
  )
  assert.ok(remoteMeta)
  assert.equal(remoteMeta.kind, 'remote')
  assert.equal(remoteMeta.url, remoteUrl)
  assert.equal(remoteMeta.cacheState, 'none')

  await transport.loadInlineImage(
    messageRef('acc-1', 'INBOX', 61),
    'pic',
  )
  const loaded = (
    await store.listResources(ref, 'inline')
  ).find((row) => row.resourceKey === inlineResourceKey('pic'))
  assert.ok(loaded)
  assert.equal(loaded.cacheState, 'cached')
  assert.equal(loaded.contentType, 'image/png')
  assert.equal(loaded.size, PNG_BYTES.byteLength)
  assert.match(loaded.cachePath ?? '', /resources\/inline-/)
  assert.equal(loaded.uidValidity, 100)
  assert.equal(typeof loaded.fetchedAt, 'number')

  // 重新打开命中缓存时不能把已加载的内嵌图降级。
  await transport.payloadFastOf(messageRef('acc-1', 'INBOX', 61))
  const reopened = (
    await store.listResources(ref, 'inline')
  ).find((row) => row.resourceKey === inlineResourceKey('pic'))
  assert.equal(reopened?.cacheState, 'cached')
})

test('正文资源状态登记失败只记日志，不影响正文读取与内嵌图加载', async () => {
  const html = '<p>正文</p><img src="cid:pic">'
  const summary = summaryOf({
    uid: 62,
    bodyParts: [
      { part: '1', type: 'text/html', charset: 'utf-8', encoding: '7bit', size: html.length },
    ],
    attachments: [
      {
        part: '3',
        filename: 'pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        encoding: 'base64',
        disposition: 'inline',
        contentId: 'pic',
        isInline: true,
      },
    ],
    singlePart: true,
  })
  const { store, client, transport, logs, seedTask } = setup(summary)
  await seedTask
  client.parts.set('TEXT', Buffer.from(html))
  client.parts.set('3', Buffer.from(PNG_BASE64))
  store.upsertResources = async () => {
    throw new Error('资源表不可写')
  }

  const payload = await transport.payloadFastOf(
    messageRef('acc-1', 'INBOX', 62),
  )
  assert.equal(payload.body.html, html)
  const image = await transport.loadInlineImage(
    messageRef('acc-1', 'INBOX', 62),
    'pic',
  )
  assert.match(image.dataUrl, /^data:image\/png;base64,/)
  assert.ok(logs.some((line) => line.includes('正文资源状态登记失败')))
  assert.ok(logs.some((line) => line.includes('内嵌图片资源状态写入失败')))
})

test('locateSavedFile：路径与内容 SHA-256 联合匹配，区分已校验与降级结果', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'email-locate-hash-'))
  try {
    const p1 = join(tempDir, 'p1.png')
    const p2 = join(tempDir, 'p2.png')
    const legacyFile = join(tempDir, 'legacy.png')
    const changedFile = join(tempDir, 'changed.png')
    const otherPath = join(tempDir, 'other.png')
    const missingPath = join(tempDir, 'missing.png')
    const missingWithHash = join(tempDir, 'missing-with-hash.bin')
    const dirPath = join(tempDir, 'a-directory')
    await writeFile(p1, 'content-A')
    await writeFile(p2, 'content-A')
    await writeFile(legacyFile, 'legacy-bytes')
    await writeFile(changedFile, 'content-B')
    await writeFile(otherPath, 'content-B')
    await mkdir(dirPath)
    const hashA = sha256Hex('content-A')
    const hashB = sha256Hex('content-B')
    const hashS = sha256Hex('content-S')

    const summary = summaryOf({ uid: 1, subject: '邮件 1' })
    const { store, client, transport, seedTask } = setup(summary, async (target) => {
      const others = Array.from({ length: 12 }, (_, index) =>
        summaryOf({ uid: index + 2, subject: `邮件 ${index + 2}` }),
      )
      await target.upsertMessages(others)
      const add = async (
        uid: number,
        input: Record<string, unknown>,
      ): Promise<void> => {
        await target.upsertResources(
          { accountId: 'acc-1', folder: 'INBOX', uid },
          [
            {
              resourceKey: `r:${uid}`,
              kind: 'attachment',
              part: '2',
              contentType: 'image/png',
              size: 10,
              ...input,
            } as Parameters<typeof target.upsertResources>[1][number],
          ],
        )
      }
      await add(1, {
        filename: '图A.png',
        savedPath: p1,
        savedAt: 100,
        contentSha256: hashA,
      })
      await add(2, {
        filename: '误记.png',
        savedPath: p1,
        savedAt: 300,
        contentSha256: hashB,
      })
      await add(3, {
        filename: '同内容B.png',
        savedPath: p2,
        savedAt: 200,
        contentSha256: hashA,
      })
      await add(4, {
        filename: '已发送.png',
        contentSha256: hashA,
      })
      await add(5, {
        filename: '旧无哈希.png',
        savedPath: p1,
        savedAt: 400,
      })
      await add(6, {
        filename: '旧数据.png',
        savedPath: legacyFile,
        savedAt: 150,
      })
      await add(7, {
        filename: '旧内容.png',
        savedPath: changedFile,
        savedAt: 120,
        contentSha256: hashA,
      })
      await add(8, {
        filename: '新内容.png',
        savedPath: changedFile,
        savedAt: 220,
        contentSha256: hashB,
      })
      await add(9, {
        filename: '同内容C.png',
        savedPath: otherPath,
        savedAt: 180,
        contentSha256: hashB,
      })
      await add(10, {
        filename: '缺失.png',
        savedPath: missingPath,
        savedAt: 130,
      })
      await add(11, {
        filename: '缺失有哈希.png',
        savedPath: missingWithHash,
        savedAt: 140,
        contentSha256: hashS,
      })
      await add(12, {
        filename: '目录.png',
        savedPath: dirPath,
        savedAt: 160,
      })
      await add(13, {
        kind: 'remote',
        filename: '远程图.png',
        savedPath: p1,
        savedAt: 90,
        contentSha256: hashA,
        url: 'https://secret.example/tracker.png',
        cachePath: 'cache/acc-1/folders/INBOX/bodies/13/resources/remote-abc.bin',
        cacheState: 'cached',
      })
    })
    await seedTask

    // 文件可读：只保留内容哈希命中的行；同路径且同哈希标记 path+hash。
    const p1Result = await transport.locateSavedFile(p1)
    assert.equal(p1Result.path, p1)
    assert.equal(p1Result.contentHash, hashA)
    const p1ByUid = new Map(
      p1Result.matches.map((item) => [item.email.ref.split('/').pop(), item]),
    )
    // 同路径但哈希不符/无哈希的行（2、5）被丢弃。
    assert.equal(p1ByUid.has('2'), false)
    assert.equal(p1ByUid.has('5'), false)
    const match1 = p1ByUid.get('1')
    assert.equal(match1?.match, 'path+hash')
    assert.equal(match1?.verified, true)
    assert.equal(match1?.savedPath, p1)
    assert.equal(match1?.contentSha256, hashA)
    assert.equal(match1?.name, '图A.png')
    // 同内容另一封邮件：仅 hash 命中，保留记录里的原保存路径。
    const match3 = p1ByUid.get('3')
    assert.equal(match3?.match, 'hash')
    assert.equal(match3?.verified, true)
    assert.equal(match3?.savedPath, p2)
    assert.equal(match3?.contentSha256, hashA)
    // 已发送副本没有 savedPath，但 hash 命中。
    const sentMatch = p1ByUid.get('4')
    assert.equal(sentMatch?.match, 'hash')
    assert.equal(sentMatch?.verified, true)
    assert.equal(sentMatch?.savedPath, undefined)
    assert.equal(sentMatch?.contentSha256, hashA)
    const remoteMatch = p1ByUid.get('13')
    assert.equal(remoteMatch?.match, 'path+hash')
    assert.equal(remoteMatch?.verified, true)
    // path+hash 优先排序，同优先级按 saved_at 倒序。
    assert.deepEqual(
      p1Result.matches.slice(0, 2).map((item) => item.email.ref.split('/').pop()),
      ['1', '13'],
    )
    // 不访问网络，也不泄露缓存/数据库/远程地址与资源键。
    assert.equal(client.calls.length, 0)
    const serialized = JSON.stringify(p1Result)
    for (const needle of [
      'secret.example',
      'cache/',
      'mail.db',
      'resourceKey',
      'cacheState',
    ]) {
      assert.equal(
        serialized.includes(needle),
        false,
        `结果不应包含 ${needle}`,
      )
    }

    // 文件改名为 p2：p2 对应行 path+hash，其余同内容行 hash。
    const p2Result = await transport.locateSavedFile(p2)
    assert.equal(p2Result.contentHash, hashA)
    const p2Match3 = p2Result.matches.find((item) =>
      item.email.ref.endsWith('/3'),
    )
    assert.equal(p2Match3?.match, 'path+hash')
    assert.equal(p2Match3?.savedPath, p2)
    const p2Match1 = p2Result.matches.find((item) =>
      item.email.ref.endsWith('/1'),
    )
    assert.equal(p2Match1?.match, 'hash')
    assert.equal(p2Match1?.savedPath, p1)
    assert.equal(p2Match1?.verified, true)

    // 可读的旧数据没有哈希：无法确认内容，路径命中也不返回。
    const legacyResult = await transport.locateSavedFile(legacyFile)
    assert.equal(legacyResult.contentHash, sha256Hex('legacy-bytes'))
    assert.deepEqual(legacyResult.matches, [])

    // 文件内容变为 B：路径命中的旧哈希行 7 丢弃，哈希命中的 8/9 保留。
    const changedResult = await transport.locateSavedFile(changedFile)
    assert.equal(changedResult.contentHash, hashB)
    const changedByUid = new Map(
      changedResult.matches.map((item) => [
        item.email.ref.split('/').pop(),
        item,
      ]),
    )
    assert.equal(changedByUid.has('7'), false)
    assert.equal(changedByUid.get('8')?.match, 'path+hash')
    assert.equal(changedByUid.get('8')?.savedPath, changedFile)
    const match9 = changedByUid.get('9')
    assert.equal(match9?.match, 'hash')
    assert.equal(match9?.verified, true)
    assert.equal(match9?.savedPath, otherPath)
    // 原路径 p1 与内容 B 无关，但行 2 记录的内容哈希是 B，属于跨路径 hash 命中。
    assert.equal(changedByUid.get('2')?.match, 'hash')
    assert.equal(changedByUid.get('2')?.savedPath, p1)

    // 文件不存在：无法计算哈希，按路径命中兜底且标记未校验。
    const missingResult = await transport.locateSavedFile(missingPath)
    assert.equal(missingResult.contentHash, null)
    assert.equal(missingResult.matches.length, 1)
    assert.equal(missingResult.matches[0]?.match, 'path')
    assert.equal(missingResult.matches[0]?.verified, false)
    assert.equal(missingResult.matches[0]?.savedPath, missingPath)
    assert.equal(missingResult.matches[0]?.contentSha256, undefined)

    const missingHashResult = await transport.locateSavedFile(missingWithHash)
    assert.equal(missingHashResult.contentHash, null)
    assert.equal(missingHashResult.matches[0]?.match, 'path')
    assert.equal(missingHashResult.matches[0]?.verified, false)
    assert.equal(missingHashResult.matches[0]?.contentSha256, hashS)

    // 非普通文件（目录）同样走路径兜底。
    const dirResult = await transport.locateSavedFile(dirPath)
    assert.equal(dirResult.contentHash, null)
    assert.equal(dirResult.matches.length, 1)
    assert.equal(dirResult.matches[0]?.match, 'path')
    assert.equal(dirResult.matches[0]?.verified, false)
    assert.equal(dirResult.matches[0]?.savedPath, dirPath)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('保存记录写入失败只记日志，不影响文件落盘', async () => {
  const summary = summaryOf({
    uid: 14,
    hasAttachment: true,
    attachments: [
      {
        part: '3',
        filename: '报告.txt',
        contentType: 'text/plain',
        size: Buffer.byteLength('保存内容'),
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
  })
  const root = await mkdtemp(join(tmpdir(), 'email-save-log-'))
  const attachmentDir = join(root, 'downloads')
  const expected = join(attachmentDir, '报告.txt')
  try {
    const { client, transport, seedTask, store, logs } = setup(summary, undefined, {
      attachmentDir,
    })
    await seedTask
    client.parts.set('3', Buffer.from('保存内容'))
    store.setAttachmentSaved = async () => {
      throw new Error('资源表不可写')
    }
    const { ctx } = fetchContextOf()
    const result = await transport.fetchAttachments(
      messageRef('acc-1', 'INBOX', 14),
      '3',
      ctx,
    )
    assert.equal(result.attachments[0]?.error, undefined)
    assert.equal(result.attachments[0]?.ref, pathToFileURL(expected).href)
    assert.equal(await readFile(expected, 'utf8'), '保存内容')
    assert.ok(
      logs.some((line) => line.includes('附件保存路径写入失败')),
      '应记录保存路径写入失败日志',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
