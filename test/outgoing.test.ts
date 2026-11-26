import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DOMParser as LinkedomDOMParser } from 'linkedom'
import {
  prepareOutgoingHtml,
  type OutgoingImageStore,
} from '../src/page/shared/compose/outgoing'

const PNG = 'data:image/png;base64,iVBORw0KGgo='
const JPEG = 'data:image/jpeg;base64,/9j/4AAQ'

/** Node 没有 DOMParser；发送前图片处理测试临时借用 linkedom。 */
async function withDOMParser<T>(run: () => Promise<T>): Promise<T> {
  const global = globalThis as { DOMParser?: unknown }
  const previous = global.DOMParser
  global.DOMParser = LinkedomDOMParser
  try {
    return await run()
  } finally {
    global.DOMParser = previous
  }
}

function fakeStore(failAt?: number): OutgoingImageStore & {
  writes: string[]
  cleared: string[][]
} {
  const writes: string[] = []
  const cleared: string[][] = []
  return {
    writes,
    cleared,
    async write(input) {
      if (failAt !== undefined && writes.length + 1 === failAt) {
        throw new Error('临时文件写入失败')
      }
      writes.push(input.dataUrl)
      return {
        token: `tmp:tmp-image-${writes.length}.png`,
        name: input.name ?? 'image',
        contentType: 'image/png',
      }
    },
    async clear(tokens) {
      cleared.push(tokens)
      return { removed: tokens.length }
    },
  }
}

test('正文 data URL 图片落盘换 cid，同一张图只写一次', async () => {
  await withDOMParser(async () => {
    const store = fakeStore()
    const prepared = await prepareOutgoingHtml(
      `<p>前<img src="${PNG}" alt="图表"></p><img src="${PNG}"><img src="https://example.com/a.png">`,
      {},
      store,
    )

    assert.equal(store.writes.length, 1)
    assert.equal(prepared.inlineImages.length, 1)
    assert.equal(prepared.tempTokens.length, 1)
    assert.equal(prepared.inlineImages[0]!.token, 'tmp:tmp-image-1.png')
    assert.equal(prepared.inlineImages[0]!.name, '图表')
    assert.match(prepared.inlineImages[0]!.cid, /^i-[^@]+@workstudio$/)
    // 两张 data URL 图共用同一个新 cid；远程图保持不动。
    const cids = [...prepared.html.matchAll(/src="cid:([^"]+)"/g)].map(
      (match) => match[1],
    )
    assert.deepEqual(cids, [
      prepared.inlineImages[0]!.cid,
      prepared.inlineImages[0]!.cid,
    ])
    assert.ok(prepared.html.includes('https://example.com/a.png'))
    assert.ok(!prepared.html.includes('data:image/'))
  })
})

test('引用图 cid 从 quoteImages 还原并重新落盘', async () => {
  await withDOMParser(async () => {
    const store = fakeStore()
    const prepared = await prepareOutgoingHtml(
      '<img src="cid:old-1@workstudio"><img src="cid:old-1@workstudio">',
      { 'old-1@workstudio': PNG },
      store,
    )

    assert.equal(store.writes.length, 1)
    assert.equal(store.writes[0], PNG)
    assert.equal(prepared.inlineImages.length, 1)
    const cid = prepared.inlineImages[0]!.cid
    assert.notEqual(cid, 'old-1@workstudio')
    assert.equal(
      prepared.html.match(new RegExp(`src="cid:${cid}"`, 'g'))?.length,
      2,
    )
  })
})

test('找不到映射的 cid 保持原样且不写临时文件', async () => {
  await withDOMParser(async () => {
    const store = fakeStore()
    const prepared = await prepareOutgoingHtml(
      '<img src="cid:missing@workstudio">',
      {},
      store,
    )
    assert.equal(store.writes.length, 0)
    assert.equal(prepared.inlineImages.length, 0)
    assert.ok(prepared.html.includes('cid:missing@workstudio'))
  })
})

test('中途写入失败时清理已写入的临时文件并抛错', async () => {
  await withDOMParser(async () => {
    const store = fakeStore(2)
    await assert.rejects(
      async () =>
        prepareOutgoingHtml(
          `<img src="${PNG}"><img src="${JPEG}">`,
          {},
          store,
        ),
      /临时文件写入失败/,
    )
    assert.equal(store.writes.length, 1)
    assert.deepEqual(store.cleared, [['tmp:tmp-image-1.png']])
  })
})

test('没有图片时原样返回，不解析 HTML', async () => {
  const store = fakeStore()
  const html = '<p>纯文字</p>'
  const prepared = await prepareOutgoingHtml(html, {}, store)
  assert.equal(prepared.html, html)
  assert.deepEqual(prepared.inlineImages, [])
  assert.deepEqual(prepared.tempTokens, [])
  assert.equal(store.writes.length, 0)
})

test('转发附件导出：跳过内嵌图，失败计数不阻塞其余附件', async () => {
  const { exportForwardAttachments } = await import(
    '../src/page/shared/compose/outgoing'
  )
  const meta = {
    ref: 'email://acc-1/INBOX/7',
    accountId: 'acc-1',
    folder: 'INBOX',
    uid: 7,
    messageId: '<m@example.com>',
    references: [],
    subject: '带附件',
    from: [],
    to: [],
    cc: [],
    bcc: [],
    date: 0,
    flags: [],
    unread: false,
    flagged: false,
    hasAttachment: true,
    attachments: [
      {
        part: '2',
        filename: 'a.pdf',
        contentType: 'application/pdf',
        size: 3,
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
      {
        part: '3',
        filename: 'inline.png',
        contentType: 'image/png',
        size: 4,
        encoding: 'base64',
        disposition: 'inline',
        isInline: true,
      },
      {
        part: '4',
        filename: 'bad.bin',
        contentType: 'application/octet-stream',
        size: 5,
        encoding: 'base64',
        disposition: 'attachment',
        isInline: false,
      },
    ],
  }
  const calls: string[] = []
  const result = await exportForwardAttachments(meta, {
    export: async (input) => {
      calls.push(input.part)
      if (input.part === '4') throw new Error('下载失败')
      return {
        token: `tmp:export-${input.part}.pdf`,
        name: 'a.pdf',
        size: 3,
        contentType: 'application/pdf',
      }
    },
  })
  assert.deepEqual(calls, ['2', '4'])
  assert.equal(result.failed, 1)
  assert.equal(result.attachments.length, 1)
  assert.equal(result.attachments[0]!.token, 'tmp:export-2.pdf')
  assert.deepEqual(result.attachments[0]!.source, {
    accountId: 'acc-1',
    folder: 'INBOX',
    uid: 7,
    part: '2',
  })
  assert.deepEqual(result.tempTokens, ['tmp:export-2.pdf'])
})
