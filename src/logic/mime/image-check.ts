// ─── 图片安全校验（transport 内嵌图与 Page API 共用） ──────────────
//
// 只信任真实字节：格式必须在允许列表、声明类型（非未知二进制时）必须
// 与真实格式一致、像素尺寸必须在预算内。SVG/伪造扩展名一律拒绝。

import { imageSize } from 'image-size'
import { isUnknownImageType, normalizeImageType } from './inline-image'

export const MAX_IMAGE_EDGE = 10_000
export const MAX_IMAGE_PIXELS = 40_000_000

export type ImageCheck =
  | { type: 'ok'; contentType: string }
  | { type: 'unsafe' }
  | { type: 'bomb' }

const DETECTED_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

/** 真实格式、声明类型与像素上限三重校验。 */
export function checkImage(bytes: Buffer, declared: string): ImageCheck {
  let size: ReturnType<typeof imageSize>
  try {
    size = imageSize(bytes)
  } catch {
    return { type: 'unsafe' }
  }
  const detected = DETECTED_TYPES[(size.type ?? '').toLowerCase()]
  if (!detected) return { type: 'unsafe' }
  // 声明为未知二进制时以真实格式为准；其他声明必须与真实格式一致。
  if (
    !isUnknownImageType(declared) &&
    canonicalType(detected) !== canonicalType(declared)
  ) {
    return { type: 'unsafe' }
  }
  const width = size.width
  const height = size.height
  if (
    !width ||
    !height ||
    width > MAX_IMAGE_EDGE ||
    height > MAX_IMAGE_EDGE ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    return { type: 'bomb' }
  }
  return { type: 'ok', contentType: detected }
}

function canonicalType(value: string): string {
  const normalized = normalizeImageType(value)
  if (normalized === 'image/x-ms-bmp') return 'image/bmp'
  if (normalized === 'image/jpg') return 'image/jpeg'
  return normalized
}
