import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AttachmentMeta } from '../src/shared/types'
import {
  extractCidReferences,
  MAX_ALT_LENGTH,
  MAX_INLINE_IMAGE_BYTES,
  selectInlineImages,
} from '../src/logic/mime/inline-image'

function attachment(
  part: string,
  contentId: string,
  options: Partial<AttachmentMeta> = {},
): AttachmentMeta {
  return {
    part,
    filename: '',
    contentType: 'image/png',
    size: 100,
    encoding: 'base64',
    disposition: 'inline',
    contentId,
    isInline: true,
    ...options,
  }
}

test('提取 cid：大小写、尖括号、URL 编码与重复引用', () => {
  const references = extractCidReferences(`
    <img src="cid:Image1" alt="第一张">
    <img src='CID:%3Cimage1%3E'>
    <img src="cid:Image2&#64;x">
    <img src="https://example.com/x.png">
  `)
  assert.deepEqual(references, [
    { contentId: 'Image1', alt: '第一张' },
    { contentId: 'image1' },
    { contentId: 'Image2@x' },
  ])
})

test('属性名带前缀时不误判 src（阿里邮箱粘贴图片）', () => {
  // `data-alimail-uploaded-src` 里的 src 不能遮挡真正的 src="cid:..."。
  const references = extractCidReferences(
    '<img  data-alimail-uploaded-src="true" height="422" id="image_0" src="cid:__aliyun1" width="696">',
  )
  assert.deepEqual(references, [{ contentId: '__aliyun1' }])
})

test('alt 实体解码、控制字符清理与截断', () => {
  const long = 'a'.repeat(MAX_ALT_LENGTH + 20)
  const references = extractCidReferences(
    `<img src="cid:x" alt="A&amp;B&#10;C"><img src="cid:y" alt="${long}">`,
  )
  assert.equal(references[0]?.alt, 'A&B C')
  assert.equal(references[1]?.alt, long.slice(0, MAX_ALT_LENGTH))
})

test('按 contentId 匹配，忽略大小写', () => {
  const result = selectInlineImages(
    '<img src="cid:IMAGE-1">',
    [attachment('2', 'image-1')],
  )
  assert.equal(result.candidates.length, 1)
  assert.deepEqual(result.candidates[0], {
    contentId: 'IMAGE-1',
    part: '2',
    contentType: 'image/png',
    encoding: 'base64',
    reportedSize: 100,
  })
  assert.deepEqual(result.skipped, [])
})

test('缺失、类型不安全、单图超预算分别生成 skipped', () => {
  const result = selectInlineImages(
    `
      <img src="cid:ok">
      <img src="cid:svg" alt="矢量">
      <img src="cid:big" alt="大图">
      <img src="cid:missing">
    `,
    [
      attachment('2', 'ok'),
      attachment('3', 'svg', { contentType: 'image/svg+xml' }),
      attachment('4', 'big', { size: MAX_INLINE_IMAGE_BYTES + 1 }),
    ],
  )
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0]?.part, '2')
  const byCid = new Map(result.skipped.map((item) => [item.contentId, item]))
  assert.equal(byCid.get('svg')?.reason, 'unsafe_type')
  assert.equal(byCid.get('big')?.reason, 'over_budget')
  assert.equal(byCid.get('big')?.part, '4')
  assert.equal(byCid.get('missing')?.reason, 'missing')
  assert.equal(byCid.get('missing')?.part, undefined)
})

test('未知二进制声明进入候选，交由字节嗅探判定', () => {
  const result = selectInlineImages('<img src="cid:bin">', [
    attachment('2', 'bin', { contentType: 'application/octet-stream' }),
  ])
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0]?.contentType, 'application/octet-stream')
  assert.deepEqual(result.skipped, [])
})

test('非 inline 附件即使有 contentId 也不参与内联', () => {
  const result = selectInlineImages('<img src="cid:doc">', [
    attachment('2', 'doc', {
      contentType: 'application/pdf',
      disposition: 'attachment',
      isInline: false,
    }),
  ])
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped[0]?.reason, 'missing')
})

test('不限制内嵌图片张数，只受总量预算约束', () => {
  const count = 60
  const html = Array.from(
    { length: count },
    (_, index) => `<img src="cid:img-${index}">`,
  ).join('')
  const attachments = Array.from(
    { length: count },
    (_, index) => attachment(String(index + 2), `img-${index}`, { size: 1 }),
  )
  const result = selectInlineImages(html, attachments)
  assert.equal(result.candidates.length, count)
  assert.equal(result.skipped.length, 0)
})

test('总量预算按声明大小累计', () => {
  // 单张 4MB 都在 5MB 上限内，累计到第 6 张才超过 20MB 总量。
  const attachments = Array.from({ length: 6 }, (_, index) =>
    attachment(String(index + 2), `img-${index}`, {
      size: 4 * 1024 * 1024,
    }),
  )
  const result = selectInlineImages(
    Array.from(
      { length: 6 },
      (_, index) => `<img src="cid:img-${index}">`,
    ).join(''),
    attachments,
  )
  assert.equal(result.candidates.length, 5)
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0]?.contentId, 'img-5')
  // 单张 4MB 并不大，只是整封总量超了；原因要能区分开。
  assert.equal(result.skipped[0]?.reason, 'over_total')
  assert.equal(result.skipped[0]?.part, '7')
})

test('没有 HTML 或没有 cid 时不选择任何图片', () => {
  assert.deepEqual(selectInlineImages(undefined, []), {
    candidates: [],
    skipped: [],
  })
  assert.deepEqual(
    selectInlineImages('<img src="https://example.com/x.png">', [
      attachment('2', 'x'),
    ]),
    { candidates: [], skipped: [] },
  )
})
