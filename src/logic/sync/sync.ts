// ─── INBOX 增量同步 ─────────────────────────────────────────────────
//
// 只取 ENVELOPE / size / flags / BODYSTRUCTURE，绝不请求正文或附件
// part。首次同步与窗口补拉用 SEARCH ALL 取真实 UID 列表，再对最后
// 50 个 UID 做 UID FETCH；之后比较 UIDVALIDITY 与 UIDNEXT，
// 只拉新增 UID；UIDVALIDITY 变化时清空该文件夹缓存后重建。部分服务器
// （如 189）不返回 UIDNEXT，此时改为每次用 SEARCH ALL 对比本地缺失的
// UID，同步语义不变。

import { createHash } from 'node:crypto'
import type {
  ImapFlow,
  MessageAddressObject,
  MessageEnvelopeObject,
} from 'imapflow'
import type { EmailAddress } from '../../shared/types'
import type {
  FolderState,
  MailRef,
  MailStore,
  MessageRow,
} from '../store/store'
import {
  normalizeBodyStructure,
  type NormalizedBody,
} from '../mime/body-parts'
import type { ImapConnection } from './connection'

/** 首次同步窗口：最近 50 封，只取摘要；正文由用户手动同步或打开时获取。 */
export const FIRST_SYNC_WINDOW = 50
/** 历史回填每批只取摘要的邮件数。 */
export const HISTORY_BATCH_SIZE = 50

export interface FolderSyncOptions {
  log?: (message: string) => void
}

export interface FolderSyncResult {
  uidValidity: number
  uidNext: number
  /** 本次真正新增的邮件数；已有邮件的摘要更新不计入。 */
  added: number
  /** 索引中的总行数。 */
  total: number
  /** UIDVALIDITY 变化触发了重建。 */
  rebuilt: boolean
  /** 首次同步（含 UIDVALIDITY 重建后）。 */
  firstSync: boolean
  /** 本次真正新增的 UID；mail:new 事件只对这些发通知。 */
  refs: MailRef[]
}

export interface BackfillResult {
  /** 本批真正新增的行数。 */
  fetched: number
  /** 下一批的 beforeUid；null 表示没有更早的邮件了。 */
  nextBeforeUid: number | null
}

/** 同步一个文件夹；调用方保证同一账号不会并发调用。 */
export async function syncFolder(
  connection: ImapConnection,
  store: MailStore,
  accountId: string,
  folder: string,
  options: FolderSyncOptions = {},
): Promise<FolderSyncResult> {
  const log = options.log ?? (() => undefined)
  // 首次同步与窗口补拉固定最近 50 封；历史回填另走 backfillFolder。
  const windowSize = FIRST_SYNC_WINDOW
  let index = await store.getFolder(accountId, folder)
  let existing = await store.listMessages(accountId, folder)

  return connection.withMailbox(folder, async (client) => {
    const mailbox = client.mailbox
    if (!mailbox) throw new Error(`无法打开邮箱：${folder}`)
    const uidValidity = Number(mailbox.uidValidity)
    const exists = Number(mailbox.exists)
    if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
      throw new Error(`邮箱 ${folder} 未返回有效的 UIDVALIDITY`)
    }
    if (!Number.isSafeInteger(exists) || exists < 0) {
      throw new Error(`邮箱 ${folder} 未返回有效的邮件数量`)
    }
    // UIDNEXT 不能取 client.mailbox.uidNext：同一连接复用后 getMailboxLock
    // 不会再发 SELECT/EXAMINE，这个值只是上次打开邮箱时的快照；服务器也
    // 不会主动推送 UIDNEXT，新邮件到达后它不会变化。用它判断增量会一直
    // 认为“没有新邮件”。STATUS 是独立命令，总是返回服务器当前值；服务
    // 器不返回时退化为每次对比 SEARCH ALL 的真实 UID 列表，正确性不变。
    const status = await statusOf(client, folder, log, true)
    let uidNext = Number(status?.uidNext)
    let uidNextKnown = Number.isSafeInteger(uidNext) && uidNext > 0
    if (!uidNextKnown) {
      log(`邮箱 ${folder} 未返回 UIDNEXT，改用 SEARCH ALL 对比新增邮件`)
    }

    let rebuilt = false
    if (
      index &&
      index.uidValidity !== 0 &&
      (index.uidValidity !== uidValidity ||
        (uidNextKnown && index.uidNext > uidNext))
    ) {
      log(`UIDVALIDITY 变化，重建索引：${folder}`)
      await store.resetFolder(accountId, folder, uidValidity)
      index = await store.getFolder(accountId, folder)
      existing = []
      rebuilt = true
    }

    // 其他客户端删除或对方撤回：本地有、服务器不再返回的 UID 必须清理。
    // 软删行（上次删除失败留下的）也要核对，服务器确认消失后才能硬删。
    // 只 FETCH UID，不拉 envelope/正文；删除与计数在 applyFolderSync 同事务完成。
    const pendingDeleted = await store.listDeletedRefs(accountId, folder)
    const vanished = await vanishedUids(client, [
      ...existing.map((message) => message.uid),
      ...pendingDeleted.map((ref) => ref.uid),
    ])
    if (vanished.length > 0) {
      log(`服务器已删除 ${vanished.length} 封，清理本地索引：${folder}`)
    }

    const firstSync =
      !index || index.uidValidity === 0 || existing.length === 0
    // folders.uid_next 是“已同步到哪”的游标，但历史 STATUS 刷新可能把
    // 服务器当前 UIDNEXT 写进来。游标越过本地位点时不能提前返回，否则
    // 尚未拉取的 UID 会被永久跳过。软删行也算已同步，避免重新拉回。
    const lastSyncedUid = [
      ...existing.map((message) => message.uid),
      ...pendingDeleted.map((ref) => ref.uid),
    ].reduce((max, uid) => Math.max(max, uid), 0)
    if (!uidNextKnown) {
      // 回退游标只记录“已同步到的下一封”，新增判断走 SEARCH ALL。
      uidNext = lastSyncedUid + 1
    }
    // “最多邮件数”是最近邮件窗口。不能按 UID 倒推 lastN：UID 会因大量
    // 删除而稀疏（例如草稿箱 UIDNEXT=604 但只有 4 封旧草稿），
    // `uidNext - N : *` 可能一封都命中不了。也不能信任 SELECT 的 EXISTS：
    // 部分服务器（如阿里企业邮箱）返回的 EXISTS 与 STATUS 的邮件总数
    // 不一致，按它算窗口会拉少。这里用 STATUS 的全量邮件数判断窗口是否
    // 不足，补拉时用 SEARCH ALL 拿真实 UID 列表，对最后 N 个 UID 做
    // UID FETCH。
    const knownCount = existing.length + pendingDeleted.length
    // STATUS 同时返回全量计数，窗口判断复用同一次查询，不再额外请求。
    const serverTotal =
      firstSync || knownCount < windowSize
        ? (status?.messages ?? null)
        : null
    const targetCount =
      serverTotal === null ? windowSize : Math.min(windowSize, serverTotal)
    const needBackfill = !firstSync && knownCount < targetCount
    const cursorPastLocal =
      index !== null && index.uidNext > lastSyncedUid + 1
    // 阿里企业邮实测：新邮件刚投递时 STATUS 的 messages 已经 +1，但
    // UIDNEXT 仍是旧值（滞后于实际分配的新 UID）。只按 UIDNEXT 判断会在
    // 这里误判“无新增”直接早退：侧栏计数被校准了，新邮件却没拉取、
    // 也不会触发 mail:new。计数增长但 UIDNEXT 没前进时改走 SEARCH ALL
    // 补齐缺失 UID（与服务器不返回 UIDNEXT 时的降级路径一致）。
    const countGrew =
      !firstSync &&
      index !== null &&
      typeof status?.messages === 'number' &&
      status.messages > index.totalCount
    const uidNextStalled =
      uidNextKnown && index !== null && uidNext <= index.uidNext
    const reconcileMissingUids =
      !uidNextKnown || (countGrew && uidNextStalled)
    // UIDNEXT 不可用或计数增长与游标不一致时不能早退；必须对比
    // SEARCH ALL 的 UID 列表（见下方分支）。
    if (
      !firstSync &&
      index &&
      uidNextKnown &&
      uidNext <= index.uidNext &&
      !cursorPastLocal &&
      !needBackfill &&
      vanished.length === 0 &&
      !countGrew
    ) {
      await touchFolder(
        store,
        accountId,
        folder,
        uidValidity,
        uidNext,
        index,
      )
      await calibrateFolderCounts(client, store, accountId, folder, log)
      return {
        uidValidity,
        uidNext,
        added: 0,
        total: index.totalCount,
        rebuilt,
        firstSync: false,
        refs: [],
      }
    }

    // 增量同步从上次的 UIDNEXT 起；游标超前时退回本地位点的下一封，
    // 补上漏掉的 UID。首次同步或补拉窗口时改按消息序号取最近 N 封。
    const incrementalStartUid = Math.max(
      1,
      Math.min(index?.uidNext ?? 1, lastSyncedUid + 1),
    )
    const existingUids = new Set(existing.map((message) => message.uid))
    let fetched: MessageRow[] = []
    if (firstSync || needBackfill) {
      // 用 SEARCH ALL 拿服务器真实存在的 UID 列表：EXISTS 和 UID 稀疏都
      // 不再影响窗口计算。取最后 N 个 UID，用 UID FETCH 拉摘要。
      const uids = await searchAllUids(client, log)
      if (uids && uids.length > 0) {
        const take = targetCount > 0 ? targetCount : windowSize
        const windowStart = uids[Math.max(0, uids.length - take)]!
        fetched = await fetchSummaries(
          client,
          accountId,
          folder,
          uidValidity,
          `${windowStart}:*`,
          true,
          existing,
        )
      } else if (uids === null && targetCount > 0) {
        // SEARCH 不可用时退回序号窗口，至少能拿到最近的邮件。
        const seqStart = Math.max(1, exists - targetCount + 1)
        fetched = await fetchSummaries(
          client,
          accountId,
          folder,
          uidValidity,
          `${seqStart}:*`,
          false,
          existing,
        )
      }
      log(
        `同步窗口：${folder} exists=${exists} 服务器总数=${
          serverTotal ?? '未知'
        } 窗口=${targetCount} 本地=${knownCount} 拉取=${fetched.length}`,
      )
    } else if (reconcileMissingUids) {
      if (countGrew && uidNextStalled) {
        log(
          `文件夹计数增加但 UIDNEXT 未前进（${
            index?.totalCount ?? 0
          } → ${status?.messages ?? '?'}，UIDNEXT=${uidNext}），改用 SEARCH ALL 补查：${folder}`,
        )
      }
      // 无法信任 UIDNEXT 判断新增：对比 SEARCH ALL 的真实 UID 列表，
      // 只拉本地缺失的 UID。软删行也算已知，避免重新拉回。
      const uids = await searchAllUids(client, log)
      const knownUids = new Set([
        ...existingUids,
        ...pendingDeleted.map((ref) => ref.uid),
      ])
      // 只补比本地已知最大 UID 更新的邮件；窗口外的旧邮件不应拉进来。
      const missing = (uids ?? []).filter(
        (uid) => uid > lastSyncedUid && !knownUids.has(uid),
      )
      if (missing.length > 0) {
        fetched = (
          await fetchSummaries(
            client,
            accountId,
            folder,
            uidValidity,
            `${missing[0]}:*`,
            true,
            existing,
          )
        ).filter((message) => !knownUids.has(message.uid))
      }
    } else if (incrementalStartUid < uidNext) {
      // 上界必须写 UIDNEXT - 1，不能写 `n:*`：UID 会因删除而出现空洞，
      // 起点可能越过服务器当前最大 UID；部分服务器会把越界的 `*` 回卷
      // 成最后一封，导致已存在的邮件每轮被重复拉取并计为新增。
      fetched = await fetchSummaries(
        client,
        accountId,
        folder,
        uidValidity,
        `${incrementalStartUid}:${uidNext - 1}`,
        true,
        existing,
      )
    }
    const refs = fetched
      .filter((message) => !existingUids.has(message.uid))
      .map((message) => ({ accountId, folder, uid: message.uid }))

    if (fetched.length > 0 || vanished.length > 0) {
      await store.applyFolderSync({
        accountId,
        folder,
        uidValidity,
        uidNext,
        lastSyncAt: Date.now(),
        messages: fetched,
        removedUids: vanished,
      })
    } else {
      await touchFolder(
        store,
        accountId,
        folder,
        uidValidity,
        uidNext,
        index,
      )
    }

    // applyFolderSync 结束时会按本地窗口重算计数；这里再用服务器
    // STATUS 校准成全量值，避免侧栏未读数在 716 与 20 之间跳变。
    await calibrateFolderCounts(client, store, accountId, folder, log)
    const state = await store.getFolder(accountId, folder)
    const total = state?.totalCount ?? existing.length + refs.length
    log(
      `同步完成：${folder} 新增 ${refs.length} 封，更新 ${
        fetched.length - refs.length
      } 封，当前 ${total} 封`,
    )
    return {
      uidValidity,
      uidNext,
      added: refs.length,
      total,
      rebuilt,
      firstSync,
      refs,
    }
  })
}

/**
 * 历史回填：从 beforeUid 往前取一批邮件摘要，只写本地不存在的 UID。
 *
 * 与 syncFolder 分开是刻意的：回填不碰 folders.uid_next、不做 vanished
 * 检查、不发 mail:new，服务器删除与增量同步仍由 syncFolder 负责。
 */
export async function backfillFolder(
  connection: ImapConnection,
  store: MailStore,
  accountId: string,
  folder: string,
  beforeUid: number,
  options: { batchSize?: number; log?: (message: string) => void } = {},
): Promise<BackfillResult> {
  const log = options.log ?? (() => undefined)
  const batchSize = options.batchSize ?? HISTORY_BATCH_SIZE
  if (!Number.isSafeInteger(beforeUid) || beforeUid <= 1) {
    return { fetched: 0, nextBeforeUid: null }
  }

  return connection.withMailbox(folder, async (client) => {
    const mailbox = client.mailbox
    if (!mailbox) throw new Error(`无法打开邮箱：${folder}`)
    const uidValidity = Number(mailbox.uidValidity)
    if (!Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
      throw new Error(`邮箱 ${folder} 未返回有效的 UIDVALIDITY`)
    }

    // UID 会因删除而稀疏，不能用 beforeUid - 50 直接推范围；SEARCH 拿
    // 真实列表后取最后 N 个，才能保证每批尽量装满。
    const result = await client.search(
      { uid: `1:${beforeUid - 1}` },
      { uid: true },
    )
    if (!Array.isArray(result)) {
      throw new Error(`邮箱 ${folder} 的 SEARCH 未返回 UID 列表`)
    }
    const uids = result
      .filter((uid): uid is number => Number.isSafeInteger(uid) && uid > 0)
      .sort((left, right) => left - right)
    if (uids.length === 0) {
      return { fetched: 0, nextBeforeUid: null }
    }

    const window = uids.slice(Math.max(0, uids.length - batchSize))
    const oldest = window[0]!
    const nextBeforeUid = oldest > 1 ? oldest - 1 : null
    const existing = await store.listMessagesByUids(accountId, folder, window)
    const existingUids = new Set(existing.map((message) => message.uid))
    const fetched = await fetchSummaries(
      client,
      accountId,
      folder,
      uidValidity,
      window.join(','),
      true,
      existing,
    )
    // 本地已有的 UID（包括软删行）绝不覆盖：回填只补空洞，避免复活
    // 软删邮件或把已缓存的正文标记清掉。
    const rows = fetched.filter((message) => !existingUids.has(message.uid))
    if (rows.length > 0) await store.upsertMessages(rows)

    log(
      `历史回填：${folder} UID≤${beforeUid - 1}，本批 ${window.length} 封，新增 ${rows.length} 封`,
    )
    return { fetched: rows.length, nextBeforeUid }
  })
}

/** 分批核对 UID 是否仍存在；单批上限避免 UID 集合命令过长。 */
const VANISH_CHECK_CHUNK = 500

/**
 * 服务器不再存在的本地 UID。IMAP 对不存在的 UID 静默跳过，
 * 因此用一次只含 UID 的 FETCH 就能拿到仍存活的集合。
 */
async function vanishedUids(
  client: ImapFlow,
  uids: number[],
): Promise<number[]> {
  if (uids.length === 0) return []
  const alive = new Set<number>()
  for (let start = 0; start < uids.length; start += VANISH_CHECK_CHUNK) {
    const chunk = uids.slice(start, start + VANISH_CHECK_CHUNK)
    const range = chunk.join(',')
    for await (const message of client.fetch(
      range,
      { uid: true },
      { uid: true },
    )) {
      if (Number.isSafeInteger(message.uid) && message.uid > 0) {
        alive.add(message.uid)
      }
    }
  }
  return uids.filter((uid) => !alive.has(uid))
}

/**
 * @param range IMAP 范围
 * @param uidRange true 时 range 是 UID 区间；false 时是消息序号区间
 *   （序号连续，用于“最近 N 封”，不受 UID 空洞影响）
 */
async function fetchSummaries(
  client: ImapFlow,
  accountId: string,
  folder: string,
  uidValidity: number,
  range: string,
  uidRange: boolean,
  existing: MessageRow[],
): Promise<MessageRow[]> {
  const existingByUid = new Map(
    existing.map((message) => [message.uid, message]),
  )
  const now = Date.now()
  const result: MessageRow[] = []

  const query = {
    uid: true,
    envelope: true,
    flags: true,
    size: true,
    bodyStructure: true,
    internalDate: true,
  } as const

  for await (const message of client.fetch(
    range,
    query,
    uidRange ? { uid: true } : {},
  )) {
    const uid = message.uid
    if (!Number.isSafeInteger(uid) || uid <= 0) continue
    const body = message.bodyStructure
      ? normalizeBodyStructure(message.bodyStructure)
      : emptyBody()
    const envelope = message.envelope ?? {}
    const summary = summaryOf({
      accountId,
      folder,
      uid,
      uidValidity,
      envelope,
      size: message.size ?? 0,
      flags: [...(message.flags ?? [])].sort(),
      internalDate: message.internalDate,
      body,
      existing: existingByUid.get(uid),
      now,
    })
    result.push(summary)
  }
  return result
}

interface SummaryInput {
  accountId: string
  folder: string
  uid: number
  uidValidity: number
  envelope: MessageEnvelopeObject
  size: number
  flags: string[]
  internalDate: Date | string | undefined
  body: NormalizedBody
  existing: MessageRow | undefined
  now: number
}

function summaryOf(input: SummaryInput): MessageRow {
  const envelope = input.envelope
  const from = addressesOf(envelope.from)
  const to = addressesOf(envelope.to)
  const cc = addressesOf(envelope.cc)
  // ENVELOPE 含 Bcc；云端草稿再次打开时据此恢复密送地址。
  const bcc = addressesOf(envelope.bcc)
  const date = epochOf(envelope.date) || epochOf(input.internalDate)
  const messageId = text(envelope.messageId)
  const inReplyTo = text(envelope.inReplyTo)
  const contentHash = contentHashOf({
    messageId,
    inReplyTo,
    subject: text(envelope.subject),
    from,
    to,
    cc,
    date,
    size: input.size,
    body: input.body,
  })

  const existing = input.existing
  const unchanged = existing?.contentHash === contentHash
  return {
    accountId: input.accountId,
    folder: input.folder,
    uid: input.uid,
    uidValidity: input.uidValidity,
    messageId,
    ...(inReplyTo ? { inReplyTo } : {}),
    subject: text(envelope.subject),
    from,
    to,
    cc,
    ...(bcc.length > 0 ? { bcc } : {}),
    date,
    size: input.size,
    flags: input.flags,
    unread: !input.flags.includes('\\Seen'),
    hasAttachment: input.body.hasAttachment,
    attachments: input.body.attachments,
    bodyParts: input.body.bodyParts,
    singlePart: input.body.singlePart,
    // 结构变化时让 transport 忽略旧正文缓存并重新拉取。
    bodyCached: unchanged ? (existing?.bodyCached ?? false) : false,
    bodyBytes: unchanged ? (existing?.bodyBytes ?? 0) : 0,
    ...(unchanged && existing?.snippet ? { snippet: existing.snippet } : {}),
    contentHash,
    updatedAt: unchanged ? (existing?.updatedAt ?? input.now) : input.now,
  }
}

export interface ContentHashInput {
  messageId: string
  inReplyTo: string
  subject: string
  from: EmailAddress[]
  to: EmailAddress[]
  cc: EmailAddress[]
  date: number
  size: number
  body: NormalizedBody
}

/** ENVELOPE / size / BODYSTRUCTURE 的稳定投影；不含正文与 flags。 */
export function contentHashOf(input: ContentHashInput): string {
  const normalized = {
    messageId: input.messageId,
    inReplyTo: input.inReplyTo,
    subject: input.subject,
    from: input.from.map((item) => [item.addr, item.name ?? '']),
    to: input.to.map((item) => [item.addr, item.name ?? '']),
    cc: input.cc.map((item) => [item.addr, item.name ?? '']),
    date: input.date,
    size: input.size,
    singlePart: input.body.singlePart,
    bodyParts: input.body.bodyParts.map((part) => [
      part.part,
      part.type,
      part.charset,
      part.encoding,
      part.size,
    ]),
    attachments: input.body.attachments.map((item) => [
      item.part,
      item.filename,
      item.contentType,
      item.size,
      item.disposition,
      item.contentId ?? '',
      item.isInline,
    ]),
  }
  return createHash('sha256')
    .update(JSON.stringify(normalized))
    .digest('hex')
    .slice(0, 16)
}

/**
 * 读取服务器 STATUS。SELECT 返回的 EXISTS 并不可靠：部分服务器（如阿里
 * 企业邮箱）的 EXISTS 会明显小于实际邮件数，用它判断窗口大小会漏拉。
 * STATUS 的 messages 是邮箱全量计数，作为窗口判据更可靠。
 */
async function statusOf(
  client: ImapFlow,
  folder: string,
  log: (message: string) => void,
  includeUidNext = false,
): Promise<{ messages: number; unseen: number; uidNext?: number } | null> {
  try {
    const status = await client.status(folder, {
      messages: true,
      unseen: true,
      ...(includeUidNext ? { uidNext: true } : {}),
    })
    if (!status) return null
    if (
      typeof status.messages !== 'number' ||
      typeof status.unseen !== 'number'
    ) {
      return null
    }
    const uidNext = Number(status.uidNext)
    return {
      messages: status.messages,
      unseen: status.unseen,
      ...(Number.isSafeInteger(uidNext) && uidNext > 0 ? { uidNext } : {}),
    }
  } catch (error) {
    log(
      `读取文件夹状态失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return null
  }
}

/**
 * 服务器上全部邮件的 UID（升序）。SEARCH ALL 只回 UID 列表，不拉摘要，
 * 比 FETCH 全部消息便宜；失败时返回 null，调用方回退到序号窗口。
 */
async function searchAllUids(
  client: ImapFlow,
  log: (message: string) => void,
): Promise<number[] | null> {
  try {
    const result = await client.search({ all: true }, { uid: true })
    if (!Array.isArray(result)) return null
    const uids = result.filter(
      (uid): uid is number => Number.isSafeInteger(uid) && uid > 0,
    )
    uids.sort((left, right) => left - right)
    return uids
  } catch (error) {
    log(
      `SEARCH ALL 失败：${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}

/**
 * 用服务器 STATUS 校准文件夹全量计数。本地只同步最近 N 封，用本地
 * 行重算的未读数只是窗口内统计；若直接写库，UI 会在服务器全量值
 * （如 716）与窗口值（如 20）之间来回跳变。
 *
 * 部分服务器拒绝在当前选中的邮箱上执行 STATUS，失败时静默保留
 * 本地值，不影响同步结果。
 */
async function calibrateFolderCounts(
  client: ImapFlow,
  store: MailStore,
  accountId: string,
  folder: string,
  log: (message: string) => void,
): Promise<void> {
  try {
    const status = await client.status(folder, {
      messages: true,
      unseen: true,
    })
    if (!status) return
    if (
      typeof status.messages !== 'number' ||
      typeof status.unseen !== 'number'
    ) {
      return
    }
    await store.setFolderCounts(accountId, folder, {
      totalCount: status.messages,
      unreadCount: status.unseen,
    })
  } catch (error) {
    log(
      `读取文件夹计数失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

async function touchFolder(
  store: MailStore,
  accountId: string,
  folder: string,
  uidValidity: number,
  uidNext: number,
  index: FolderState | null,
): Promise<void> {
  await store.upsertFolder({
    accountId,
    name: folder,
    ...(index?.delimiter ? { delimiter: index.delimiter } : {}),
    uidValidity,
    uidNext,
    lastSyncAt: Date.now(),
    totalCount: index?.totalCount ?? 0,
    unreadCount: index?.unreadCount ?? 0,
  })
}

function addressesOf(
  list: MessageAddressObject[] | undefined,
): EmailAddress[] {
  if (!list) return []
  const result: EmailAddress[] = []
  for (const item of list) {
    const addr = text(item.address)
    if (!addr) continue
    const name = text(item.name)
    result.push({ ...(name ? { name } : {}), addr })
  }
  return result
}

function epochOf(value: Date | string | undefined): number {
  if (!value) return 0
  const date = value instanceof Date ? value : new Date(value)
  const time = date.getTime()
  return Number.isFinite(time) ? time : 0
}

function text(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function emptyBody(): NormalizedBody {
  return {
    bodyParts: [],
    attachments: [],
    hasAttachment: false,
    singlePart: false,
  }
}
