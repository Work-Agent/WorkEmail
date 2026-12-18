import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  hasInlinePlaceholder,
  MAX_DRAFT_HTML_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_IMAGE_TOTAL_BYTES,
  prepareInlineImages,
} from '../src/logic/inline-image'

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x00,
])
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF = Uint8Array.from([...Buffer.from('GIF89a')])
const WEBP = Uint8Array.from([
  ...Buffer.from('RIFF'),
  0x00, 0x00, 0x00, 0x00,
  ...Buffer.from('WEBP'),
])

function imageOf(bytes: Uint8Array, name = 'image.png') {
  return { name, bytes }
}

test('占位符替换为 data URL，并保留其他属性', () => {
  const result = prepareInlineImages(
    '<p>看图：</p><img src="inline:1" alt="截图" width="320">',
    [imageOf(PNG)],
  )
  assert.equal(result.used, 1)
  assert.match(result.html, /src="data:image\/png;base64,/)
  assert.match(result.html, /alt="截图"/)
  assert.match(result.html, /width="320"/)
  assert.ok(!result.html.includes('inline:1'))
})

test('支持单引号与无引号 src', () => {
  const single = prepareInlineImages("<img src='inline:1'>", [imageOf(JPEG, 'a.jpg')])
  assert.match(single.html, /src="data:image\/jpeg;base64,/)
  const bare = prepareInlineImages('<img src=inline:1>', [imageOf(GIF, 'a.gif')])
  assert.match(bare.html, /src="data:image\/gif;base64,/)
})

test('按参数顺序对应占位符，同一张图可重复引用', () => {
  const result = prepareInlineImages(
    '<img src="inline:2"><img src="inline:1"><img src="inline:2">',
    [imageOf(PNG, 'a.png'), imageOf(WEBP, 'b.webp')],
  )
  assert.equal(result.used, 3)
  assert.equal((result.html.match(/data:image\/webp;base64,/g) ?? []).length, 2)
  assert.equal((result.html.match(/data:image\/png;base64,/g) ?? []).length, 1)
})

test('占位符越界、正文没有占位符都报错', () => {
  assert.throws(
    () => prepareInlineImages('<img src="inline:2">', [imageOf(PNG)]),
    /占位符 inline:2 无效/,
  )
  assert.throws(
    () => prepareInlineImages('<p>纯文本</p>', [imageOf(PNG)]),
    /正文没有引用任何内嵌图片/,
  )
})

test('占位符必须写在 img 标签上', () => {
  assert.throws(
    () =>
      prepareInlineImages(
        '<img src="inline:1"><div> src="inline:2"</div>',
        [imageOf(PNG), imageOf(PNG)],
      ),
    /必须写在 img 标签的 src 上/,
  )
})

test('格式按文件头判定，不支持的类型报错', () => {
  const svg = Uint8Array.from([...Buffer.from('<svg xmlns=')])
  assert.throws(
    () => prepareInlineImages('<img src="inline:1">', [imageOf(svg, 'a.svg')]),
    /格式不支持/,
  )
})

test('单张与总量超过编辑器同款限制时报错', () => {
  const big = new Uint8Array(MAX_INLINE_IMAGE_BYTES + 1)
  big.set(PNG)
  assert.throws(
    () => prepareInlineImages('<img src="inline:1">', [imageOf(big, 'big.png')]),
    /超过 5 MB/,
  )

  const each = new Uint8Array(4 * 1024 * 1024)
  each.set(PNG)
  const many = Array.from({ length: 6 }, (_, index) =>
    imageOf(each, `${index}.png`),
  )
  assert.ok(each.byteLength * many.length > MAX_INLINE_IMAGE_TOTAL_BYTES)
  assert.throws(
    () => prepareInlineImages('<img src="inline:1">', many),
    /总大小超过 20 MB/,
  )

  // 数量不设上限：51 张小图仍可正常生成草稿。
  const manySmall = Array.from({ length: 51 }, (_, index) =>
    imageOf(PNG, `${index}.png`),
  )
  const placeholders = Array.from(
    { length: 51 },
    (_, index) => `<img src="inline:${index + 1}">`,
  ).join('')
  const manyResult = prepareInlineImages(placeholders, manySmall)
  assert.equal(manyResult.used, 51)
})

test('替换后正文超过草稿上限时报错', () => {
  const text = 'a'.repeat(MAX_DRAFT_HTML_BYTES)
  assert.throws(
    () =>
      prepareInlineImages(`<p>${text}</p><img src="inline:1">`, [
        imageOf(PNG, 'small.png'),
      ]),
    /正文超过 32 MB/,
  )
})

test('hasInlinePlaceholder 只认 img 的 src 占位符', () => {
  assert.equal(hasInlinePlaceholder('<img src="inline:1">'), true)
  assert.equal(hasInlinePlaceholder("<img src='inline:2'>"), true)
  assert.equal(hasInlinePlaceholder('<img src=inline:3>'), true)
  assert.equal(hasInlinePlaceholder('<img data-src="inline:1">'), false)
  assert.equal(hasInlinePlaceholder('<p>inline:1</p>'), false)
  assert.equal(hasInlinePlaceholder('<img src="cid:x">'), false)
})
