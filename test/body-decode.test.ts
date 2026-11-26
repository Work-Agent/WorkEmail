import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decodeCharset,
  decodePart,
  decodePartBytes,
  MAX_PART_BYTES,
  normalizeCharset,
} from '../src/logic/mime/body-decode'

test('base64 + UTF-8', () => {
  const bytes = Buffer.from('你好，邮件', 'utf8').toString('base64')
  const decoded = decodePart(Buffer.from(bytes), {
    encoding: 'base64',
    charset: 'utf-8',
  })
  assert.equal(decoded.text, '你好，邮件')
  assert.equal(decoded.truncated, false)
})

test('base64 容忍换行与空白', () => {
  const raw = '5L2g\n5aW9\r\n'
  const decoded = decodePart(Buffer.from(raw), {
    encoding: 'BASE64',
    charset: 'UTF-8',
  })
  assert.equal(decoded.text, '你好')
})

test('quoted-printable + GBK', () => {
  // “中文”的 GBK 字节 D6 D0 CE C4，QP 编码后每字节加等号。
  const decoded = decodePart(Buffer.from('=D6=D0=CE=C4'), {
    encoding: 'quoted-printable',
    charset: 'gb2312',
  })
  assert.equal(decoded.text, '中文')
})

test('7bit 与 ISO-8859-1', () => {
  assert.equal(
    decodePart(Buffer.from('plain text'), { encoding: '7bit' }).text,
    'plain text',
  )
  assert.equal(
    decodeCharset(Buffer.from([0xe9]), 'latin1'),
    'é',
  )
})

test('未知 charset 按 UTF-8 处理', () => {
  const bytes = Buffer.from('回退文本', 'utf8')
  assert.equal(decodeCharset(bytes, 'x-unknown-charset'), '回退文本')
  assert.equal(decodeCharset(bytes, undefined), '回退文本')
})

test('超过 maxBytes 截断并标记', () => {
  const decoded = decodePart(Buffer.from('abcdef'), {
    encoding: '7bit',
    maxBytes: 3,
  })
  assert.equal(decoded.text, 'abc')
  assert.equal(decoded.truncated, true)
})

test('二进制 part 只解码传输编码，不转字符集', () => {
  const bytes = Buffer.from([0x00, 0xff, 0x10]).toString('base64')
  const decoded = decodePartBytes(Buffer.from(bytes), { encoding: 'base64' })
  assert.deepEqual([...decoded.bytes], [0x00, 0xff, 0x10])
  assert.equal(decoded.truncated, false)
})

test('默认上限为 4MB', () => {
  assert.equal(MAX_PART_BYTES, 4 * 1024 * 1024)
})

test('charset 归一化', () => {
  assert.equal(normalizeCharset('UTF8'), 'utf-8')
  assert.equal(normalizeCharset('"us-ascii"'), 'utf-8')
  assert.equal(normalizeCharset('gb_2312-80'), 'gbk')
  assert.equal(normalizeCharset('latin1'), 'iso-8859-1')
  assert.equal(normalizeCharset(''), 'utf-8')
})
