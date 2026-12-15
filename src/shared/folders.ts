// ─── 文件夹类型判断 ─────────────────────────────────────────────────
//
// 逻辑层与页面共用：识别回收站文件夹时同时认 RFC 6154 的 \Trash 标志
// 和常见中英文名称，避免页面提示与实际删除行为不一致。

const TRASH_PATTERN =
  /^(trash|deleted|deleted messages|deleted items|bin|已删除|已删除邮件|回收站|垃圾箱)$/i

export interface FolderLike {
  name: string
  delimiter?: string
  specialUse?: string
}

/** 取文件夹路径的最后一段；未提供分隔符时兼容 / 与 .。 */
export function folderLeafName(name: string, delimiter?: string): string {
  const parts = delimiter
    ? name.split(delimiter).filter(Boolean)
    : name.split(/[/.]/).filter(Boolean)
  return parts[parts.length - 1] ?? name
}

/** 仅按名称判断是否是回收站文件夹。 */
export function isTrashFolderName(name: string, delimiter?: string): boolean {
  return TRASH_PATTERN.test(folderLeafName(name, delimiter))
}

/** 结合 specialUse 标志与名称判断是否是回收站文件夹。 */
export function isTrashFolder(folder: FolderLike): boolean {
  if (folder.specialUse === '\\Trash') return true
  return isTrashFolderName(folder.name, folder.delimiter)
}
