// ─── 正文缓存（P1） ─────────────────────────────────────────────────
//
// 目录与 P0 一致：cache/<accountId>/folders/<encodedFolder>/bodies/<uid>.json
// 正文缓存包含清洗后的 text/html 与内嵌图片 data URL，不含普通附件字节。
//
// 与 P0 的差异：
//   - 文件级缓存不再写 index.json；DB 记录 body_cached/body_bytes。
//   - 首次启动检测到 P0 的 index.json 时删除整个 cache/，从 IMAP 重建。
//   - 不按容量淘汰；删除账号/文件夹时显式清理。
//   - 每个文件夹目录写 folder.json 保留原始文件夹名。

import { createHash } from 'node:crypto'
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CachedBody } from '../../shared/types'
import type { MailRef } from './store'

/** 单个账号目录的缓存占用；dir 用于和账号 id 匹配。 */
export interface BodyCacheUsage {
  /** 账号目录名；正常情况下等于 accountId。 */
  dir: string
  bytes: number
  files: number
}

export interface BodyCacheLike {
  init(): Promise<void>
  read(ref: MailRef, uidValidity: number): Promise<CachedBody | null>
  /** 原子写，返回文件字节数。 */
  write(ref: MailRef, body: CachedBody): Promise<number>
  remove(ref: MailRef): Promise<void>
  removeMany(refs: MailRef[]): Promise<void>
  removeFolder(accountId: string, folder: string): Promise<void>
  removeAccount(accountId: string): Promise<void>
  /** 按账号目录统计占用；dir 用 accountDirName(accountId) 匹配账号。 */
  usage(): Promise<BodyCacheUsage[]>
  /** 列出文件夹下实际存在的正文缓存 UID；目录不存在时返回空数组。 */
  listBodyUids(accountId: string, folder: string): Promise<number[]>
  /** 清空整个缓存目录，保留根目录本身。 */
  clearAll(): Promise<void>
  size(): Promise<number>
}

export interface BodyCacheOptions {
  root: string
}

/** 目录名安全化：正常情况下就是 encodeURIComponent(folder)。 */
export function folderDirName(folder: string): string {
  const encoded = encodeURIComponent(folder)
  if (safeSegment(encoded)) return encoded
  return `h-${createHash('sha256').update(folder).digest('hex')}`
}

function safeSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 120 &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/]/.test(value) &&
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}

export function accountDirName(accountId: string): string {
  return safeSegment(accountId)
    ? accountId
    : `h-${createHash('sha256').update(accountId).digest('hex')}`
}

export class BodyCache implements BodyCacheLike {
  private readonly root: string
  private readonly queues = new Map<string, Promise<unknown>>()
  private initPromise: Promise<void> | null = null

  constructor(options: BodyCacheOptions) {
    this.root = options.root
  }

  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.prepare()
    }
    return this.initPromise
  }

  async read(
    ref: MailRef,
    uidValidity: number,
  ): Promise<CachedBody | null> {
    const raw = await readFile(this.bodyFile(ref), 'utf-8').catch(() => null)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as Partial<CachedBody>
      // schema 2：旧缓存可能漏掉 data-*-src 属性干扰下的 cid 图片，直接重拉。
      if (parsed.schema !== 2 || parsed.uidValidity !== uidValidity) return null
      if (typeof parsed.text !== 'string') return null
      return {
        schema: 2,
        uidValidity,
        text: parsed.text,
        ...(typeof parsed.html === 'string' ? { html: parsed.html } : {}),
        ...(Array.isArray(parsed.inlineImages)
          ? { inlineImages: parsed.inlineImages }
          : {}),
        ...(Array.isArray(parsed.inlineImagesPending)
          ? { inlineImagesPending: parsed.inlineImagesPending }
          : {}),
        ...(Array.isArray(parsed.inlineImagesSkipped)
          ? { inlineImagesSkipped: parsed.inlineImagesSkipped }
          : {}),
        textTruncated: parsed.textTruncated === true,
        htmlTruncated: parsed.htmlTruncated === true,
        ...(parsed.htmlOmitted === 'too_large' ||
        parsed.htmlOmitted === 'offline'
          ? { htmlOmitted: parsed.htmlOmitted }
          : {}),
        ...(parsed.inlineImagesOmitted === true
          ? { inlineImagesOmitted: true }
          : {}),
        fetchedAt:
          typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : Date.now(),
      }
    } catch {
      return null
    }
  }

  write(ref: MailRef, body: CachedBody): Promise<number> {
    return this.exclusive(ref.accountId, async () => {
      const folderDir = this.folderDir(ref.accountId, ref.folder)
      await this.ensureFolderMeta(folderDir, ref.folder)
      return this.writeJson(this.bodyFile(ref), body)
    })
  }

  remove(ref: MailRef): Promise<void> {
    return this.exclusive(ref.accountId, async () => {
      await unlink(this.bodyFile(ref)).catch(() => undefined)
    })
  }

  async removeMany(refs: MailRef[]): Promise<void> {
    const byAccount = new Map<string, MailRef[]>()
    for (const ref of dedupeRefs(refs)) {
      const list = byAccount.get(ref.accountId) ?? []
      list.push(ref)
      byAccount.set(ref.accountId, list)
    }
    for (const [accountId, items] of byAccount) {
      await this.exclusive(accountId, async () => {
        for (const ref of items) {
          await unlink(this.bodyFile(ref)).catch(() => undefined)
        }
      })
    }
  }

  removeFolder(accountId: string, folder: string): Promise<void> {
    return this.exclusive(accountId, async () => {
      await rm(this.folderDir(accountId, folder), {
        recursive: true,
        force: true,
      })
    })
  }

  removeAccount(accountId: string): Promise<void> {
    return this.exclusive(accountId, async () => {
      await rm(this.accountDir(accountId), { recursive: true, force: true })
    })
  }

  /**
   * 列出文件夹下实际存在的正文缓存 UID。
   * 目录不存在（缓存从未写入或已被整体删除）视为空；其他读取错误向上抛，
   * 避免把磁盘异常误判成“所有缓存都缺失”。
   */
  async listBodyUids(
    accountId: string,
    folder: string,
  ): Promise<number[]> {
    const bodies = join(this.folderDir(accountId, folder), 'bodies')
    const names = await readdir(bodies).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[]
      throw error
    })
    const uids: number[] = []
    for (const name of names) {
      // 写入使用 `<uid>.json.tmp` 临时名，只有完成 rename 的才是有效缓存。
      if (!name.endsWith('.json')) continue
      const uid = Number(name.slice(0, -'.json'.length))
      if (Number.isInteger(uid) && uid > 0) uids.push(uid)
    }
    return uids
  }

  /** 按账号目录统计占用；目录名由 accountDirName 生成，调用方据此匹配账号。 */
  async usage(): Promise<BodyCacheUsage[]> {
    const root = this.cacheRoot()
    const accounts = await readdir(root, { withFileTypes: true }).catch(
      () => [],
    )
    const result: BodyCacheUsage[] = []
    for (const account of accounts) {
      if (!account.isDirectory()) continue
      const foldersRoot = join(root, account.name, 'folders')
      const folders = await readdir(foldersRoot, {
        withFileTypes: true,
      }).catch(() => [])
      let bytes = 0
      let files = 0
      for (const folder of folders) {
        if (!folder.isDirectory()) continue
        const bodies = join(foldersRoot, folder.name, 'bodies')
        const names = await readdir(bodies).catch(() => [] as string[])
        for (const name of names) {
          if (!name.endsWith('.json')) continue
          const info = await stat(join(bodies, name)).catch(() => null)
          if (!info?.isFile()) continue
          bytes += info.size
          files += 1
        }
      }
      result.push({ dir: account.name, bytes, files })
    }
    return result
  }

  async size(): Promise<number> {
    const usage = await this.usage()
    return usage.reduce((total, item) => total + item.bytes, 0)
  }

  async clearAll(): Promise<void> {
    // 等所有账号的写队列排空，避免目录删除后又有写入落回缓存。
    await Promise.all([...this.queues.values()])
    await rm(this.cacheRoot(), { recursive: true, force: true })
    await mkdir(this.cacheRoot(), { recursive: true })
  }

  // ─── 内部 ──────────────────────────────────────────────────────

  private async prepare(): Promise<void> {
    await mkdir(this.cacheRoot(), { recursive: true })
    if (await hasLegacyIndex(this.cacheRoot())) {
      // P0 的 index.json 不是长期格式；连同旧正文缓存一起删除重建。
      await rm(this.cacheRoot(), { recursive: true, force: true })
      await mkdir(this.cacheRoot(), { recursive: true })
    }
  }

  private exclusive<T>(
    accountId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const previous = this.queues.get(accountId) ?? Promise.resolve()
    const next = previous.then(run, run)
    this.queues.set(
      accountId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    )
    return next
  }

  private cacheRoot(): string {
    return join(this.root, 'cache')
  }

  private accountDir(accountId: string): string {
    return join(this.cacheRoot(), accountDirName(accountId))
  }

  private folderDir(accountId: string, folder: string): string {
    return join(this.accountDir(accountId), 'folders', folderDirName(folder))
  }

  private bodyFile(ref: MailRef): string {
    return join(this.folderDir(ref.accountId, ref.folder), 'bodies', `${ref.uid}.json`)
  }

  private async ensureFolderMeta(
    folderDir: string,
    folder: string,
  ): Promise<void> {
    const file = join(folderDir, 'folder.json')
    const existing = await stat(file).catch(() => null)
    if (existing?.isFile()) return
    await this.writeJson(file, { version: 1, folder })
  }

  private async writeJson(file: string, value: unknown): Promise<number> {
    await mkdir(dirname(file), { recursive: true })
    const payload = JSON.stringify(value, null, 2)
    const temp = `${file}.${process.pid}.${Date.now()}.${Math.random()
      .toString(16)
      .slice(2)}.tmp`
    await writeFile(temp, payload, 'utf-8')
    await rename(temp, file)
    return Buffer.byteLength(payload)
  }

}

function dedupeRefs(refs: MailRef[]): MailRef[] {
  const seen = new Set<string>()
  const result: MailRef[] = []
  for (const ref of refs) {
    const key = `${ref.accountId}\u0000${ref.folder}\u0000${ref.uid}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(ref)
  }
  return result
}

/** 检测 P0 遗留的 index.json。 */
async function hasLegacyIndex(cacheRoot: string): Promise<boolean> {
  const accounts = await readdir(cacheRoot, { withFileTypes: true }).catch(
    () => [],
  )
  for (const account of accounts) {
    if (!account.isDirectory()) continue
    const foldersRoot = join(cacheRoot, account.name, 'folders')
    const folders = await readdir(foldersRoot, {
      withFileTypes: true,
    }).catch(() => [])
    for (const folder of folders) {
      if (!folder.isDirectory()) continue
      const info = await stat(join(foldersRoot, folder.name, 'index.json')).catch(
        () => null,
      )
      if (info?.isFile()) return true
    }
  }
  return false
}
