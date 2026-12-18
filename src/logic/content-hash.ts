// ─── 文件内容 SHA-256 ──────────────────────────────────────────────
//
// 统一的小写十六进制 SHA-256 计算：内存字节直接哈希，磁盘文件流式哈希，
// 避免大附件整文件读入内存。不可读时返回 null，由调用方决定是否降级。

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'

const SHA256_HEX = /^[0-9a-f]{64}$/

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value)
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** 仅对可读的普通文件计算哈希；不存在、目录或无权限时返回 null。 */
export async function sha256RegularFile(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return null
    return await sha256File(path)
  } catch {
    return null
  }
}
