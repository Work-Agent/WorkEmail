// ─── 助手阅读流：正文分页与内嵌图占位 ──────────────────────────────
//
// 资源 read 与详情页共用同一份正文缓存，但阅读流需要两件详情页不需要的
// 东西：图片在正文中的位置，以及把长正文切成模型能一次读完的页。
// 这里产出带短占位（`[[图片 N]]`）的文本；图片是否可加载只作为提示，
// 不据此从正文里删掉占位——宁可多读一次，也不误伤内容图。
//
// offset 始终表示正文（含占位字符）的位移，与图片分页无关；图片跟随其
// 在正文中的位置进入同一页。每页先到先切：正文到 4000 字或第 7 张不同
// 图片处结束，切点只会落在占位之外。

import { htmlToText } from 'html-to-text'
import type {
  AttachmentMeta,
  EmailBody,
  EmailInlineImage,
  EmailInlineImageSkipped,
} from '../shared/types'
import {
  cleanAlt,
  normalizeContentId,
  selectInlineImages,
  type InlineCandidate,
} from './mime/inline-image'

/** 单页正文字符上限（含占位字符）。 */
export const MAX_READ_TEXT = 4000
/** 单页图片上限，与宿主一次 read 最多带回的图像数一致。 */
export const MAX_READ_IMAGES = 6

/** 阅读流中的一张内嵌图；index 与正文占位一一对应。 */
export interface ReadImage {
  /** 1 起，按正文首次出现顺序编号。 */
  index: number
  contentId: string
  contentType?: string
  size?: number
  alt?: string
  /** 能否拉取字节；false 时由 reason 说明原因。 */
  loadable: boolean
  reason?: string
}

export interface ReadToken {
  index: number
  start: number
  end: number
}

export interface ReadText {
  text: string
  images: ReadImage[]
  tokens: ReadToken[]
}

export interface ReadPage {
  text: string
  start: number
  end: number
  total: number
  /** 本页出现过的唯一图片，按首次出现顺序。 */
  images: ReadImage[]
  /** 还有后续正文时给出下一页的 offset。 */
  nextOffset?: number
}

const IMAGE_TOKEN = /\[\[图片 (\d+)\]\]/g

/**
 * 由正文缓存构建阅读文本。有 HTML 时从 HTML 生成（保留图片位置），
 * 否则退化为纯文本分页；两种情况下 offset 都指向返回文本本身。
 */
export function buildReadText(
  body: EmailBody,
  attachments: AttachmentMeta[],
): ReadText {
  if (!body.html) {
    return { text: body.text, images: [], tokens: [] }
  }

  const selection = selectInlineImages(body.html, attachments)
  const candidates = new Map(
    selection.candidates.map((item) => [item.contentId.toLowerCase(), item]),
  )
  const skipped = new Map(
    selection.skipped.map((item) => [item.contentId.toLowerCase(), item]),
  )
  const cached = new Map(
    (body.inlineImages ?? []).map((item) => [item.contentId.toLowerCase(), item]),
  )

  const images: ReadImage[] = []
  const byCid = new Map<string, ReadImage>()

  const imageOf = (contentId: string, alt?: string): ReadImage => {
    const key = contentId.toLowerCase()
    const existing = byCid.get(key)
    if (existing) {
      if (!existing.alt && alt) existing.alt = alt
      return existing
    }
    const image = describeImage(
      contentId,
      alt,
      cached.get(key),
      candidates.get(key),
      skipped.get(key),
    )
    image.index = images.length + 1
    images.push(image)
    byCid.set(key, image)
    return image
  }

  // 编号在 formatter 中按正文实际遍历顺序分配：脚本、注释里出现的
  // cid 不会占号，正文里的 `[[图片 N]]` 与图片清单一对应。
  const text = htmlToText(body.html, {
    wordwrap: false,
    formatters: {
      emailReadImage: formatterOf(imageOf),
    },
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'emailReadImage' },
    ],
  })

  return { text, images, tokens: scanTokens(text) }
}

interface HtmlNode {
  attribs?: Record<string, string>
}

interface TextBuilder {
  addInline: (value: string) => void
}

type ImgFormatter = (
  elem: HtmlNode,
  walk: unknown,
  builder: TextBuilder,
  formatOptions: Record<string, unknown>,
) => void

/** `<img>` → 短占位；cid 图带编号，远程图与 data: 图只说明未加载。 */
function formatterOf(
  imageOf: (contentId: string, alt?: string) => ReadImage,
): ImgFormatter {
  return (elem, _walk, builder) => {
    const attribs = elem.attribs ?? {}
    const src = (attribs['src'] ?? '').trim()
    if (/^cid:/i.test(src)) {
      const contentId = normalizeContentId(src.slice(4))
      if (contentId) {
        const image = imageOf(contentId, cleanAlt(attribs['alt']))
        builder.addInline(`[[图片 ${image.index}]]`)
        return
      }
    }
    if (/^https?:/i.test(src)) {
      // 远程图默认不加载：阅读流不替用户确认外链请求。
      builder.addInline('[[远程图片未加载]]')
      return
    }
    if (src) builder.addInline('[[图片未加载]]')
  }
}

function describeImage(
  contentId: string,
  alt: string | undefined,
  cached: EmailInlineImage | undefined,
  candidate: InlineCandidate | undefined,
  skip: EmailInlineImageSkipped | undefined,
): ReadImage {
  // 缓存命中优先：即便附件结构暂时缺失，已下载的图仍可用。
  if (cached) {
    return {
      index: 0,
      contentId,
      contentType: cached.contentType,
      size: cached.size,
      ...(alt ? { alt } : {}),
      loadable: true,
    }
  }
  if (candidate) {
    return {
      index: 0,
      contentId,
      contentType: candidate.contentType,
      size: candidate.reportedSize,
      ...(alt ? { alt } : {}),
      loadable: true,
    }
  }
  if (skip?.reason === 'over_total' || skip?.reason === 'fetch_failed') {
    // 详情页的自动加载总量超了或上次批量失败，但单张仍在按需加载上限内。
    return {
      index: 0,
      contentId,
      contentType: skip.contentType,
      size: skip.size,
      ...(alt ? { alt } : {}),
      loadable: true,
    }
  }
  const reason =
    skip?.reason === 'over_budget'
      ? '图片超过 5 MB，未发送'
      : skip?.reason === 'unsafe_type'
        ? '图片类型不支持，未发送'
        : skip?.reason === 'pixel_bomb'
          ? '图片尺寸异常，未发送'
          : skip?.reason === 'missing'
            ? '服务器未提供这张图片'
            : skip
              ? '图片暂不可用'
              : '服务器未提供这张图片'
  return {
    index: 0,
    contentId,
    ...(skip?.contentType ? { contentType: skip.contentType } : {}),
    ...(skip?.size ? { size: skip.size } : {}),
    ...(alt ? { alt } : {}),
    loadable: false,
    reason,
  }
}

function scanTokens(text: string): ReadToken[] {
  const tokens: ReadToken[] = []
  for (const match of text.matchAll(IMAGE_TOKEN)) {
    const start = match.index ?? 0
    tokens.push({
      index: Number.parseInt(match[1] ?? '0', 10),
      start,
      end: start + match[0].length,
    })
  }
  return tokens
}

/** 按 offset/每页上限切一页；切点只会落在占位之外。 */
export function pageOf(read: ReadText, options: {
  offset?: number
  limit?: number
} = {}): ReadPage {
  const text = read.text
  const total = text.length
  const maxChars = clampChars(options.limit)
  const maxImages = MAX_READ_IMAGES
  const byIndex = new Map(read.images.map((image) => [image.index, image]))

  let start = clampOffset(options.offset, total)
  // offset 落在占位内部时退回占位起点：宁可重复一行，也不把 token 切成两半。
  const covering = read.tokens.find(
    (token) => token.start < start && start < token.end,
  )
  if (covering) start = covering.start

  if (start >= total) {
    return { text: '', start: total, end: total, total, images: [] }
  }

  let end = Math.min(total, start + maxChars)
  const seen = new Set<number>()
  for (const token of read.tokens) {
    if (token.end <= start) continue
    if (token.start >= end) break
    // 正文上限切在占位内部：退到占位起点，整个占位留到下一页。
    if (token.end > end) {
      end = token.start
      break
    }
    const image = byIndex.get(token.index)
    if (!image?.loadable || seen.has(image.index)) continue
    // 先到先切：第 7 张不同图片出现的位置就是本页页尾。
    if (seen.size >= maxImages) {
      end = token.start
      break
    }
    seen.add(image.index)
  }
  // limit 极小时保证至少前进一段，避免 nextOffset 原地踏步。
  if (end <= start) {
    const token = read.tokens.find((item) => item.start >= start)
    end = Math.min(total, token ? token.end : start + 1)
  }

  const images: ReadImage[] = []
  const added = new Set<number>()
  for (const token of read.tokens) {
    if (token.start < start) continue
    if (token.start >= end) break
    if (added.has(token.index)) continue
    const image = byIndex.get(token.index)
    if (!image) continue
    added.add(token.index)
    images.push(image)
  }

  return {
    text: text.slice(start, end),
    start,
    end,
    total,
    images,
    ...(end < total ? { nextOffset: end } : {}),
  }
}

function clampOffset(value: number | undefined, total: number): number {
  if (value === undefined || !Number.isFinite(value)) return 0
  return Math.min(Math.max(0, Math.floor(value)), total)
}

function clampChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return MAX_READ_TEXT
  }
  return Math.min(Math.floor(value), MAX_READ_TEXT)
}
