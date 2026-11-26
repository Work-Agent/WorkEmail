// ─── 本地联系人 / 草稿（P1） ───────────────────────────────────────
//
// 与 MailStore 共用同一个 SQLite worker 和数据库文件；这里不直接持有
// DatabaseSync，只通过执行器发消息。接口按 Page API 的入参/返回值设计，
// 页面拿到的永远是本地副本，不含凭证。

import type { EmailAddress } from '../../shared/types'
import type { WorkerOp } from './sqlite-worker'

export interface ContactInput {
  id?: string
  /** 为空表示全局联系人；非空为该账号私有。 */
  accountId?: string
  name?: string
  email: string
  org?: string
  note?: string
}

export interface ContactRow {
  id: string
  accountId?: string
  name?: string
  email: string
  org?: string
  note?: string
  lastUsedAt?: number
  useCount: number
  createdAt: number
  updatedAt: number
}

export interface DraftAttachment {
  /** 本地绝对路径；只存逻辑层，页面只看到文件名与大小。 */
  path: string
  name?: string
  size?: number
}

export interface DraftInput {
  id?: string
  accountId: string
  inReplyTo?: string
  references?: string[]
  to?: EmailAddress[]
  cc?: EmailAddress[]
  bcc?: EmailAddress[]
  subject?: string
  bodyText?: string
  bodyHtml?: string
  attachments?: DraftAttachment[]
}

export interface DraftRow {
  id: string
  accountId: string
  inReplyTo?: string
  references: string[]
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  subject: string
  bodyText?: string
  bodyHtml?: string
  attachments: DraftAttachment[]
  updatedAt: number
}

export interface ContactsStore {
  list(accountId: string | null): Promise<ContactRow[]>
  search(
    accountId: string | null,
    text: string,
    limit?: number,
  ): Promise<ContactRow[]>
  save(input: ContactInput): Promise<ContactRow>
  remove(id: string): Promise<void>
  touch(id: string): Promise<void>
}

export interface DraftsStore {
  saveDraft(input: DraftInput): Promise<DraftRow>
  listDrafts(accountId: string | null): Promise<DraftRow[]>
  getDraft(id: string): Promise<DraftRow | null>
  removeDraft(id: string): Promise<void>
}

/** SqliteMailStore 暴露的最小执行器；LocalStore 不关心 worker 生命周期。 */
export interface SqliteExecutor {
  request<T>(op: WorkerOp, payload: unknown, timeoutMs?: number): Promise<T>
}

export class LocalStore implements ContactsStore, DraftsStore {
  private readonly executor: SqliteExecutor

  constructor(executor: SqliteExecutor) {
    this.executor = executor
  }

  list(accountId: string | null): Promise<ContactRow[]> {
    return this.executor.request<ContactRow[]>('contacts.list', { accountId })
  }

  search(
    accountId: string | null,
    text: string,
    limit?: number,
  ): Promise<ContactRow[]> {
    return this.executor.request<ContactRow[]>('contacts.search', {
      accountId,
      text,
      ...(limit !== undefined ? { limit } : {}),
    })
  }

  save(input: ContactInput): Promise<ContactRow> {
    return this.executor.request<ContactRow>('contacts.save', input)
  }

  remove(id: string): Promise<void> {
    return this.executor.request<void>('contacts.delete', { id })
  }

  touch(id: string): Promise<void> {
    return this.executor.request<void>('contacts.touch', { id })
  }

  saveDraft(input: DraftInput): Promise<DraftRow> {
    return this.executor.request<DraftRow>('drafts.save', input)
  }

  listDrafts(accountId: string | null): Promise<DraftRow[]> {
    return this.executor.request<DraftRow[]>('drafts.list', { accountId })
  }

  getDraft(id: string): Promise<DraftRow | null> {
    return this.executor.request<DraftRow | null>('drafts.get', { id })
  }

  removeDraft(id: string): Promise<void> {
    return this.executor.request<void>('drafts.delete', { id })
  }
}
