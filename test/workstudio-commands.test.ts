import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  contactsSearchInputOf,
  markFlaggedInputOf,
  workstudio,
} from '../src/workstudio'

test('contacts.search 对助手开放并声明参数', () => {
  const command = workstudio.commands?.['email.contacts.search']
  assert.ok(command)
  assert.equal(command.expose?.agent, true)
  assert.equal(command.expose?.maxGrant, undefined)
  assert.deepEqual(command.args, {
    text: { type: 'string' },
    account: { type: 'string' },
    limit: { type: 'number' },
  })
})

test('联系人搜索入参：位置参数可直接作为搜索词，兼容宿主归一后的 file://', () => {
  const input = contactsSearchInputOf({ ref: ' 张三 ' })
  assert.equal(input.text, '张三')
  assert.equal(input.accountId, undefined)
  assert.equal(input.limit, undefined)

  const canonical = contactsSearchInputOf({
    ref: 'file:///workspace/%E5%BC%A0%E5%8F%8B%E6%9D%A5',
  })
  assert.equal(canonical.text, '张友来')
})

test('联系人搜索入参：email:// 占位配合 --text/--account/--limit', () => {
  const input = contactsSearchInputOf({
    ref: 'email://',
    text: ' zhang@example.com ',
    account: 'email://acc-1/',
    limit: 5.9,
  })
  assert.equal(input.text, 'zhang@example.com')
  assert.equal(input.accountId, 'acc-1')
  assert.equal(input.limit, 5)

  const capped = contactsSearchInputOf({
    ref: '张三',
    account: 'acc-1',
    limit: 99,
  })
  assert.equal(capped.text, '张三')
  assert.equal(capped.accountId, 'acc-1')
  assert.equal(capped.limit, 50)
})

test('联系人搜索入参：兼容页面调用的 accountId/text/limit 字段', () => {
  const input = contactsSearchInputOf({
    ref: '',
    accountId: 'acc-1',
    text: '张',
    limit: 10,
  })
  assert.equal(input.text, '张')
  assert.equal(input.accountId, 'acc-1')
  assert.equal(input.limit, 10)
})

test('联系人搜索入参：缺少或非法搜索词时报错', () => {
  assert.throws(() => contactsSearchInputOf({ ref: 'email://' }), /缺少搜索关键词/)
  assert.throws(() => contactsSearchInputOf({ ref: '' }), /缺少搜索关键词/)
  assert.throws(
    () => contactsSearchInputOf({ ref: 'email://', text: '   ' }),
    /缺少搜索关键词/,
  )
  assert.throws(
    () => contactsSearchInputOf({ ref: 'email://', text: ['张三'] as never }),
    /搜索关键词格式不正确/,
  )
  assert.throws(
    () =>
      contactsSearchInputOf({
        ref: 'email://',
        text: 'a'.repeat(501),
      }),
    /搜索内容最多 500 个字符/,
  )
})

test('联系人搜索入参：账号与数量上限校验', () => {
  assert.throws(
    () =>
      contactsSearchInputOf({
        ref: '张三',
        account: true,
      }),
    /账号参数格式不正确/,
  )
  assert.throws(
    () =>
      contactsSearchInputOf({
        ref: '张三',
        limit: 0,
      }),
    /返回数量上限必须大于 0/,
  )
  assert.throws(
    () =>
      contactsSearchInputOf({
        ref: '张三',
        limit: '5' as never,
      }),
    /返回数量上限格式不正确/,
  )
})

test('mail.markFlagged 对助手开放并声明参数', () => {
  const command = workstudio.commands?.['email.mail.markFlagged']
  assert.ok(command)
  assert.equal(command.expose?.agent, true)
  assert.equal(command.expose?.maxGrant, undefined)
  assert.deepEqual(command.args, {
    refs: { type: 'string', display: 'ref' },
    flagged: { type: 'boolean', default: true },
  })
})

test('星标入参：单封位置参数缺省加星标', () => {
  const input = markFlaggedInputOf({ ref: 'email://acc/INBOX/1' })
  assert.deepEqual(input, {
    ref: 'email://acc/INBOX/1',
    refs: ['email://acc/INBOX/1'],
    flagged: true,
  })
})

test('星标入参：--refs 支持逗号、中文逗号与换行并透传取消星标', () => {
  const input = markFlaggedInputOf({
    ref: 'email://',
    refs: ' email://acc/INBOX/1, email://acc/INBOX/2，\nemail://acc/Archive/3 ',
    flagged: false,
  })
  assert.deepEqual(input.refs, [
    'email://acc/INBOX/1',
    'email://acc/INBOX/2',
    'email://acc/Archive/3',
  ])
  assert.equal(input.flagged, false)
})

test('星标入参：位置参数为 email:// 占位且没有 --refs 时报错', () => {
  assert.throws(
    () => markFlaggedInputOf({ ref: 'email://' }),
    /缺少邮件引用/,
  )
  assert.throws(() => markFlaggedInputOf({ ref: '' }), /缺少邮件引用/)
  assert.throws(
    () => markFlaggedInputOf({ ref: 'email://acc/INBOX/1', refs: ' , ' }),
    /缺少邮件引用/,
  )
})

test('星标入参：非字符串 refs 与超过批次上限时报错', () => {
  assert.throws(
    () =>
      markFlaggedInputOf({
        ref: 'email://',
        refs: ['email://acc/INBOX/1'],
      }),
    /邮件引用格式不正确/,
  )
  const refs = Array.from(
    { length: 21 },
    (_, index) => `email://acc/INBOX/${index + 1}`,
  ).join(',')
  assert.throws(
    () => markFlaggedInputOf({ ref: 'email://', refs }),
    /一次最多操作 20 封邮件/,
  )
})
