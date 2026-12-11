// ─── email:// 引用编解码 ─────────────────────────────────────────────
//
// 邮件：email://<accountId>/<encodeURIComponent(folderPath)>/<uid>
// 文件夹：email://<accountId>/<encodeURIComponent(folderPath)>
//
// 文件夹整体作为一个 path 段编码，%2F 不会被宿主 parseRef 拆开。
//
// 本地草稿：email://drafts（全部账号汇总）与 email://drafts/<id>。
// 草稿箱没有账号层级；首段固定为 drafts，账号 id 是 UUID，不会冲突。

export interface MessageRefParts {
  type: 'message'
  accountId: string
  folder: string
  uid: number
}

export interface FolderRefParts {
  type: 'folder'
  accountId: string
  folder: string
}

export type EmailRefParts = MessageRefParts | FolderRefParts

const REF_PATTERN = /^email:\/\/([^/]+)\/([^/]+)(?:\/(\d+))?$/i

export function messageRef(
  accountId: string,
  folder: string,
  uid: number,
): string {
  return `email://${accountId}/${encodeURIComponent(folder)}/${uid}`
}

export function folderRef(accountId: string, folder: string): string {
  return `email://${accountId}/${encodeURIComponent(folder)}`
}

/** 非法引用返回 null；调用方决定报错文案。 */
export function parseEmailRef(ref: string): EmailRefParts | null {
  const match = REF_PATTERN.exec(ref)
  if (!match) return null
  const accountId = match[1]
  const encodedFolder = match[2]
  if (!accountId || !encodedFolder) return null
  let folder: string
  try {
    folder = decodeURIComponent(encodedFolder)
  } catch {
    return null
  }
  if (!folder) return null
  const uidText = match[3]
  if (uidText === undefined) return { type: 'folder', accountId, folder }
  const uid = Number(uidText)
  if (!Number.isSafeInteger(uid) || uid <= 0) return null
  return { type: 'message', accountId, folder, uid }
}

export function isMessageRef(ref: string): boolean {
  return parseEmailRef(ref)?.type === 'message'
}

/** 本地草稿根：全部账号的草稿汇总。 */
export const DRAFTS_REF = 'email://drafts'

/** 草稿 id 与页面 API 的记录 id 规则一致，避免路径段里出现怪字符。 */
const DRAFT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/
const DRAFTS_PATTERN = /^email:\/\/drafts(?:\/([^/]+))?\/?$/i

/** 单条本地草稿引用；id 编码后放进路径段。 */
export function draftRef(id: string): string {
  return `${DRAFTS_REF}/${encodeURIComponent(id)}`
}

/**
 * 草稿根或单条草稿；非草稿引用返回 null。
 * 格式正确但 id 不合规时也返回 null，由调用方给出明确报错。
 */
export function parseDraftsRef(ref: string): { id: string | null } | null {
  const match = DRAFTS_PATTERN.exec(ref.trim())
  if (!match) return null
  const encoded = match[1]
  if (encoded === undefined) return { id: null }
  let id: string
  try {
    id = decodeURIComponent(encoded)
  } catch {
    return null
  }
  return DRAFT_ID_PATTERN.test(id) ? { id } : null
}

/**
 * 是否按草稿引用处理：`email://drafts` 及其子路径。
 * 用于在账号/文件夹解析之前分流，避免把 drafts 当成账号 id。
 */
export function isDraftsRef(ref: string): boolean {
  return /^email:\/\/drafts(?:\/|$)/i.test(ref.trim())
}
