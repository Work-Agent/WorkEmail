import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  folderLeafName,
  isTrashFolder,
  isTrashFolderName,
} from '../src/shared/folders'

test('按名称识别常见回收站文件夹（含子路径末段）', () => {
  assert.equal(isTrashFolderName('Trash'), true)
  assert.equal(isTrashFolderName('已删除邮件'), true)
  assert.equal(isTrashFolderName('INBOX/已删除邮件', '/'), true)
  assert.equal(isTrashFolderName('Archive.Old.Trash', '.'), true)
  assert.equal(isTrashFolderName('INBOX'), false)
  assert.equal(isTrashFolderName('Archive'), false)
})

test('specialUse 为 \Trash 时即使名称自定义也识别为回收站', () => {
  assert.equal(
    isTrashFolder({ name: 'Remove Me', specialUse: '\\Trash' }),
    true,
  )
  assert.equal(isTrashFolder({ name: 'Trash' }), true)
  assert.equal(isTrashFolder({ name: 'INBOX', specialUse: '\\Inbox' }), false)
})

test('folderLeafName 未提供分隔符时兼容 / 与 .', () => {
  assert.equal(folderLeafName('INBOX/Sub/Trash'), 'Trash')
  assert.equal(folderLeafName('Archive.Trash'), 'Trash')
  assert.equal(folderLeafName('INBOX'), 'INBOX')
})
