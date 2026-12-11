import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_READ_IMAGES,
  MAX_READ_TEXT,
  buildReadText,
  pageOf,
  type ReadImage,
  type ReadText,
  type ReadToken,
} from '../src/logic/read-page'
import type { AttachmentMeta } from '../src/shared/types'
import { PNG_BYTES } from './fixtures'

function imageOf(index: number, loadable = true): ReadImage {
  return {
    index,
    contentId: `pic-${index}`,
    contentType: 'image/png',
    size: PNG_BYTES.byteLength,
    loadable,
    ...(loadable ? {} : { reason: '图片超过 5 MB，未发送' }),
  }
}

function tokenOf(index: number, start: number): ReadToken {
  const value = `[[图片 ${index}]]`
  return { index, start, end: start + value.length }
}

function readingOf(
  segments: Array<{ text: string; image?: ReadImage }>,
): ReadText {
  let text = ''
  let position = 0
  const tokens: ReadToken[] = []
  const images: ReadImage[] = []
  for (const segment of segments) {
    text += segment.text
    position += segment.text.length
    if (segment.image) {
      const token = tokenOf(segment.image.index, position)
      tokens.push(token)
      images.push(segment.image)
      text += `[[图片 ${segment.image.index}]]`
      position = token.end
    }
  }
  return { text, tokens, images }
}

test('正文有 HTML 时生成带图片占位的文本，同图复用一个编号', () => {
  const attachments: AttachmentMeta[] = [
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
  ]
  const read = buildReadText(
    {
      text: '正文',
      html: '<p>正文</p><img src="cid:logo" alt="标志"><img src="cid:logo">',
      textTruncated: false,
      htmlTruncated: false,
    },
    attachments,
  )
  assert.equal(read.text, '正文\n\n[[图片 1]][[图片 1]]')
  assert.equal(read.images.length, 1)
  assert.equal(read.images[0]?.alt, '标志')
  assert.equal(read.images[0]?.loadable, true)
  assert.deepEqual(
    read.tokens.map((token) => token.index),
    [1, 1],
  )
})

test('远程图片只留未加载占位，不编号也不发送', () => {
  const read = buildReadText(
    {
      text: '正文',
      html: '<p>正文</p><img src="https://example.com/a.png" alt="远程">',
      textTruncated: false,
      htmlTruncated: false,
    },
    [],
  )
  assert.match(read.text, /\[\[远程图片未加载\]\]/)
  assert.equal(read.images.length, 0)
  assert.equal(read.tokens.length, 0)
})

test('无 HTML 时退化为纯文本分页', () => {
  const read = buildReadText(
    {
      text: 'x'.repeat(5000),
      textTruncated: false,
      htmlTruncated: false,
    },
    [],
  )
  assert.equal(read.text.length, 5000)
  assert.deepEqual(read.tokens, [])
  const page = pageOf(read, { offset: 0 })
  assert.equal(page.text.length, MAX_READ_TEXT)
  assert.equal(page.nextOffset, MAX_READ_TEXT)
})

test('切点落在占位内部时退到占位起点，下一页从占位开头继续', () => {
  const image = imageOf(1)
  const read: ReadText = {
    text: `${'a'.repeat(3996)}[[图片 1]]${'b'.repeat(100)}`,
    images: [image],
    tokens: [tokenOf(1, 3996)],
  }
  const first = pageOf(read, { offset: 0 })
  assert.equal(first.end, 3996)
  assert.equal(first.nextOffset, 3996)
  assert.equal(first.images.length, 0)
  assert.ok(!first.text.includes('[[图'))

  const second = pageOf(read, { offset: first.nextOffset })
  assert.ok(second.text.startsWith('[[图片 1]]'))
  assert.deepEqual(
    second.images.map((item) => item.index),
    [1],
  )
})

test('offset 落在占位内部时退回占位起点，不输出半个占位', () => {
  const image = imageOf(1)
  const read: ReadText = {
    text: `前置[[图片 1]]后续`,
    images: [image],
    tokens: [tokenOf(1, 2)],
  }
  const page = pageOf(read, { offset: 5 })
  assert.equal(page.start, 2)
  assert.ok(page.text.startsWith('[[图片 1]]'))
})

test('每页最多 6 张可加载图片，第 7 张起点就是页尾', () => {
  const segments = Array.from({ length: 7 }, (_, index) => ({
    text: `第 ${index + 1} 张\n`,
    image: imageOf(index + 1),
  }))
  const read = readingOf(segments)
  const first = pageOf(read, { offset: 0 })
  assert.equal(first.images.length, MAX_READ_IMAGES)
  assert.deepEqual(
    first.images.map((item) => item.index),
    [1, 2, 3, 4, 5, 6],
  )
  assert.equal(first.end, read.tokens[6]?.start)
  assert.equal(first.nextOffset, read.tokens[6]?.start)

  const second = pageOf(read, { offset: first.nextOffset })
  assert.deepEqual(
    second.images.map((item) => item.index),
    [7],
  )
  assert.ok(second.text.startsWith('[[图片 7]]'))
  assert.equal(second.nextOffset, undefined)
})

test('不可加载的图片不占 6 张名额，正文仍保留其占位', () => {
  const segments = [
    ...Array.from({ length: 7 }, (_, index) => ({
      text: '',
      image: imageOf(index + 1, false),
    })),
    ...Array.from({ length: MAX_READ_IMAGES }, (_, index) => ({
      text: '',
      image: imageOf(index + 8),
    })),
  ]
  const read = readingOf(segments)
  const page = pageOf(read, { offset: 0 })
  assert.equal(page.images.length, 13)
  assert.equal(
    page.images.filter((item) => item.loadable).length,
    MAX_READ_IMAGES,
  )
  assert.equal(page.nextOffset, undefined)
})

test('limit 只收窄本页字符数，不影响 offset 语义', () => {
  const read: ReadText = {
    text: 'a'.repeat(100),
    images: [],
    tokens: [],
  }
  const first = pageOf(read, { offset: 0, limit: 10 })
  assert.equal(first.text.length, 10)
  assert.equal(first.nextOffset, 10)
  const second = pageOf(read, { offset: 10, limit: 10 })
  assert.equal(second.text, 'a'.repeat(10))
})
