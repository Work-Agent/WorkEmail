import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DRAFTS_REF,
  draftRef,
  folderRef,
  isDraftsRef,
  isMessageRef,
  messageRef,
  parseDraftsRef,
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

test('本地草稿 ref：根与单条草稿，不带账号层级', () => {
  assert.equal(DRAFTS_REF, 'email://drafts')
  assert.deepEqual(parseDraftsRef('email://drafts'), { id: null })
  assert.deepEqual(parseDraftsRef('email://drafts/'), { id: null })
  assert.deepEqual(parseDraftsRef(draftRef('abc-123')), { id: 'abc-123' })
  assert.deepEqual(parseDraftsRef('email://drafts/abc%5F123'), {
    id: 'abc_123',
  })
  // 非草稿引用不认领。
  assert.equal(parseDraftsRef('email://acc/INBOX'), null)
  assert.equal(parseDraftsRef('email://draftsman'), null)
  // 多段或非法 id 由调用方按无效草稿引用报错。
  assert.equal(parseDraftsRef('email://drafts/a/b'), null)
  assert.equal(parseDraftsRef('email://drafts/%E0%A4%A'), null)
  assert.equal(parseDraftsRef(`email://drafts/${'a'.repeat(101)}`), null)
})

test('isDraftsRef 只认 drafts 段本身，不误伤相似账号 id', () => {
  assert.equal(isDraftsRef('email://drafts'), true)
  assert.equal(isDraftsRef('email://drafts/abc'), true)
  assert.equal(isDraftsRef('email://drafts/abc/def'), true)
  assert.equal(isDraftsRef('email://draftsman'), false)
  assert.equal(isDraftsRef('email://draftsman/INBOX'), false)
  assert.equal(isDraftsRef('email://acc/INBOX'), false)
})
