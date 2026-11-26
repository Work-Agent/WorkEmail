// ─── 正文 part 解码 ─────────────────────────────────────────────────
//
// transfer-encoding（base64 / quoted-printable / 7bit…）→ 字节 →
// charset（iconv-lite）→ UTF-8 文本。单 part 超限截断，不抛错。

import iconv from 'iconv-lite'
import * as libqp from 'libqp'

/** 单个正文 part 的解码字节上限（解码后）。 */
export const MAX_PART_BYTES = 4 * 1024 * 1024

export interface DecodePartOptions {
  encoding?: string
  charset?: string
  maxBytes?: number
}

export interface DecodedPart {
  text: string
  truncated: boolean
}

export interface DecodedBytes {
  bytes: Buffer
  truncated: boolean
}

/** transfer-encoding 解码为原始字节；图片等二进制 part 用这个。 */
export function decodePartBytes(
  bytes: Uint8Array,
  options: DecodePartOptions = {},
): DecodedBytes {
  const maxBytes = options.maxBytes ?? MAX_PART_BYTES
  const encoding = (options.encoding ?? '7bit').trim().toLowerCase()
  let raw: Buffer
  switch (encoding) {
    case 'base64':
      raw = Buffer.from(
        Buffer.from(bytes)
          .toString('latin1')
          .replace(/[^A-Za-z0-9+/=]/g, ''),
        'base64',
      )
      break
    case 'quoted-printable':
      raw = libqp.decode(Buffer.from(bytes))
      break
    default:
      raw = Buffer.from(bytes)
      break
  }
  let truncated = false
  if (raw.length > maxBytes) {
    raw = raw.subarray(0, maxBytes)
    truncated = true
  }
  return { bytes: raw, truncated }
}

export function decodePart(
  bytes: Uint8Array,
  options: DecodePartOptions = {},
): DecodedPart {
  const decoded = decodePartBytes(bytes, options)
  return {
    text: decodeCharset(decoded.bytes, options.charset),
    truncated: decoded.truncated,
  }
}

/** charset 归一化后转 UTF-8；未知 charset 按 UTF-8 处理。 */
export function decodeCharset(
  bytes: Uint8Array,
  charset?: string,
): string {
  const normalized = normalizeCharset(charset)
  if (normalized === 'utf-8' || !iconv.encodingExists(normalized)) {
    return Buffer.from(bytes).toString('utf8')
  }
  try {
    return iconv.decode(Buffer.from(bytes), normalized)
  } catch {
    return Buffer.from(bytes).toString('utf8')
  }
}

export function normalizeCharset(charset?: string): string {
  const value = (charset ?? '').trim().toLowerCase().replace(/^"|"$/g, '')
  if (!value) return 'utf-8'
  switch (value) {
    case 'utf8':
    case 'unicode-1-1-utf-8':
      return 'utf-8'
    case 'us-ascii':
    case 'ascii':
      return 'utf-8'
    case 'gb2312':
    case 'gb_2312-80':
      return 'gbk'
    case 'latin1':
      return 'iso-8859-1'
    default:
      return value
  }
}
