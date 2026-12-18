// ─── 正文缓存（schema 3 + 独立图片资源） ─────────────────────────────
//
// 目录布局：
//   cache/<accountId>/folders/<encodedFolder>/bodies/<uid>/body.json
//   cache/<accountId>/folders/<encodedFolder>/bodies/<uid>/resources/
//     inline-<sha256('inline:' + lower(contentId)>.bin + .json
//     remote-<sha256(url)>.bin + .json
// 正文 JSON 只保存 text/html 与内嵌图加载状态，不再内嵌 base64；内嵌图与
// 远程图一样独立落 .bin，由 .json meta 描述。运行时 read() 会把内嵌图
// 重新组装成 EmailInlineImage（带 dataUrl），对 transport/page/AI 透明。
//
// 兼容旧缓存：
//   - 旧 schema 2 的 bodies/<uid>.json 在 init() 中拆出内嵌图并改写为
//     schema 3，正文与同步标记保持不变。
//   - 旧 remote-images/<uid>/<hash>.* 迁移到新 resources/ 布局并保留 TTL。
//   - 首次启动检测到 P0 的 index.json 时删除整个 cache/，从 IMAP 重建。
//
// 远程图片支持单张 5 MB、单封 20 MB（与内嵌图共享）、全局配额 LRU 与
// TTL 过期清理；内嵌图生命周期跟随正文缓存，不参与远程图 TTL/LRU。

import { createHash } from 'node:crypto'
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  CachedBody,
  CachedRemoteImage,
  EmailInlineImage,
  RemoteImageCacheInput,
} from '../../shared/types'
import {
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_IMAGE_TOTAL_BYTES,
} from '../../shared/limits'
import { checkImage } from '../mime/image-check'
import { normalizeContentId } from '../mime/inline-image'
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
  /** 读取已缓存的远程图片；未命中、过期或文件损坏返回 null。 */
  readRemoteImage(
    ref: MailRef,
    uidValidity: number,
    url: string,
  ): Promise<CachedRemoteImage | null>
  /** 写入远程图片缓存；超过单封 20 MB 或校验失败返回 false。 */
  writeRemoteImage(
    ref: MailRef,
    uidValidity: number,
    image: RemoteImageCacheInput,
  ): Promise<boolean>
  /** 原子写，返回正文 JSON 字节数；内嵌图拆到 resources/*.bin。 */
  write(ref: MailRef, body: CachedBody): Promise<number>
  remove(ref: MailRef): Promise<void>
  removeMany(refs: MailRef[]): Promise<void>
  /**
   * 邮件移动/重排后迁移缓存目录：正文与图片资源原样保留，
   * 同时更新 body.json 与资源 meta 中的 uidValidity。
   */
  move(fromRef: MailRef, toRef: MailRef, uidValidity: number): Promise<void>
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
  /** 远程图片缓存全局配额（字节）；默认 500 MB，超出按 LRU 淘汰。 */
  remoteQuotaBytes?: number
  /** 远程图片缓存保留时间；默认 30 天。 */
  remoteTtlMs?: number
  /** 便于测试的时钟；默认 Date.now。 */
  now?: () => number
}

export const DEFAULT_REMOTE_IMAGE_QUOTA_BYTES = 500 * 1024 * 1024
export const DEFAULT_REMOTE_IMAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** 孤立临时文件/半写入文件的清理宽限，避免和并发写入抢文件。 */
const ORPHAN_GRACE_MS = 60_000
const BODY_SCHEMA = 3
const RESOURCE_META_SCHEMA = 1
const LEGACY_REMOTE_META_SCHEMA = 1
const RESOURCE_FILE_PATTERN = /^(inline|remote)-([0-9a-f]{64})\.(json|bin)$/
const LEGACY_REMOTE_FILE_PATTERN = /^([0-9a-f]{64})\.(json|bin)$/
const LEGACY_BODY_FILE_PATTERN = /^(\d+)\.json$/

type ParsedCachedBody = Omit<Partial<CachedBody>, 'schema'> & {
  schema?: unknown
}

type ResourceImageKind = 'inline' | 'remote'

interface ResourceImageMeta {
  schema: 1
  kind: ResourceImageKind
  uidValidity: number
  /** inline 为规范化后的 contentId（保留大小写），remote 为原始 URL。 */
  key: string
  contentType: string
  size: number
  fetchedAt: number
  alt?: string
}

interface LegacyRemoteImageMeta {
  schema: 1
  uidValidity: number
  url: string
  contentType: string
  size: number
  fetchedAt: number
}

interface ResourceCacheEntry {
  metaPath: string
  binPath: string
  size: number
  mtimeMs: number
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

/** 内嵌图资源键：与 message_resources.resource_key 保持一致。 */
export function inlineImageResourceKey(contentId: string): string {
  return `inline:${normalizeContentId(contentId).toLowerCase()}`
}

function inlineResourceHash(contentId: string): string {
  return createHash('sha256')
    .update(`inline:${normalizeContentId(contentId).toLowerCase()}`)
    .digest('hex')
}

function remoteResourceHash(url: string): string {
  return createHash('sha256').update(url).digest('hex')
}

function inlineResourceBaseName(contentId: string): string {
  return `inline-${inlineResourceHash(contentId)}`
}

function remoteResourceBaseName(url: string): string {
  return `remote-${remoteResourceHash(url)}`
}

/** 相对 dataDir 的内嵌图缓存路径；供 message_resources.cache_path 使用。 */
export function inlineImageCacheRelativePath(
  ref: MailRef,
  contentId: string,
): string {
  return join(
    'cache',
    accountDirName(ref.accountId),
    'folders',
    folderDirName(ref.folder),
    'bodies',
    String(ref.uid),
    'resources',
    `${inlineResourceBaseName(contentId)}.bin`,
  )
}

/** 相对 dataDir 的远程图缓存路径；供 message_resources.cache_path 使用。 */
export function remoteImageCacheRelativePath(
  ref: MailRef,
  url: string,
): string {
  return join(
    'cache',
    accountDirName(ref.accountId),
    'folders',
    folderDirName(ref.folder),
    'bodies',
    String(ref.uid),
    'resources',
    `${remoteResourceBaseName(url)}.bin`,
  )
}

export class BodyCache implements BodyCacheLike {
  private readonly root: string
  private readonly queues = new Map<string, Promise<unknown>>()
  private remoteQueue: Promise<unknown> = Promise.resolve()
  private readonly remoteQuotaBytes: number
  private readonly remoteTtlMs: number
  private readonly now: () => number
  private initPromise: Promise<void> | null = null

  constructor(options: BodyCacheOptions) {
    this.root = options.root
    this.remoteQuotaBytes =
      options.remoteQuotaBytes !== undefined &&
      Number.isFinite(options.remoteQuotaBytes) &&
      options.remoteQuotaBytes >= 0
        ? options.remoteQuotaBytes
        : DEFAULT_REMOTE_IMAGE_QUOTA_BYTES
    this.remoteTtlMs =
      options.remoteTtlMs !== undefined &&
      Number.isFinite(options.remoteTtlMs) &&
      options.remoteTtlMs > 0
        ? options.remoteTtlMs
        : DEFAULT_REMOTE_IMAGE_TTL_MS
    this.now = options.now ?? Date.now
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
      const parsed = JSON.parse(raw) as ParsedCachedBody
      if (parsed.schema !== BODY_SCHEMA || parsed.uidValidity !== uidValidity) {
        return null
      }
      if (typeof parsed.text !== 'string') return null
      const inlineImages = await this.readInlineImages(ref, uidValidity)
      return {
        schema: BODY_SCHEMA,
        uidValidity,
        text: parsed.text,
        ...(typeof parsed.html === 'string' ? { html: parsed.html } : {}),
        ...(inlineImages.length > 0 ? { inlineImages } : {}),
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

  readRemoteImage(
    ref: MailRef,
    uidValidity: number,
    url: string,
  ): Promise<CachedRemoteImage | null> {
    if (typeof url !== 'string' || !url) return Promise.resolve(null)
    return this.remoteExclusive(() =>
      this.readRemoteImageOnce(ref, uidValidity, url),
    ).catch(() => null)
  }

  async writeRemoteImage(
    ref: MailRef,
    uidValidity: number,
    image: RemoteImageCacheInput,
  ): Promise<boolean> {
    const decoded = decodeRemoteImageInput(image)
    if (!decoded || decoded.bytes.length > this.remoteQuotaBytes) return false
    try {
      return await this.exclusive(ref.accountId, () =>
        this.remoteExclusive(async () => {
          const dir = this.resourcesDir(ref)
          let total = 0
          const names = await readdir(dir).catch(() => [] as string[])
          const targetName = remoteResourceBaseName(decoded.url)
          for (const name of names) {
            if (!name.endsWith('.json')) continue
            if (name === `${targetName}.json`) continue
            const meta = await readResourceMeta(join(dir, name))
            if (!meta || meta.uidValidity !== uidValidity) continue
            // 单封 20 MB 预算由内嵌图与远程图共享。
            if (meta.kind === 'inline' || meta.kind === 'remote') {
              total += meta.size
            }
          }
          if (total + decoded.bytes.length > MAX_INLINE_IMAGE_TOTAL_BYTES) {
            return false
          }
          const folderDir = this.folderDir(ref.accountId, ref.folder)
          await this.ensureFolderMeta(folderDir, ref.folder)
          await mkdir(dir, { recursive: true })
          const base = remoteResourceBaseName(decoded.url)
          const binPath = join(dir, `${base}.bin`)
          const metaPath = join(dir, `${base}.json`)
          await this.writeBytes(binPath, decoded.bytes)
          const fetchedAt = this.now()
          const meta: ResourceImageMeta = {
            schema: RESOURCE_META_SCHEMA,
            kind: 'remote',
            uidValidity,
            key: decoded.url,
            contentType: decoded.contentType,
            size: decoded.bytes.length,
            fetchedAt,
          }
          await this.writeJson(metaPath, meta)
          const stamp = new Date(fetchedAt)
          await utimes(metaPath, stamp, stamp).catch(() => undefined)
          await this.doPruneResources().catch(() => undefined)
          return true
        }),
      )
    } catch {
      return false
    }
  }

  write(ref: MailRef, body: CachedBody): Promise<number> {
    return this.exclusive(ref.accountId, async () => {
      const folderDir = this.folderDir(ref.accountId, ref.folder)
      await this.ensureFolderMeta(folderDir, ref.folder)
      return this.writeBodyInternal(ref, body)
    })
  }

  remove(ref: MailRef): Promise<void> {
    return this.exclusive(ref.accountId, async () => {
      await this.removeRefFiles(ref)
    })
  }

  move(
    fromRef: MailRef,
    toRef: MailRef,
    uidValidity: number,
  ): Promise<void> {
    return this.exclusive(fromRef.accountId, async () => {
      if (
        fromRef.accountId !== toRef.accountId ||
        (fromRef.folder === toRef.folder && fromRef.uid === toRef.uid)
      ) {
        return
      }
      const fromDir = this.uidDir(fromRef)
      const info = await stat(fromDir).catch(() => null)
      if (!info?.isDirectory()) return
      const toDir = this.uidDir(toRef)
      const folderDir = this.folderDir(toRef.accountId, toRef.folder)
      await this.ensureFolderMeta(folderDir, toRef.folder)
      await mkdir(dirname(toDir), { recursive: true })
      // 目标 UID 可能残留旧缓存，迁移以源副本为准。
      await rm(toDir, { recursive: true, force: true })
      await rename(fromDir, toDir)
      await rewriteUidValidity(join(toDir, 'body.json'), uidValidity)
      const resourcesDir = join(toDir, 'resources')
      const names = await readdir(resourcesDir).catch(() => [] as string[])
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        await rewriteUidValidity(join(resourcesDir, name), uidValidity)
      }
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
          await this.removeRefFiles(ref)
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
    const entries = await readdir(bodies, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      },
    )
    const uids: number[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const uid = Number(entry.name)
      if (!Number.isInteger(uid) || uid <= 0) continue
      const body = await stat(join(bodies, entry.name, 'body.json')).catch(
        () => null,
      )
      if (body?.isFile()) uids.push(uid)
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
        const entries = await readdir(bodies, {
          withFileTypes: true,
        }).catch(() => [])
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          const bodyInfo = await stat(
            join(bodies, entry.name, 'body.json'),
          ).catch(() => null)
          if (bodyInfo?.isFile()) {
            bytes += bodyInfo.size
            files += 1
          }
          const resourcesDir = join(bodies, entry.name, 'resources')
          const resourceNames = await readdir(resourcesDir).catch(
            () => [] as string[],
          )
          for (const name of resourceNames) {
            const info = await stat(join(resourcesDir, name)).catch(() => null)
            if (info?.isFile()) bytes += info.size
          }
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
    await this.remoteExclusive(async () => {
      await rm(this.cacheRoot(), { recursive: true, force: true })
      await mkdir(this.cacheRoot(), { recursive: true })
    })
  }

  // ─── 内部 ──────────────────────────────────────────────────────

  private async prepare(): Promise<void> {
    await mkdir(this.cacheRoot(), { recursive: true })
    if (await hasLegacyIndex(this.cacheRoot())) {
      // P0 的 index.json 不是长期格式；连同旧正文缓存一起删除重建。
      await rm(this.cacheRoot(), { recursive: true, force: true })
      await mkdir(this.cacheRoot(), { recursive: true })
    }
    await this.migrateLegacyLayout().catch(() => undefined)
    await this.remoteExclusive(() => this.doPruneResources()).catch(
      () => undefined,
    )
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

  private remoteExclusive<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.remoteQueue
    const next = previous.then(run, run)
    this.remoteQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async removeRefFiles(ref: MailRef): Promise<void> {
    await rm(this.uidDir(ref), { recursive: true, force: true })
    // 清理旧布局残留，避免迁移前/失败时留下孤儿文件。
    await unlink(this.legacyBodyFile(ref)).catch(() => undefined)
    await rm(this.legacyRemoteDir(ref), { recursive: true, force: true })
  }

  /** 将运行时 CachedBody 拆成正文 JSON + 独立内嵌图 .bin + meta。 */
  private async writeBodyInternal(
    ref: MailRef,
    body: CachedBody,
  ): Promise<number> {
    const resourcesDir = this.resourcesDir(ref)
    await this.writeInlineResources(
      resourcesDir,
      body.uidValidity,
      body.inlineImages ?? [],
    )
    const stored: Record<string, unknown> = {
      schema: BODY_SCHEMA,
      uidValidity: body.uidValidity,
      text: body.text,
      ...(typeof body.html === 'string' ? { html: body.html } : {}),
      ...(Array.isArray(body.inlineImagesPending)
        ? { inlineImagesPending: body.inlineImagesPending }
        : {}),
      ...(Array.isArray(body.inlineImagesSkipped)
        ? { inlineImagesSkipped: body.inlineImagesSkipped }
        : {}),
      textTruncated: body.textTruncated === true,
      htmlTruncated: body.htmlTruncated === true,
      ...(body.htmlOmitted === 'too_large' || body.htmlOmitted === 'offline'
        ? { htmlOmitted: body.htmlOmitted }
        : {}),
      ...(body.inlineImagesOmitted === true
        ? { inlineImagesOmitted: true }
        : {}),
      fetchedAt:
        typeof body.fetchedAt === 'number' ? body.fetchedAt : this.now(),
    }
    return this.writeJson(this.bodyFile(ref), stored)
  }

  private async writeInlineResources(
    resourcesDir: string,
    uidValidity: number,
    images: EmailInlineImage[],
  ): Promise<Set<string>> {
    const kept = new Set<string>()
    if (images.length > 0) {
      await mkdir(resourcesDir, { recursive: true })
    }
    // 单封 20 MB 预算由内嵌图与远程图共享：已缓存的远程图先占额度。
    let total = 0
    const existingNames = await readdir(resourcesDir).catch(
      () => [] as string[],
    )
    for (const name of existingNames) {
      if (!/^remote-[0-9a-f]{64}\.json$/.test(name)) continue
      const meta = await readResourceMeta(join(resourcesDir, name))
      if (!meta || meta.kind !== 'remote' || meta.uidValidity !== uidValidity) {
        continue
      }
      total += meta.size
    }
    const seen = new Set<string>()
    for (const image of images) {
      if (!image || typeof image !== 'object') continue
      const decoded = decodeInlineImage(image)
      if (!decoded) continue
      if (total + decoded.bytes.length > MAX_INLINE_IMAGE_TOTAL_BYTES) continue
      const keyLower = normalizeContentId(decoded.contentId).toLowerCase()
      if (!keyLower || seen.has(keyLower)) continue
      seen.add(keyLower)
      const base = inlineResourceBaseName(decoded.contentId)
      const baseName = `${base}.bin`
      kept.add(baseName)
      const binPath = join(resourcesDir, `${base}.bin`)
      const metaPath = join(resourcesDir, `${base}.json`)
      const existing = await readResourceMeta(metaPath)
      const binInfo = await stat(binPath).catch(() => null)
      const reusable =
        existing !== null &&
        existing.kind === 'inline' &&
        existing.uidValidity === uidValidity &&
        existing.key.toLowerCase() === decoded.contentId.toLowerCase() &&
        existing.contentType === decoded.contentType &&
        existing.size === decoded.bytes.length &&
        binInfo?.isFile() === true &&
        binInfo.size === decoded.bytes.length
      if (!reusable) {
        await this.writeBytes(binPath, decoded.bytes)
        const meta: ResourceImageMeta = {
          schema: RESOURCE_META_SCHEMA,
          kind: 'inline',
          uidValidity,
          key: decoded.contentId,
          contentType: decoded.contentType,
          size: decoded.bytes.length,
          fetchedAt: this.now(),
          ...(decoded.alt ? { alt: decoded.alt } : {}),
        }
        await this.writeJson(metaPath, meta)
      }
      total += decoded.bytes.length
    }
    // 清理不再属于当前正文的内嵌图配对文件。
    const names = await readdir(resourcesDir).catch(() => [] as string[])
    for (const name of names) {
      const match = /^(inline-[0-9a-f]{64})\.(json|bin)$/.exec(name)
      if (!match) continue
      const baseBin = `${match[1]}.bin`
      if (kept.has(baseBin)) continue
      const full = join(resourcesDir, name)
      // 保留宽限不足以影响正确性：这里只清理确定不属于当前正文的配对；
      // 若配对文件正在写入（另一资源类型），不会被 inline 前缀命中。
      await unlink(full).catch(() => undefined)
    }
    await rmdir(resourcesDir).catch(() => undefined)
    return kept
  }

  private async readInlineImages(
    ref: MailRef,
    uidValidity: number,
  ): Promise<EmailInlineImage[]> {
    const dir = this.resourcesDir(ref)
    const names = await readdir(dir).catch(() => [] as string[])
    const images: EmailInlineImage[] = []
    for (const name of names) {
      const match = /^(inline-[0-9a-f]{64})\.json$/.exec(name)
      if (!match) continue
      const metaPath = join(dir, name)
      const binPath = join(dir, `${match[1]}.bin`)
      const meta = await readResourceMeta(metaPath)
      if (
        !meta ||
        meta.kind !== 'inline' ||
        meta.uidValidity !== uidValidity ||
        !normalizeContentId(meta.key)
      ) {
        await removePair(metaPath, binPath)
        continue
      }
      const bytes = await readFile(binPath).catch(() => null)
      if (!bytes || bytes.length !== meta.size) {
        await removePair(metaPath, binPath)
        continue
      }
      const checked = checkImage(bytes, meta.contentType)
      if (checked.type !== 'ok') {
        await removePair(metaPath, binPath)
        continue
      }
      const image: EmailInlineImage = {
        contentId: normalizeContentId(meta.key),
        contentType: checked.contentType,
        size: bytes.length,
        ...(meta.alt ? { alt: meta.alt } : {}),
        dataUrl: `data:${checked.contentType};base64,${bytes.toString('base64')}`,
      }
      images.push(image)
    }
    images.sort((left, right) =>
      left.contentId.localeCompare(right.contentId),
    )
    return images
  }

  private async readRemoteImageOnce(
    ref: MailRef,
    uidValidity: number,
    url: string,
  ): Promise<CachedRemoteImage | null> {
    const dir = this.resourcesDir(ref)
    const base = remoteResourceBaseName(url)
    const metaPath = join(dir, `${base}.json`)
    const binPath = join(dir, `${base}.bin`)
    const raw = await readFile(metaPath, 'utf-8').catch(() => null)
    if (raw === null) return null
    const meta = parseResourceMeta(raw)
    if (
      !meta ||
      meta.kind !== 'remote' ||
      meta.uidValidity !== uidValidity ||
      meta.key !== url
    ) {
      await removePair(metaPath, binPath)
      return null
    }
    const metaInfo = await stat(metaPath).catch(() => null)
    if (!metaInfo?.isFile()) return null
    if (this.now() - metaInfo.mtimeMs > this.remoteTtlMs) {
      await removePair(metaPath, binPath)
      return null
    }
    const bytes = await readFile(binPath).catch(() => null)
    if (!bytes || bytes.length !== meta.size) {
      await removePair(metaPath, binPath)
      return null
    }
    const checked = checkImage(bytes, meta.contentType)
    if (checked.type !== 'ok') {
      await removePair(metaPath, binPath)
      return null
    }
    const stamp = new Date(this.now())
    await utimes(metaPath, stamp, stamp).catch(() => undefined)
    return {
      url,
      contentType: checked.contentType,
      size: bytes.length,
      dataUrl: `data:${checked.contentType};base64,${bytes.toString('base64')}`,
      fetchedAt: meta.fetchedAt,
    }
  }

  /** 扫描全部账号的资源缓存：清理损坏/过期条目，远程图超全局配额按 LRU 淘汰。 */
  private async doPruneResources(): Promise<void> {
    const now = this.now()
    const accounts = await readdir(this.cacheRoot(), {
      withFileTypes: true,
    }).catch(() => [])
    const entries: ResourceCacheEntry[] = []
    for (const account of accounts) {
      if (!account.isDirectory()) continue
      const foldersRoot = join(this.cacheRoot(), account.name, 'folders')
      const folders = await readdir(foldersRoot, {
        withFileTypes: true,
      }).catch(() => [])
      for (const folder of folders) {
        if (!folder.isDirectory()) continue
        const bodies = join(foldersRoot, folder.name, 'bodies')
        const uidDirs = await readdir(bodies, {
          withFileTypes: true,
        }).catch(() => [])
        for (const uidDir of uidDirs) {
          if (!uidDir.isDirectory()) continue
          const dir = join(bodies, uidDir.name, 'resources')
          const names = await readdir(dir).catch(() => [] as string[])
          const pairs = new Map<
            string,
            { kind?: ResourceImageKind; json?: string; bin?: string }
          >()
          for (const name of names) {
            const match = RESOURCE_FILE_PATTERN.exec(name)
            if (!match?.[1] || !match[2] || !match[3]) continue
            const pairKey = `${match[1]}-${match[2]}`
            const pair = pairs.get(pairKey) ?? {
              kind: match[1] as ResourceImageKind,
            }
            if (match[3] === 'json') pair.json = join(dir, name)
            else pair.bin = join(dir, name)
            pairs.set(pairKey, pair)
          }
          for (const pair of pairs.values()) {
            if (!pair.json || !pair.bin) {
              // 写入顺序是先 bin 后 meta；落单文件留出宽限再清理。
              for (const path of [pair.json, pair.bin]) {
                if (!path) continue
                const info = await stat(path).catch(() => null)
                if (!info?.isFile()) continue
                if (now - info.mtimeMs < ORPHAN_GRACE_MS) continue
                await unlink(path).catch(() => undefined)
              }
              continue
            }
            const meta = await readResourceMeta(pair.json)
            const metaInfo = await stat(pair.json).catch(() => null)
            const binInfo = await stat(pair.bin).catch(() => null)
            if (
              !meta ||
              meta.kind !== pair.kind ||
              !metaInfo?.isFile() ||
              !binInfo?.isFile() ||
              binInfo.size !== meta.size ||
              binInfo.size > MAX_INLINE_IMAGE_BYTES
            ) {
              await removePair(pair.json, pair.bin)
              continue
            }
            if (meta.kind === 'remote') {
              if (now - metaInfo.mtimeMs > this.remoteTtlMs) {
                await removePair(pair.json, pair.bin)
                continue
              }
              entries.push({
                metaPath: pair.json,
                binPath: pair.bin,
                size: binInfo.size,
                mtimeMs: metaInfo.mtimeMs,
              })
            }
          }
        }
      }
    }
    let total = entries.reduce((sum, entry) => sum + entry.size, 0)
    if (total <= this.remoteQuotaBytes) return
    entries.sort(
      (a, b) =>
        a.mtimeMs - b.mtimeMs || a.metaPath.localeCompare(b.metaPath),
    )
    for (const entry of entries) {
      if (total <= this.remoteQuotaBytes) break
      await unlink(entry.metaPath).catch(() => undefined)
      await unlink(entry.binPath).catch(() => undefined)
      total -= entry.size
      await rmdir(dirname(entry.metaPath)).catch(() => undefined)
    }
  }

  // ─── 旧缓存迁移 ────────────────────────────────────────────────

  private async migrateLegacyLayout(): Promise<void> {
    const accounts = await readdir(this.cacheRoot(), {
      withFileTypes: true,
    }).catch(() => [])
    for (const account of accounts) {
      if (!account.isDirectory()) continue
      const foldersRoot = join(this.cacheRoot(), account.name, 'folders')
      const folders = await readdir(foldersRoot, {
        withFileTypes: true,
      }).catch(() => [])
      for (const folderEntry of folders) {
        if (!folderEntry.isDirectory()) continue
        const folderPath = join(foldersRoot, folderEntry.name)
        try {
          const folder = await readFolderName(folderPath, folderEntry.name)
          const refFor = (uid: number): MailRef => ({
            accountId: account.name,
            folder,
            uid,
          })
          const bodies = join(folderPath, 'bodies')
          const bodyEntries = await readdir(bodies).catch(() => [] as string[])
          for (const name of bodyEntries) {
            const match = LEGACY_BODY_FILE_PATTERN.exec(name)
            if (!match?.[1]) continue
            const uid = Number(match[1])
            if (!Number.isInteger(uid) || uid <= 0) continue
            const legacyPath = join(bodies, name)
            const info = await stat(legacyPath).catch(() => null)
            if (!info?.isFile()) continue
            await this.migrateLegacyBodyFile(refFor(uid), legacyPath)
          }
          const legacyRemoteRoot = join(folderPath, 'remote-images')
          const remoteEntries = await readdir(legacyRemoteRoot, {
            withFileTypes: true,
          }).catch(() => [])
          for (const uidEntry of remoteEntries) {
            if (!uidEntry.isDirectory()) continue
            const uid = Number(uidEntry.name)
            if (!Number.isInteger(uid) || uid <= 0) continue
            const legacyDir = join(legacyRemoteRoot, uidEntry.name)
            await this.migrateLegacyRemoteDir(refFor(uid), legacyDir)
            await rmdir(legacyDir).catch(() => undefined)
          }
          await rmdir(legacyRemoteRoot).catch(() => undefined)
        } catch {
          // 单个目录迁移失败保留旧文件，下次启动重试，不阻塞插件启动。
        }
      }
    }
  }

  private async migrateLegacyBodyFile(
    ref: MailRef,
    legacyPath: string,
  ): Promise<void> {
    const raw = await readFile(legacyPath, 'utf-8').catch(() => null)
    if (raw === null) return
    let parsed: ParsedCachedBody
    try {
      parsed = JSON.parse(raw) as ParsedCachedBody
    } catch {
      await unlink(legacyPath).catch(() => undefined)
      return
    }
    if (
      parsed.schema !== 2 ||
      typeof parsed.uidValidity !== 'number' ||
      !Number.isFinite(parsed.uidValidity) ||
      typeof parsed.text !== 'string'
    ) {
      await unlink(legacyPath).catch(() => undefined)
      return
    }
    const inlineImages: EmailInlineImage[] = []
    let total = 0
    if (Array.isArray(parsed.inlineImages)) {
      for (const item of parsed.inlineImages) {
        const decoded = decodeInlineImage(item)
        if (!decoded) continue
        if (total + decoded.bytes.length > MAX_INLINE_IMAGE_TOTAL_BYTES) continue
        total += decoded.bytes.length
        inlineImages.push({
          contentId: decoded.contentId,
          contentType: decoded.contentType,
          size: decoded.bytes.length,
          ...(decoded.alt ? { alt: decoded.alt } : {}),
          dataUrl: `data:${decoded.contentType};base64,${decoded.bytes.toString('base64')}`,
        })
      }
    }
    // 新布局已存在有效正文时保留它，只清掉残留旧文件，避免旧内容覆盖新缓存。
    const newBodyInfo = await stat(this.bodyFile(ref)).catch(() => null)
    if (newBodyInfo?.isFile()) {
      await unlink(legacyPath).catch(() => undefined)
      return
    }
    const body: CachedBody = {
      schema: BODY_SCHEMA,
      uidValidity: parsed.uidValidity,
      text: parsed.text,
      ...(typeof parsed.html === 'string' ? { html: parsed.html } : {}),
      ...(inlineImages.length > 0 ? { inlineImages } : {}),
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
        typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : this.now(),
    }
    try {
      const folderDir = this.folderDir(ref.accountId, ref.folder)
      await this.ensureFolderMeta(folderDir, ref.folder)
      await this.writeBodyInternal(ref, body)
      await unlink(legacyPath).catch(() => undefined)
    } catch {
      // 写入失败保留旧文件，下次启动继续尝试；正文同步对账会兜底。
    }
  }

  private async migrateLegacyRemoteDir(
    ref: MailRef,
    legacyDir: string,
  ): Promise<void> {
    const names = await readdir(legacyDir).catch(() => [] as string[])
    for (const name of names) {
      try {
        await this.migrateLegacyRemoteFile(ref, legacyDir, name)
      } catch {
        // 单张迁移写入失败保留旧配对文件，下次启动重试。
      }
    }
  }

  private async migrateLegacyRemoteFile(
    ref: MailRef,
    legacyDir: string,
    name: string,
  ): Promise<void> {
    const match = LEGACY_REMOTE_FILE_PATTERN.exec(name)
    if (!match?.[1] || !match[2] || match[2] !== 'json') return
    const metaPath = join(legacyDir, `${match[1]}.json`)
    const binPath = join(legacyDir, `${match[1]}.bin`)
    const meta = await readLegacyRemoteMeta(metaPath)
    if (!meta) {
      await removePair(metaPath, binPath)
      return
    }
    const metaInfo = await stat(metaPath).catch(() => null)
    const bytes = await readFile(binPath).catch(() => null)
    const valid =
      metaInfo?.isFile() === true &&
      bytes !== null &&
      bytes.length === meta.size &&
      bytes.length <= MAX_INLINE_IMAGE_BYTES &&
      checkImage(bytes, meta.contentType).type === 'ok'
    if (!valid) {
      await removePair(metaPath, binPath)
      return
    }
    // 过期的旧远程图直接丢弃。
    if (this.now() - metaInfo.mtimeMs > this.remoteTtlMs) {
      await removePair(metaPath, binPath)
      return
    }
    const resourcesDir = this.resourcesDir(ref)
    await mkdir(resourcesDir, { recursive: true })
    const base = remoteResourceBaseName(meta.url)
    const newMetaPath = join(resourcesDir, `${base}.json`)
    const newBinPath = join(resourcesDir, `${base}.bin`)
    const existing = await readResourceMeta(newMetaPath)
    const existingBytes = await readFile(newBinPath).catch(() => null)
    const already =
      existing?.kind === 'remote' &&
      existing.key === meta.url &&
      existingBytes !== null &&
      existingBytes.length === existing.size &&
      checkImage(existingBytes, existing.contentType).type === 'ok'
    if (!already) {
      await this.writeBytes(newBinPath, bytes)
      const newMeta: ResourceImageMeta = {
        schema: RESOURCE_META_SCHEMA,
        kind: 'remote',
        uidValidity: meta.uidValidity,
        key: meta.url,
        contentType: meta.contentType,
        size: meta.size,
        fetchedAt: meta.fetchedAt,
      }
      await this.writeJson(newMetaPath, newMeta)
      // 保留旧 mtime 以延续 TTL 与 LRU 顺序。
      const stamp = new Date(metaInfo.mtimeMs)
      await utimes(newMetaPath, stamp, stamp).catch(() => undefined)
    }
    await removePair(metaPath, binPath)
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

  private uidDir(ref: MailRef): string {
    return join(this.folderDir(ref.accountId, ref.folder), 'bodies', String(ref.uid))
  }

  private bodyFile(ref: MailRef): string {
    return join(this.uidDir(ref), 'body.json')
  }

  private resourcesDir(ref: MailRef): string {
    return join(this.uidDir(ref), 'resources')
  }

  private legacyBodyFile(ref: MailRef): string {
    return join(
      this.folderDir(ref.accountId, ref.folder),
      'bodies',
      `${ref.uid}.json`,
    )
  }

  private legacyRemoteDir(ref: MailRef): string {
    return join(
      this.folderDir(ref.accountId, ref.folder),
      'remote-images',
      String(ref.uid),
    )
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

  private async writeBytes(file: string, bytes: Buffer): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${Date.now()}.${Math.random()
      .toString(16)
      .slice(2)}.tmp`
    await writeFile(temp, bytes, { mode: 0o600 })
    await rename(temp, file)
  }
}

function parseResourceMeta(raw: string): ResourceImageMeta | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ResourceImageMeta>
    if (
      parsed.schema !== RESOURCE_META_SCHEMA ||
      (parsed.kind !== 'inline' && parsed.kind !== 'remote') ||
      typeof parsed.uidValidity !== 'number' ||
      !Number.isFinite(parsed.uidValidity) ||
      typeof parsed.key !== 'string' ||
      !parsed.key ||
      typeof parsed.contentType !== 'string' ||
      !parsed.contentType ||
      typeof parsed.size !== 'number' ||
      !Number.isInteger(parsed.size) ||
      parsed.size <= 0 ||
      parsed.size > MAX_INLINE_IMAGE_BYTES ||
      typeof parsed.fetchedAt !== 'number' ||
      !Number.isFinite(parsed.fetchedAt)
    ) {
      return null
    }
    return {
      schema: RESOURCE_META_SCHEMA,
      kind: parsed.kind,
      uidValidity: parsed.uidValidity,
      key: parsed.key,
      contentType: parsed.contentType,
      size: parsed.size,
      fetchedAt: parsed.fetchedAt,
      ...(typeof parsed.alt === 'string' && parsed.alt
        ? { alt: parsed.alt }
        : {}),
    }
  } catch {
    return null
  }
}

async function readResourceMeta(
  path: string,
): Promise<ResourceImageMeta | null> {
  const raw = await readFile(path, 'utf-8').catch(() => null)
  return raw === null ? null : parseResourceMeta(raw)
}

function parseLegacyRemoteMeta(raw: string): LegacyRemoteImageMeta | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LegacyRemoteImageMeta>
    if (
      parsed.schema !== LEGACY_REMOTE_META_SCHEMA ||
      typeof parsed.uidValidity !== 'number' ||
      !Number.isFinite(parsed.uidValidity) ||
      typeof parsed.url !== 'string' ||
      !parsed.url ||
      typeof parsed.contentType !== 'string' ||
      !parsed.contentType ||
      typeof parsed.size !== 'number' ||
      !Number.isInteger(parsed.size) ||
      parsed.size <= 0 ||
      parsed.size > MAX_INLINE_IMAGE_BYTES ||
      typeof parsed.fetchedAt !== 'number' ||
      !Number.isFinite(parsed.fetchedAt)
    ) {
      return null
    }
    return {
      schema: LEGACY_REMOTE_META_SCHEMA,
      uidValidity: parsed.uidValidity,
      url: parsed.url,
      contentType: parsed.contentType,
      size: parsed.size,
      fetchedAt: parsed.fetchedAt,
    }
  } catch {
    return null
  }
}

async function readLegacyRemoteMeta(
  path: string,
): Promise<LegacyRemoteImageMeta | null> {
  const raw = await readFile(path, 'utf-8').catch(() => null)
  return raw === null ? null : parseLegacyRemoteMeta(raw)
}

async function removePair(metaPath: string, binPath: string): Promise<void> {
  await unlink(metaPath).catch(() => undefined)
  await unlink(binPath).catch(() => undefined)
}

/** 改写缓存 JSON 中的 uidValidity，并保留原 mtime（远程图 TTL 依赖它）。 */
async function rewriteUidValidity(
  file: string,
  uidValidity: number,
): Promise<void> {
  const info = await stat(file).catch(() => null)
  if (!info?.isFile()) return
  const raw = await readFile(file, 'utf-8').catch(() => null)
  if (raw === null) return
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const record = parsed as Record<string, unknown>
  if (record['uidValidity'] === uidValidity) return
  record['uidValidity'] = uidValidity
  const payload = JSON.stringify(record, null, 2)
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`
  try {
    await writeFile(temp, payload, 'utf-8')
    await rename(temp, file)
    await utimes(file, info.atime, info.mtime).catch(() => undefined)
  } catch {
    await unlink(temp).catch(() => undefined)
  }
}

function decodeRemoteImageInput(
  image: RemoteImageCacheInput,
): { url: string; contentType: string; bytes: Buffer } | null {
  if (!image || typeof image !== 'object') return null
  const url = typeof image.url === 'string' ? image.url.trim() : ''
  if (!url || url.length > 2048 || !/^https?:\/\//i.test(url)) return null
  const dataUrl = typeof image.dataUrl === 'string' ? image.dataUrl : ''
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(dataUrl)
  if (!match?.[1] || !match[2]) return null
  const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
  if (bytes.length === 0 || bytes.length > MAX_INLINE_IMAGE_BYTES) return null
  const declared =
    typeof image.contentType === 'string' && image.contentType.trim()
      ? image.contentType.trim()
      : match[1]
  const checked = checkImage(bytes, declared)
  if (checked.type !== 'ok') return null
  return { url, contentType: checked.contentType, bytes }
}

function decodeInlineImage(
  image: Partial<EmailInlineImage> | null | undefined,
): {
  contentId: string
  contentType: string
  alt?: string
  bytes: Buffer
} | null {
  if (!image || typeof image !== 'object') return null
  const contentId = normalizeContentId(
    typeof image.contentId === 'string' ? image.contentId : '',
  )
  if (!contentId) return null
  const dataUrl = typeof image.dataUrl === 'string' ? image.dataUrl : ''
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(dataUrl)
  if (!match?.[1] || !match[2]) return null
  const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
  if (bytes.length === 0 || bytes.length > MAX_INLINE_IMAGE_BYTES) return null
  const declared =
    typeof image.contentType === 'string' && image.contentType.trim()
      ? image.contentType.trim()
      : match[1]
  const checked = checkImage(bytes, declared)
  if (checked.type !== 'ok') return null
  return {
    contentId,
    contentType: checked.contentType,
    ...(typeof image.alt === 'string' && image.alt ? { alt: image.alt } : {}),
    bytes,
  }
}

async function readFolderName(
  folderPath: string,
  dirName: string,
): Promise<string> {
  const raw = await readFile(join(folderPath, 'folder.json'), 'utf-8').catch(
    () => null,
  )
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { folder?: unknown }
      if (typeof parsed.folder === 'string' && parsed.folder) {
        return parsed.folder
      }
    } catch {
      // 落到目录名还原。
    }
  }
  try {
    return decodeURIComponent(dirName)
  } catch {
    return dirName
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
