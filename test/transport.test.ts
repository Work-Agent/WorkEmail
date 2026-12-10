import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ImapFlow } from 'imapflow'
import type { BodyNode } from '../src/logic/mime/body-parts'
import type { MessageRow } from '../src/logic/store/store'
import type { CachedBody } from '../src/shared/types'
import { MemoryStore } from './memory-store'
import type { ImapConnection } from '../src/logic/sync/connection'
import { MAX_INLINE_IMAGE_BYTES } from '../src/logic/mime/inline-image'
import { EmailTransport, type MailBackend } from '../src/logic/transport'
import { messageRef, folderRef } from '../src/logic/ref'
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
) {
  const store = new MemoryStore()
  const account = accountOf()
  const client = new FakeClient()
  const logs: string[] = []
  const backend: MailBackend = {
    store,
    bodyCache: store,
    tempDir: '/tmp',
    attachmentDir: () => '',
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

test('资源 read 只取正文，不等待内嵌图', async () => {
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
  // Item 只有纯文本与元数据，不依赖 HTML 或内嵌图。
  assert.equal(items[0]?.type, 'email')
  assert.equal(items[0]?.text, '正文')
  // 首屏路径：图片留作 pending，避免占住 IMAP 队列拖慢详情页。
  assert.ok(
    !client.partQueries().flat().some((item) => item.key === '3'),
  )
  const cached = await store.readBody('acc-1', 'INBOX', 21, 100)
  assert.equal(cached?.inlineImagesPending?.[0].contentId, 'pic')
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
      schema: 2,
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
