import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeBodyStructure,
  type BodyNode,
} from '../src/logic/mime/body-parts'

const MIXED: BodyNode = {
  type: 'multipart/mixed',
  childNodes: [
    {
      type: 'multipart/alternative',
      childNodes: [
        {
          type: 'text/plain',
          parameters: { charset: 'utf-8' },
          encoding: 'quoted-printable',
          size: 10,
        },
        {
          type: 'text/html',
          parameters: { charset: 'utf-8' },
          encoding: '7bit',
          size: 20,
        },
        {
          type: 'text/plain',
          parameters: { charset: 'us-ascii' },
          size: 5,
        },
      ],
    },
    {
      type: 'application/pdf',
      parameters: { name: 'report.pdf' },
      disposition: 'attachment',
      dispositionParameters: { filename: 'report.pdf' },
      encoding: 'base64',
      size: 1024,
    },
    {
      type: 'image/png',
      id: '<img-1@example.com>',
      disposition: 'inline',
      encoding: 'base64',
      size: 128,
    },
    {
      type: 'message/rfc822',
      disposition: 'attachment',
      size: 2048,
    },
  ],
}

test('multipart/alternative 去重，只保留每种正文类型的第一个', () => {
  const body = normalizeBodyStructure(MIXED)
  assert.deepEqual(body.bodyParts, [
    {
      part: '1.1',
      type: 'text/plain',
      charset: 'utf-8',
      encoding: 'quoted-printable',
      size: 10,
    },
    {
      part: '1.2',
      type: 'text/html',
      charset: 'utf-8',
      encoding: '7bit',
      size: 20,
    },
  ])
})

test('普通附件、内嵌图片与嵌套邮件只产生元数据', () => {
  const body = normalizeBodyStructure(MIXED)
  const byPart = new Map(body.attachments.map((item) => [item.part, item]))
  assert.equal(byPart.size, 3)

  const pdf = byPart.get('2')
  assert.equal(pdf?.filename, 'report.pdf')
  assert.equal(pdf?.isInline, false)
  assert.equal(pdf?.disposition, 'attachment')
  assert.equal(pdf?.encoding, 'base64')

  const image = byPart.get('3')
  assert.equal(image?.contentId, 'img-1@example.com')
  assert.equal(image?.isInline, true)
  assert.equal(image?.disposition, 'inline')

  const nested = byPart.get('4')
  assert.equal(nested?.contentType, 'message/rfc822')
  assert.equal(nested?.isInline, false)

  assert.equal(body.hasAttachment, true)
  assert.equal(body.singlePart, false)
})

test('根节点是叶子时正文 part 记为 1 并标记 singlePart', () => {
  const body = normalizeBodyStructure({
    type: 'text/plain',
    parameters: { charset: 'gbk' },
    encoding: 'base64',
    size: 9,
  })
  assert.deepEqual(body.bodyParts, [
    { part: '1', type: 'text/plain', charset: 'gbk', encoding: 'base64', size: 9 },
  ])
  assert.equal(body.singlePart, true)
  assert.equal(body.hasAttachment, false)
})

test('带 filename 或 attachment disposition 的文本进入附件', () => {
  const body = normalizeBodyStructure({
    type: 'multipart/mixed',
    childNodes: [
      { type: 'text/plain', size: 1 },
      {
        type: 'text/plain',
        parameters: { name: 'notes.txt' },
        size: 2,
      },
      {
        type: 'text/html',
        disposition: 'attachment',
        size: 3,
      },
    ],
  })
  assert.deepEqual(
    body.bodyParts.map((part) => part.part),
    ['1'],
  )
  assert.deepEqual(
    body.attachments.map((item) => [item.part, item.filename]),
    [
      ['2', 'notes.txt'],
      ['3', ''],
    ],
  )
})

test('深度与数量上限不会导致递归失控', () => {
  const flat: BodyNode = {
    type: 'multipart/mixed',
    childNodes: Array.from({ length: 80 }, () => ({
      type: 'text/plain',
      size: 1,
    })),
  }
  const body = normalizeBodyStructure(flat)
  assert.ok(body.bodyParts.length > 0)
  assert.ok(body.bodyParts.length < 80)

  let deep: BodyNode = { type: 'text/plain', size: 1 }
  for (let index = 0; index < 40; index++) {
    deep = { type: 'multipart/mixed', childNodes: [deep] }
  }
  const limited = normalizeBodyStructure(deep)
  assert.ok(limited.bodyParts.length <= 1)
})
