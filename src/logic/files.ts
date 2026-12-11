// ─── 插件文件 token ─────────────────────────────────────────────────
//
// 页面永远拿不到绝对路径。写信附件、转发导出、内嵌图与草稿附件统一用
// 三种 token：
//
//   in:<uuid>   页面通过 workStudio.fileToken(file) 导入的复制件（宿主签发）
//   save:<uuid> 另存为对话框签发的写出目标（宿主签发，短期有效）
//   tmp:<rel>   插件临时目录内的文件；由插件自己签发与解析
//
// 逻辑层内部仍以绝对路径工作（DB 里的旧草稿也是绝对路径）；只在页面
// 边界做 token ↔ 路径转换。tmp: 只允许落在 tempDir 内，任何绝对路径、
// NUL 或 .. 逃逸都会被拒绝。

import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const TMP_PREFIX = 'tmp:'
const MAX_RELATIVE_LENGTH = 4096

/**
 * 确保目录存在。recursive mkdir 本身幂等：目录已存在时不报错，
 * 也不会像 exists + mkdir 那样有检查与创建之间的竞态。
 */
export async function ensureDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
}

export interface EmailFilesHost {
  /** 插件私有临时目录；tmp: token 的根。 */
  tempDir: string
  /** 宿主签发：in: token → 导入复制件的绝对路径。 */
  resolveInput(token: string): string
  /** 宿主签发：save: token → 用户选择的写出路径。 */
  resolveSave(token: string): string
}

export class EmailFiles {
  private readonly host: EmailFilesHost

  constructor(host: EmailFilesHost) {
    this.host = host
  }

  /**
   * 确保插件临时目录存在。宿主只分配 tempDir 路径，不保证目录已创建；
   * 插件安装/更新时宿主还会清掉它，所以启动时必须主动建一次。
   */
  async ensureTempDir(): Promise<void> {
    await ensureDirectory(this.host.tempDir)
  }

  /** 插件自己写出的临时文件 → tmp: token；路径必须在 tempDir 内。 */
  tokenForTempPath(path: string): string {
    const absolute = resolve(path)
    const root = resolve(this.host.tempDir)
    if (!absolute.startsWith(root + sep)) {
      throw new Error('文件不在插件临时目录内')
    }
    const rel = relative(root, absolute).split(sep).join('/')
    if (!rel || rel.length > MAX_RELATIVE_LENGTH) {
      throw new Error('文件不在插件临时目录内')
    }
    return `${TMP_PREFIX}${rel}`
  }

  /**
   * 助手附件：把宿主读到的字节落到 tempDir/agent，返回 tmp: token。
   * 文件名只用于保留扩展名；显示名由草稿记录单独保存。
   */
  async stageBytes(name: string, bytes: Uint8Array): Promise<string> {
    const extension = extname(basename(name)).slice(0, 16)
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
    const directory = join(resolve(this.host.tempDir), 'agent')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const target = join(directory, `${hash}${extension}`)
    await writeFile(target, bytes, { mode: 0o600 })
    return this.tokenForTempPath(target)
  }

  /** 读取 token：tmp: 由插件解析，in: 交给宿主；save: 不能当读取用。 */
  resolveReadToken(token: string): string {
    if (token.startsWith(TMP_PREFIX)) {
      return this.tempPathOf(token)
    }
    if (token.startsWith('in:')) {
      return this.host.resolveInput(token)
    }
    throw new Error('文件 token 无效')
  }

  /** 写出 token：只接受宿主签发的 save: token。 */
  resolveWriteToken(token: string): string {
    if (!token.startsWith('save:')) throw new Error('文件 token 无效')
    return this.host.resolveSave(token)
  }

  /**
   * 草稿附件投影：新草稿的路径已在 tempDir 内，直接换 token；
   * 旧草稿的绝对路径惰性复制到 tempDir/legacy，原文件已不存在时返回 null。
   */
  async legacyTokenOf(path: string): Promise<string | null> {
    const absolute = resolve(path)
    const root = resolve(this.host.tempDir)
    if (absolute.startsWith(root + sep)) {
      return this.tokenForTempPath(absolute)
    }
    // lstat 不跟随符号链接：避免把链接目标的内容复制进插件目录。
    const info = await lstat(absolute).catch(() => null)
    if (!info || info.isSymbolicLink() || !info.isFile()) return null
    const hash = createHash('sha256').update(absolute).digest('hex')
    const extension = extname(absolute).slice(0, 16)
    const directory = join(root, 'legacy')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const target = join(directory, `${hash}${extension}`)
    const copied = await lstat(target).catch(() => null)
    if (!copied) {
      await copyFile(absolute, target)
    }
    return this.tokenForTempPath(target)
  }

  private tempPathOf(token: string): string {
    const rel = token.slice(TMP_PREFIX.length)
    if (!rel || rel.length > MAX_RELATIVE_LENGTH || rel.includes('\u0000')) {
      throw new Error('文件 token 无效')
    }
    // 统一按 / 分段，拒绝绝对路径与 .. 逃逸。
    const parts = rel.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..')) {
      throw new Error('文件 token 无效')
    }
    if (isAbsolute(rel)) throw new Error('文件 token 无效')
    const root = resolve(this.host.tempDir)
    const absolute = resolve(root, ...parts)
    if (!absolute.startsWith(root + sep)) throw new Error('文件 token 无效')
    return absolute
  }
}

/** 附件显示名：优先草稿里保存的名字，其次从路径取文件名。 */
export function attachmentNameOf(
  name: string | undefined,
  path: string,
): string {
  const value = name?.trim()
  if (value) return value
  return basename(path) || '附件'
}
