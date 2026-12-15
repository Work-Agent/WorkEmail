import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'
import { getSchema } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { Table, TableRow } from '@tiptap/extension-table'
import { DOMParser as PMDOMParser, DOMSerializer } from '@tiptap/pm/model'
import { RemoteImage } from '../src/page/shared/compose/editor/RemoteImage'
import {
  MailTableCell,
  MailTableHeader,
} from '../src/page/shared/compose/editor/table'
import { cleanQuoteHtml } from '../src/page/shared/compose/editor/serialize'

const { document } = parseHTML('<!doctype html><html><body></body></html>')
const schema = getSchema([
  StarterKit,
  Table,
  TableRow,
  MailTableHeader,
  MailTableCell,
  RemoteImage,
])

/** 模拟 enterQuoteEdit 解析 HTML → finishQuoteEdit 序列化回写的往返。 */
function roundTrip(html: string): string {
  const container = document.createElement('div')
  container.innerHTML = html
  const parsed = PMDOMParser.fromSchema(schema).parse(container)
  const out = document.createElement('div')
  out.appendChild(
    DOMSerializer.fromSchema(schema).serializeFragment(parsed.content, {
      document,
    }),
  )
  return out.innerHTML
}

test('引用编辑往返保留远程图片占位与 data-remote-src', () => {
  const html =
    '<table><tbody><tr><td>' +
    '<img data-remote-src="https://mail-online.nosdn.127.net/avatar.jpg?x=1&amp;y=2" ' +
    'alt="远程图片未加载" width="38" height="38" ' +
    'style="width: 38px; height: 38px; border-radius:50%;">' +
    '</td><td><p>王军</p></td></tr></tbody></table>'
  const saved = roundTrip(html)
  const savedContainer = document.createElement('div')
  savedContainer.innerHTML = saved
  const savedImage = savedContainer.querySelector('img[data-remote-src]')
  assert.equal(
    savedImage?.getAttribute('data-remote-src'),
    'https://mail-online.nosdn.127.net/avatar.jpg?x=1&y=2',
  )
  assert.doesNotMatch(saved, /\ssrc="/)
  assert.ok(saved.includes('width="38"'))
  assert.ok(saved.includes('height="38"'))
  assert.ok(saved.includes('alt="远程图片未加载"'))
  assert.ok(saved.includes('border-radius:50%'))
  assert.ok(saved.includes('王军'))
})

test('远程图片节点进入编辑态时按占位节点保留', () => {
  const container = document.createElement('div')
  container.innerHTML =
    '<p>正文</p>' +
    '<img data-remote-src="https://cdn.example/photo.png" alt="照片">'
  const parsed = PMDOMParser.fromSchema(schema).parse(container)
  let found: Record<string, unknown> | null = null
  parsed.descendants((node) => {
    if (node.type.name === 'remoteImage') found = node.attrs
  })
  assert.deepEqual(
    { ...(found ?? {}) },
    {
      remoteSrc: 'https://cdn.example/photo.png',
      alt: '照片',
      title: null,
      width: null,
      height: null,
      style: null,
    },
  )
})

test('编辑引用后发送仍会还原远程图片 src', () => {
  const saved = roundTrip(
    '<img data-remote-src="https://cdn.example/a.png?x=1&amp;y=2" ' +
      'alt="远程图片未加载" width="120" height="80">',
  )
  const cleaned = cleanQuoteHtml(saved)
  assert.ok(cleaned.includes('src="https://cdn.example/a.png?x=1&amp;y=2"'))
  assert.ok(!cleaned.includes('data-remote-src'))
})

test('非 http/https 的 data-remote-src 不会进入远程图片节点', () => {
  const container = document.createElement('div')
  container.innerHTML =
    '<img data-remote-src="javascript:alert(1)" alt="危险">'
  const parsed = PMDOMParser.fromSchema(schema).parse(container)
  let found = false
  parsed.descendants((node) => {
    if (node.type.name === 'remoteImage') found = true
  })
  assert.equal(found, false)
})
