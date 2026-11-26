// ─── 同步测试共用的 IMAP fake（不参与 test 匹配） ────────────────────
//
// 只实现 syncFolder / backfillFolder 用到的 mailbox/fetch/search/status；
// 不建真实连接，所有调用都在内存里完成。

import type { ImapFlow } from 'imapflow'
import type { ImapConnection } from '../src/logic/sync/connection'

export interface FakeMessage {
  uid: number
  subject: string
  flags: string[]
  size: number
  date: Date
}

export class FakeClient {
  /** 当前邮箱；syncFolder 只读 uidValidity/uidNext/exists。 */
  mailbox: { uidValidity: bigint; uidNext: number; exists: number }

  readonly messages = new Map<number, FakeMessage>()
  /** 记录每次 FETCH 的范围，便于断言没有拉正文。 */
  readonly fetchRanges: string[] = []
  /** 与 fetchRanges 对齐：本次范围是 UID 还是消息序号。 */
  readonly fetchModes: Array<'uid' | 'seq'> = []
  /** 非空时 STATUS 直接返回它，用来模拟服务器全量计数。 */
  serverCounts: { messages: number; unseen: number } | null = null
  /**
   * STATUS 返回的 UIDNEXT。undefined 表示跟随 mailbox.uidNext（正常服务器），
   * null 表示服务器不返回该字段。
   */
  serverUidNext: number | null | undefined = undefined
  /** SEARCH 调用次数，用于断言降级路径。 */
  searchCalls = 0

  constructor(uidValidity: number, messages: FakeMessage[]) {
    this.mailbox = {
      uidValidity: BigInt(uidValidity),
      uidNext: maxUidOf(messages) + 1,
      exists: messages.length,
    }
    for (const message of messages) this.messages.set(message.uid, message)
  }

  setMessages(uidValidity: number, messages: FakeMessage[]): void {
    this.messages.clear()
    for (const message of messages) this.messages.set(message.uid, message)
    this.mailbox = {
      uidValidity: BigInt(uidValidity),
      uidNext: maxUidOf(messages) + 1,
      exists: messages.length,
    }
  }

  async *fetch(
    range: string,
    query: Record<string, unknown>,
    options: { uid?: boolean } = {},
  ): AsyncGenerator<Record<string, unknown>> {
    this.fetchRanges.push(range)
    const byUid = options.uid === true
    this.fetchModes.push(byUid ? 'uid' : 'seq')
    const uids = byUid
      ? this.uidsInRange(range)
      : this.sequenceUidsInRange(range)
    // 只取 UID 的核对请求：不返回 envelope/正文。
    if (!('envelope' in query)) {
      for (const uid of uids) yield { uid }
      return
    }
    for (const uid of uids) {
      const message = this.messages.get(uid)
      if (!message) continue
      yield {
        uid: message.uid,
        envelope: {
          subject: message.subject,
          messageId: `<${message.uid}@example.com>`,
          from: [{ address: 'sender@example.com', name: 'Sender' }],
          to: [{ address: 'me@example.com', name: 'Me' }],
          cc: [],
          date: message.date,
        },
        flags: new Set(message.flags),
        size: message.size,
        internalDate: message.date,
      }
    }
  }

  /** SEARCH：`all` 返回全部 UID；`uid` 范围按区间过滤（升序）。 */
  async search(
    query: Record<string, unknown>,
    _options: { uid?: boolean } = {},
  ): Promise<number[]> {
    this.searchCalls += 1
    const uidQuery = query['uid']
    if (typeof uidQuery === 'string') return this.uidsInRange(uidQuery)
    return [...this.messages.keys()].sort((left, right) => left - right)
  }

  /** 同步结束后校准 folders 计数时调用；uidNext 只按查询项返回。 */
  async status(
    _path: string,
    query: { uidNext?: boolean } = {},
  ): Promise<{ messages: number; unseen: number; uidNext?: number }> {
    const base =
      this.serverCounts ??
      {
        messages: this.messages.size,
        unseen: [...this.messages.values()].filter(
          (message) => !message.flags.includes('\\Seen'),
        ).length,
      }
    if (query.uidNext) {
      const uidNext =
        this.serverUidNext === undefined
          ? this.mailbox.uidNext
          : this.serverUidNext
      if (uidNext !== null && uidNext > 0) {
        return { ...base, uidNext }
      }
    }
    return base
  }

  /** 消息序号区间（1-based，连续），用于“最近 N 封”。 */
  private sequenceUidsInRange(range: string): number[] {
    const known = [...this.messages.keys()].sort((a, b) => a - b)
    if (range.endsWith(':*')) {
      const start = Math.max(1, Number(range.slice(0, -2)))
      return known.slice(start - 1)
    }
    return known
  }

  private uidsInRange(range: string): number[] {
    const known = [...this.messages.keys()].sort((a, b) => a - b)
    if (range.endsWith(':*')) {
      const start = Number(range.slice(0, -2))
      return known.filter((uid) => uid >= start)
    }
    const bounds = /^(\d+):(\d+)$/.exec(range)
    if (bounds) {
      const start = Number(bounds[1])
      const end = Number(bounds[2])
      return known.filter((uid) => uid >= start && uid <= end)
    }
    const wanted = new Set(
      range
        .split(',')
        .map((part) => Number(part))
        .filter((uid) => Number.isSafeInteger(uid) && uid > 0),
    )
    return known.filter((uid) => wanted.has(uid))
  }
}

export class FakeConnection {
  readonly client: FakeClient

  constructor(client: FakeClient) {
    this.client = client
  }

  async withMailbox<T>(
    _folder: string,
    task: (client: ImapFlow) => Promise<T>,
  ): Promise<T> {
    return task(this.client as unknown as ImapFlow)
  }

  async logout(): Promise<void> {}
}

export function fakeMessage(uid: number, subject = `邮件 ${uid}`): FakeMessage {
  return {
    uid,
    subject,
    flags: uid === 2 ? ['\\Seen'] : [],
    size: 1024 + uid,
    date: new Date(Date.UTC(2026, 0, uid)),
  }
}

function maxUidOf(messages: FakeMessage[]): number {
  return messages.reduce((max, message) => Math.max(max, message.uid), 0)
}
