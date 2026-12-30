import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mailApi } from '../src/page/shared/api'

test('页面删除命令按宿主命令契约传 refs 字符串', async () => {
  const calls: unknown[][] = []
  const globals = globalThis as unknown as { window?: unknown }
  globals.window = {
    workStudio: {
      command: async (...args: unknown[]) => {
        calls.push(args)
        return { ok: true, data: { deleted: 1, permanent: false, ids: ['d1'] } }
      },
    },
  }
  try {
    await mailApi.remove([
      'email://acc/INBOX/1',
      'email://acc/INBOX/2',
    ])
    assert.deepEqual(calls[0], [
      'email',
      'email',
      'mail.delete',
      {
        refs: 'email://acc/INBOX/1,email://acc/INBOX/2',
        permanent: false,
      },
    ])

    await mailApi.remove(['email://acc/INBOX/3'], true)
    assert.deepEqual(calls[1], [
      'email',
      'email',
      'mail.delete',
      { refs: 'email://acc/INBOX/3', permanent: true },
    ])

    await mailApi.drafts.remove('draft-1')
    assert.deepEqual(calls[2], [
      'email',
      'email',
      'drafts.delete',
      { refs: 'email://drafts/draft-1' },
    ])
  } finally {
    delete globals.window
  }
})

test('页面星标命令按宿主命令契约传 refs 字符串', async () => {
  const calls: unknown[][] = []
  const globals = globalThis as unknown as { window?: unknown }
  globals.window = {
    workStudio: {
      command: async (...args: unknown[]) => {
        calls.push(args)
        return { ok: true, data: { updated: 2 } }
      },
    },
  }
  try {
    await mailApi.markFlagged(
      ['email://acc/INBOX/1', 'email://acc/INBOX/2'],
      false,
    )
    assert.deepEqual(calls[0], [
      'email',
      'email',
      'mail.markFlagged',
      {
        refs: 'email://acc/INBOX/1,email://acc/INBOX/2',
        flagged: false,
      },
    ])
  } finally {
    delete globals.window
  }
})

test('页面全部已读命令传账号与文件夹并返回剩余未读', async () => {
  const calls: unknown[][] = []
  const globals = globalThis as unknown as { window?: unknown }
  globals.window = {
    workStudio: {
      command: async (...args: unknown[]) => {
        calls.push(args)
        return { ok: true, data: { marked: 3, remaining: 1 } }
      },
    },
  }
  try {
    const result = await mailApi.markAllRead({
      accountId: 'acc-1',
      folder: 'INBOX',
    })
    assert.deepEqual(result, { marked: 3, remaining: 1 })
    assert.deepEqual(calls[0], [
      'email',
      'email',
      'mail.markAllRead',
      { accountId: 'acc-1', folder: 'INBOX' },
    ])
  } finally {
    delete globals.window
  }
})
