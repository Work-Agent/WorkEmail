import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  folderRef,
  isMessageRef,
  messageRef,
  parseEmailRef,
} from '../src/logic/ref'

test('messageRef：文件夹整体编码，%2F 不被拆段', () => {
  const ref = messageRef('acc-1', 'Archive/2024', 42)
  assert.equal(ref, 'email://acc-1/Archive%2F2024/42')
  assert.deepEqual(parseEmailRef(ref), {
    type: 'message',
    accountId: 'acc-1',
    folder: 'Archive/2024',
    uid: 42,
  })
})

test('folderRef：无 uid 解析为文件夹', () => {
  const ref = folderRef('acc-1', '收件箱/客户')
  assert.equal(
    parseEmailRef(ref)?.type,
    'folder',
  )
  assert.deepEqual(parseEmailRef(ref), {
    type: 'folder',
    accountId: 'acc-1',
    folder: '收件箱/客户',
  })
  assert.equal(isMessageRef(ref), false)
})

test('非法 uid 与非法路径返回 null', () => {
  assert.equal(parseEmailRef('email://acc/INBOX/0'), null)
  assert.equal(parseEmailRef('email://acc/INBOX/-1'), null)
  assert.equal(parseEmailRef('email://acc/INBOX/1.5'), null)
  assert.equal(parseEmailRef('email://acc/INBOX/abc'), null)
  assert.equal(parseEmailRef('email://acc/'), null)
  assert.equal(parseEmailRef('email:///INBOX/1'), null)
  assert.equal(parseEmailRef('https://acc/INBOX/1'), null)
  assert.equal(parseEmailRef('email://acc/%E0%A4%A/1'), null)
})

test('message 引用识别', () => {
  assert.equal(isMessageRef(messageRef('a', 'INBOX', 7)), true)
})
