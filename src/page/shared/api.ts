// ─── 主界面 Page API 薄封装 ─────────────────────────────────────────
//
// 所有方法都走 window.workStudio.command；页面不拼接路由、不传 pluginId，
// 也不持有任何本地绝对路径：文件一律以宿主/逻辑层签发的不透明 token 传递。

import { pluginCall } from '../../shared/page-client'
import type { LoadedInlineImage } from '../../shared/types'
import type {
  AccountTestResult,
  BodyCacheClearResult,
  BodyCacheStats,
  BodySyncScope,
  ContactRow,
  DraftRow,
  FolderInfo,
  MailBodyView,
  MailMessageMeta,
  MailPage,
  MailSendResult,
  MailState,
  ReplyRequestView,
  SecretsStatus,
  SyncOutcome,
} from './types'

export interface MessageQuery {
  accountId: string
  folder: string
  /** 匹配主题、正文与附件文件名（FTS5）。 */
  text: string
  /** 发件人姓名或地址；与 text 是 AND 关系。 */
  from?: string
  /** 起始时间（含），epoch ms。 */
  since?: number
  /** 结束时间（不含），epoch ms。 */
  before?: number
  unreadOnly?: boolean
  hasAttachments?: boolean
  limit?: number
  cursor?: { date: number; uid: number }
}

export const mailApi = {
  state(): Promise<MailState> {
    return pluginCall<MailState>('mail.state')
  },

  list(input: {
    accountId: string
    folder: string
    cursor?: { date: number; uid: number }
    limit?: number
  }): Promise<MailPage> {
    return pluginCall<MailPage>('mail.list', input)
  },

  async search(input: MessageQuery): Promise<MailPage> {
    // Page API 的搜索入参用 accountIds/folders 数组，这里做页面侧映射。
    const body: Record<string, unknown> = { text: input.text }
    if (input.accountId) body.accountIds = [input.accountId]
    if (input.folder) body.folders = [input.folder]
    if (input.from?.trim()) body.from = input.from.trim()
    if (input.since !== undefined) body.since = input.since
    if (input.before !== undefined) body.before = input.before
    if (input.unreadOnly !== undefined) body.unreadOnly = input.unreadOnly
    if (input.hasAttachments !== undefined) {
      body.hasAttachments = input.hasAttachments
    }
    if (input.limit !== undefined) body.limit = input.limit
    if (input.cursor) body.cursor = input.cursor
    return pluginCall<MailPage>('mail.search', body)
  },

  message(ref: string): Promise<MailMessageMeta> {
    return pluginCall<MailMessageMeta>('mail.message', { ref })
  },

  body(
    ref: string,
    options: { markInlineCids?: boolean } = {},
  ): Promise<MailBodyView> {
    return pluginCall<MailBodyView>('mail.body', { ref, ...options })
  },

  /** 详情页首屏：正文先返回，内嵌图通过 inlineImages.load 逐张补齐。 */
  bodyFast(
    ref: string,
    options: { markInlineCids?: boolean } = {},
  ): Promise<MailBodyView> {
    return pluginCall<MailBodyView>('mail.body.fast', { ref, ...options })
  },

  sync(input: { accountId?: string; folder?: string }): Promise<SyncOutcome[]> {
    return pluginCall<SyncOutcome[]>('mail.sync', input)
  },

  /** 本地已无更多时，从服务器向前补一批历史邮件。 */
  loadMore(input: {
    accountId: string
    folder: string
  }): Promise<{ added: number; hasMore: boolean }> {
    return pluginCall('mail.loadMore', input)
  },

  bodies: {
    /** 三档范围的待同步计数（只统计未缓存正文的邮件）。 */
    plan(input: {
      accountId: string
      folder: string
    }): Promise<{ recent50: number; recent200: number; all: number }> {
      return pluginCall('mail.bodies.plan', input)
    },

    /** 启动后台正文同步；total 为 0 表示范围内都已缓存。 */
    sync(input: {
      accountId: string
      folder: string
      scope: BodySyncScope
    }): Promise<{ total: number }> {
      return pluginCall('mail.bodies.sync', input)
    },

    cancel(accountId: string): Promise<{ cancelled: boolean }> {
      return pluginCall('mail.bodies.cancel', { accountId })
    },
  },

  cache: {
    /** 正文缓存占用：按账号明细 + 总计。 */
    stats(): Promise<BodyCacheStats> {
      return pluginCall('mail.cache.stats')
    },

    /** 清理正文缓存；不传 accountId 表示清理全部账号。 */
    clear(accountId?: string): Promise<BodyCacheClearResult> {
      return pluginCall('mail.cache.clear', accountId ? { accountId } : {})
    },
  },

  markRead(refs: string[], read: boolean): Promise<unknown> {
    return pluginCall('mail.markRead', { refs, read })
  },

  markAllRead(input: {
    accountId: string
    folder: string
  }): Promise<{ marked: number; remaining: number }> {
    return pluginCall<{ marked: number; remaining: number }>(
      'mail.markAllRead',
      input,
    )
  },

  markFlagged(refs: string[], flagged: boolean): Promise<unknown> {
    // 命令契约的 refs 是逗号分隔字符串（助手 CLI 同款入口），
    // 命令层会拆分并校验数量，再交给 page-api 按数组处理。
    return pluginCall('mail.markFlagged', { refs: refs.join(','), flagged })
  },

  move(refs: string[], folder: string): Promise<unknown> {
    return pluginCall('mail.move', { refs, folder })
  },

  remove(
    refs: string[],
    permanent = false,
  ): Promise<{
    deleted: number
    permanent: boolean
    folder?: string
    warning?: string
  }> {
    // 命令契约的 refs 是逗号分隔字符串（助手 CLI 同款入口），
    // 命令层会拆分并校验数量，再交给 page-api 按数组处理。
    return pluginCall('mail.delete', { refs: refs.join(','), permanent })
  },

  folders(accountId: string): Promise<FolderInfo[]> {
    return pluginCall<FolderInfo[]>('mail.folders', { accountId })
  },

  send(input: Record<string, unknown>): Promise<MailSendResult> {
    return pluginCall<MailSendResult>('mail.send', input)
  },

  attachment: {
    /** 转发时把原附件导出到插件临时区，返回可加入写信附件列表的 token。 */
    export(input: {
      ref: string
      part: string
    }): Promise<{
      token: string
      name: string
      size: number
      contentType: string
    }> {
      return pluginCall('mail.attachment.export', input)
    },

    /** 用户选择保存位置后，把附件写入宿主签发的 save token。 */
    saveTo(input: {
      ref: string
      part: string
      token: string
    }): Promise<{ saved: true; name: string; size: number }> {
      return pluginCall('mail.attachment.saveTo', input)
    },

    /** 另存超大附件：逻辑层按序号从服务商下载后写入 save token。 */
    saveLargeTo(input: {
      ref: string
      index: number
      token: string
    }): Promise<{ saved: true; name: string; size: number }> {
      return pluginCall('mail.attachment.saveLargeTo', input)
    },
  },

  /** 附件下载目录：空串表示默认（当前工作区 emailAttachment）。 */
  attachmentDir: {
    get(): Promise<{ dir: string }> {
      return pluginCall('mail.attachmentDir.get')
    },

    save(dir: string): Promise<{ dir: string }> {
      return pluginCall('mail.attachmentDir.save', { dir })
    },
  },

  inlineImage: {
    /** 另存正文内嵌图片：逻辑层从正文缓存取 base64，不重新联网。 */
    saveTo(input: {
      ref: string
      contentId: string
      token: string
    }): Promise<{ saved: true; name: string; size: number }> {
      return pluginCall('mail.inlineImage.saveTo', input)
    },

    /** 用户点击正文占位后加载单张内嵌图；成功会写回正文缓存。 */
    load(input: {
      ref: string
      contentId: string
    }): Promise<LoadedInlineImage> {
      return pluginCall('mail.inlineImages.load', input)
    },
  },

  remoteImage: {
    /** 另存已加载的远程图片：用页面内存里的 data URL，不再联网。 */
    saveTo(input: {
      ref: string
      url: string
      dataUrl: string
      token: string
    }): Promise<{ saved: true; name: string; size: number }> {
      return pluginCall('mail.remoteImage.saveTo', input)
    },
  },

  tempImage: {
    /** 内嵌图片写入插件临时区；返回 tmp: token。 */
    write(input: {
      dataUrl: string
      name?: string
    }): Promise<{
      token: string
      name: string
      size: number
      contentType: string
    }> {
      return pluginCall('mail.tempImage.write', input)
    },

    /** 只清理逻辑层临时区内的 token；其他来源的 token 会被忽略。 */
    clear(tokens: string[]): Promise<{ removed: number }> {
      return pluginCall('mail.tempImage.clear', { tokens })
    },
  },

  secretsStatus(): Promise<SecretsStatus> {
    return pluginCall<SecretsStatus>('mail.secrets.status')
  },

  saveAccount(input: Record<string, unknown>): Promise<unknown> {
    return pluginCall('mail.account.save', input)
  },

  removeAccount(id: string): Promise<unknown> {
    return pluginCall('mail.account.remove', { id })
  },

  testAccount(input: Record<string, unknown>): Promise<AccountTestResult> {
    return pluginCall<AccountTestResult>('mail.account.test', input)
  },

  contacts: {
    list(accountId?: string): Promise<ContactRow[]> {
      return pluginCall<ContactRow[]>('contacts.list', { accountId })
    },

    search(accountId: string | undefined, text: string): Promise<ContactRow[]> {
      return pluginCall<ContactRow[]>('contacts.search', {
        accountId,
        text,
        limit: 10,
      })
    },

    save(input: Record<string, unknown>): Promise<ContactRow> {
      return pluginCall<ContactRow>('contacts.save', input)
    },

    remove(id: string): Promise<unknown> {
      return pluginCall('contacts.delete', { id })
    },

    touch(id: string): Promise<unknown> {
      return pluginCall('contacts.touch', { id })
    },
  },

  drafts: {
    save(input: Record<string, unknown>): Promise<DraftRow> {
      return pluginCall<DraftRow>('drafts.save', input)
    },

    /** 直接写入服务器草稿箱；不创建本地草稿记录。 */
    saveRemote(
      input: Record<string, unknown>,
    ): Promise<{ folder: string; uid?: number }> {
      return pluginCall('drafts.saveRemote', input)
    },

    list(accountId?: string): Promise<DraftRow[]> {
      return pluginCall<DraftRow[]>('drafts.list', { accountId })
    },

    get(id: string): Promise<DraftRow | null> {
      return pluginCall<DraftRow | null>('drafts.get', { id })
    },

    remove(id: string): Promise<unknown> {
      // 命令契约必填 refs（email://drafts/<id>），与助手删除共用入口。
      return pluginCall('drafts.delete', {
        refs: `email://drafts/${encodeURIComponent(id)}`,
      })
    },

    /** 取出助手的回复请求；按 id 精确取，或按源邮件 ref 兜底取最新一条。 */
    replyRequest(input: {
      ref: string
      id?: string
    }): Promise<ReplyRequestView | null> {
      return pluginCall<ReplyRequestView | null>(
        'drafts.replyRequest',
        input,
      )
    },
  },
}
