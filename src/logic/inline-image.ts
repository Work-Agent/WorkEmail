// ─── 助手草稿的内嵌图片 ─────────────────────────────────────────────
//
// 命令行只能传工作区文件地址；这里把图片转成 data URL，替换正文里的
// `<img src="inline:N">` 占位符。草稿仍沿用编辑器的存储形态（data URL），
// 发送时页面会再把 data URL 换成 cid 内嵌图。
//
// 大小与格式限制与编辑器插图一致，避免命令生成的草稿打不开或超限。

/** 正文图片数量上限。 */
export const MAX_INLINE_IMAGES = 10
/** 单张图片上限，与编辑器插图一致。 */
export const MAX_INLINE_IMAGE_BYTES = 1024 * 1024
/** 正文图片总量上限，与编辑器插图一致。 */
export const MAX_INLINE_IMAGE_TOTAL_BYTES = 3 * 1024 * 1024
/** 草稿正文上限；逻辑层 drafts.save 也会校验。 */
export const MAX_DRAFT_HTML_BYTES = 5 * 1024 * 1024

const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

/** img 标签的 src；要求前面是空白，避免命中 data-src 之类的属性。 */
const INLINE_SRC =
  /(\s)src\s*=\s*(?:"inline:(\d+)"|'inline:(\d+)'|inline:(\d+))/i

export interface InlineImageInput {
  name: string
  bytes: Uint8Array
}

export interface InlineImagesResult {
  html: string
  /** 正文里实际替换的占位符数量（同一张图可引用多次）。 */
  used: number
}

/** 正文是否还有未替换的 inline: 占位符。 */
export function hasInlinePlaceholder(html: string): boolean {
  return INLINE_SRC.test(html)
}

/**
 * 把正文占位符替换成图片 data URL。
 *
 * 占位符从 `inline:1` 开始，对应图片参数顺序；索引越界、正文没有任何
 * 占位符、图片格式或大小不合规都会报错，避免保存出坏草稿。
 */
export function prepareInlineImages(
  html: string,
  files: readonly InlineImageInput[],
): InlineImagesResult {
  if (files.length > MAX_INLINE_IMAGES) {
    throw new Error(`正文图片最多 ${MAX_INLINE_IMAGES} 张`)
  }

  let total = 0
  const images = files.map((file) => {
    if (file.bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
      throw new Error(`图片「${file.name}」超过 1 MB`)
    }
    total += file.bytes.byteLength
    if (total > MAX_INLINE_IMAGE_TOTAL_BYTES) {
      throw new Error('正文图片总大小超过 3 MB')
    }
    const type = detectImageType(file.bytes)
    if (!type || !IMAGE_TYPES.has(type)) {
      throw new Error(
        `图片「${file.name}」格式不支持；只支持 PNG、JPEG、GIF、WebP`,
      )
    }
    return `data:${type};base64,${Buffer.from(file.bytes).toString('base64')}`
  })

  let used = 0
  const replaced = html.replace(/<img\b[^>]*>/gi, (tag) => {
    if (!INLINE_SRC.test(tag)) return tag
    return tag.replace(
      INLINE_SRC,
      (_match, space: string, double, single, bare) => {
        const text = double ?? single ?? bare ?? ''
        const index = Number(text)
        if (
          !Number.isInteger(index) ||
          index < 1 ||
          index > images.length
        ) {
          throw new Error(
            `正文图片占位符 inline:${text} 无效；共 ${images.length} 张图片，占位符从 inline:1 开始`,
          )
        }
        used += 1
        return `${space}src="${images[index - 1]}"`
      },
    )
  })

  if (used === 0) {
    throw new Error(
      '正文没有引用任何内嵌图片；用 <img src="inline:1"> 标记插入位置',
    )
  }
  if (hasInlinePlaceholder(replaced)) {
    throw new Error('内嵌图片占位符必须写在 img 标签的 src 上')
  }
  if (Buffer.byteLength(replaced, 'utf8') > MAX_DRAFT_HTML_BYTES) {
    throw new Error('正文超过 5 MB；请压缩图片或减少图片数量')
  }
  return { html: replaced, used }
}

/** 按文件头识别位图格式；与编辑器插图的判定保持一致。 */
function detectImageType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}
