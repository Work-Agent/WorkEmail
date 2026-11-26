// ─── email:// 引用编解码 ─────────────────────────────────────────────
//
// 邮件：email://<accountId>/<encodeURIComponent(folderPath)>/<uid>
// 文件夹：email://<accountId>/<encodeURIComponent(folderPath)>
//
// 文件夹整体作为一个 path 段编码，%2F 不会被宿主 parseRef 拆开。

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
