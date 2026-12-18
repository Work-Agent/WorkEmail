// ─── 邮件 HTML 清洗 ─────────────────────────────────────────────────
//
// 输出只给 sandbox iframe：脚本/表单/iframe/style 标签全部移除；
// 图片只允许受控 data: 位图、远程占位与内嵌占位；外链保留受控标记，
// 由父页面确认后打开。默认零网络请求。

import sanitizeHtml from 'sanitize-html'
import type {
  EmailInlineImage,
  EmailInlineImageSkipped,
  LargeAttachment,
  PendingInlineImage,
  RemoteImage,
} from '../../shared/types'
import {
  attributeOf,
  cleanAlt,
  decodeEntities,
  normalizeContentId,
} from './inline-image'

const ALLOWED_TAGS = [
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'caption',
  'center',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'font',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  'q',
  's',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
  'wbr',
]

const SAFE_STYLE_VALUE = [
  /^(?!.*(?:url\s*\(|expression\s*\(|@import|javascript:))[^<>{}]{0,200}$/i,
]

const STYLE_PROPERTIES = [
  'color',
  // 简写 background 在邮件里很常见（表格底纹、分隔线）；
  // 值里的 url() 会被 SAFE_STYLE_VALUE 拒绝，不会引入远程请求。
  'background',
  'background-color',
  'font',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-indent',
  'text-transform',
  'text-decoration',
  'vertical-align',
  'white-space',
  'word-break',
  'overflow-wrap',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  // 拆分写法的边框属性：Word/Outlook 及不少邮件模板会分开写
  // border-width/style/color，只放行简写会导致表格完全失去边框。
  'border-color',
  'border-style',
  'border-width',
  'border-top-color',
  'border-top-style',
  'border-top-width',
  'border-right-color',
  'border-right-style',
  'border-right-width',
  'border-bottom-color',
  'border-bottom-style',
  'border-bottom-width',
  'border-left-color',
  'border-left-style',
  'border-left-width',
  'border-collapse',
  'border-spacing',
  'border-radius',
  // 邮件表格排版依赖的布局属性
  'table-layout',
  'float',
  'clear',
  'width',
  'height',
  'max-width',
  'min-width',
  'display',
  'list-style-type',
]

const ALLOWED_STYLES = {
  '*': Object.fromEntries(
    STYLE_PROPERTIES.map((property) => [property, SAFE_STYLE_VALUE]),
  ),
}

export interface SanitizeInput {
  inlineImages: EmailInlineImage[]
  inlineImagesSkipped: EmailInlineImageSkipped[]
  /** 已选出、仍在拉取的内嵌图；渲染成加载占位，不当作缺失。 */
  inlineImagesPending?: PendingInlineImage[]
  /** 写信引用需要知道 data URL 对应的 cid，用于归一化为 cid: 占位。 */
  markInlineCids?: boolean
  /**
   * 详情页/写信视图：识别阿里企业邮超大附件块，提取条目并从正文剥离。
   * 识别不到时内容原样保留；只读正文与入库路径不传，避免丢文本。
   */
  stripLargeAttachments?: boolean
}

export interface SanitizedHtml {
  html: string
  remoteImages: RemoteImage[]
  /** 存在任何未内联的图片占位。 */
  inlineImagesOmitted: boolean
  /** 从正文剥离的超大附件；未开启 stripLargeAttachments 时为空。 */
  largeAttachments: LargeAttachment[]
}

/** 阿里企业邮超大附件下载页：只认这个固定地址，避免误伤普通链接。 */
const ALIYUN_BIG_ATTACH_ORIGIN = 'https://work.aliyun.com'
const ALIYUN_BIG_ATTACH_PATH =
  '/alimail/openLinks/downloadMimeMetaDiskBigAttach'
/** 块内文件类型图标（v4_null.png 等）的静态资源前缀。 */
const ALIYUN_BIG_ATTACH_ICON_PREFIX =
  'https://work.aliyun.com/reference/images/filetypes/'
/** 下载页点击「下载」时真实文件流的路径前缀。 */
const ALIYUN_BIG_ATTACH_DOWNLOAD_PATH = '/attachment/gdown/'
/** 文件名 span 与下载链接在模板里相邻；限制距离，避免跨块配对。 */
const BIG_ATTACH_TITLE_WINDOW = 3000

/**
 * 提取阿里企业邮正文里的超大附件条目。
 *
 * 模板结构：文件名 span 的 title 是「文件名(大小)」，后面跟一个
 * 「进入下载页面」链接。只认下载链接的固定 host + path；其他邮箱的
 * 超大附件结构不同，识别不到就保持正文原样。
 */
export function extractLargeAttachments(html: string): LargeAttachment[] {
  return scanLargeAttachments(html).entries
}

/**
 * 正文条目 → 服务商真实文件流地址。
 *
 * 下载页脚本用 encodeURIComponent(文件名) 拼路径、encodeURIComponent(id)
 * 拼查询串；这里保持同样规则。只在用户触发下载时调用。
 */
export function largeAttachmentFileUrl(
  filename: string,
  itemId: string,
): string {
  return (
    `${ALIYUN_BIG_ATTACH_ORIGIN}${ALIYUN_BIG_ATTACH_DOWNLOAD_PATH}` +
    `${encodeURIComponent(filename)}?itemid=${encodeURIComponent(itemId)}`
  )
}

interface LargeAttachmentScan {
  entries: LargeAttachment[]
  /** 超大附件块内的图片地址；剥离后不能继续算作远程图片。 */
  imageSrcs: Set<string>
}

function scanLargeAttachments(html: string): LargeAttachmentScan {
  const links: Array<{ index: number; url: string }> = []
  for (const match of html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)) {
    const tag = match[0].slice(0, match[0].indexOf('>') + 1)
    const href = attributeOf(tag, 'href')
    if (!href) continue
    const url = decodeEntities(href.trim())
    if (!isAliyunBigAttachUrl(url)) continue
    links.push({ index: match.index ?? 0, url })
  }
  if (links.length === 0) {
    return { entries: [], imageSrcs: new Set() }
  }

  const titles: Array<{ index: number; title: string }> = []
  for (const match of html.matchAll(/<span\b[^>]*>/gi)) {
    const title = attributeOf(match[0], 'title')
    if (!title) continue
    titles.push({
      index: match.index ?? 0,
      title: decodeEntities(title).trim(),
    })
  }

  // 文件类型图标已在块内；块随后被剥离，图片不能进入远程图片提示。
  // 只认阿里企业邮文件类型图标的固定路径：窗口内可能出现正文自己的
  // 远程图片，按域名收会把它从远程图片清单里误删。
  const imageSrcs = new Set<string>()
  for (const link of links) {
    const start = Math.max(0, link.index - BIG_ATTACH_TITLE_WINDOW)
    for (const match of html
      .slice(start, link.index)
      .matchAll(/<img\b[^>]*>/gi)) {
      const src = attributeOf(match[0], 'src')
      if (!src) continue
      const value = decodeEntities(src.trim())
      if (value.startsWith(ALIYUN_BIG_ATTACH_ICON_PREFIX)) imageSrcs.add(value)
    }
  }

  const entries = links.map((link) => {
    // 同一附件里文件名在链接之前；取窗口内最近的一个 title。
    const title = titles
      .filter(
        (item) =>
          item.index < link.index &&
          link.index - item.index <= BIG_ATTACH_TITLE_WINDOW,
      )
      .at(-1)
    const parsed = title ? filenameAndSize(title.title) : null
    return {
      filename: parsed?.filename ?? '超大附件',
      ...(parsed?.sizeLabel ? { sizeLabel: parsed.sizeLabel } : {}),
      url: link.url,
    }
  })
  return { entries, imageSrcs }
}

/** 「报告(最终).pdf(7KB)」按最后一个括号拆文件名与大小。 */
function filenameAndSize(
  value: string,
): { filename: string; sizeLabel?: string } | null {
  const match = /^(.*)\s*\(([^()]{1,24})\)$/.exec(value)
  if (!match) return null
  const filename = cleanAlt(match[1]?.trim())
  if (!filename) return null
  return { filename, sizeLabel: match[2]!.trim() }
}

function isAliyunBigAttachUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      url.origin === ALIYUN_BIG_ATTACH_ORIGIN &&
      url.pathname === ALIYUN_BIG_ATTACH_PATH
    )
  } catch {
    return false
  }
}

/** 服务商插入的超大附件容器；class 转成 data-big-attach 后才不会被过滤。 */
function isBigAttachBlock(frame: {
  tag: string
  attribs: Record<string, string>
}): boolean {
  return frame.tag === 'div' && frame.attribs['data-big-attach'] === 'true'
}

function isBigAttachClass(value: string | undefined): boolean {
  return /(?:^|\s)__aliyun__bigattach(?:\s|$)/.test(value ?? '')
}

const PLACEHOLDER_TEXT: Record<string, string> = {
  pending: '图片加载中…',
  over_budget: '超大图片，点击加载',
  over_total: '图片较多，点击加载',
  unsafe_type: '图片类型不支持，未显示',
  pixel_bomb: '图片尺寸异常，未显示',
  missing: '图片不存在或引用已失效',
  fetch_failed: '图片加载失败',
}

export function sanitizeEmailHtml(
  input: string,
  options: SanitizeInput,
): SanitizedHtml {
  const inline = new Map<string, string>()
  const inlineLower = new Map<string, string>()
  for (const image of options.inlineImages) {
    inline.set(image.contentId, image.dataUrl)
    inlineLower.set(image.contentId.toLowerCase(), image.dataUrl)
  }
  const skipped = new Map<string, EmailInlineImageSkipped>()
  for (const item of options.inlineImagesSkipped) {
    if (!skipped.has(item.contentId)) skipped.set(item.contentId, item)
  }
  const pendingIds = new Set(
    (options.inlineImagesPending ?? []).map((item) =>
      item.contentId.toLowerCase(),
    ),
  )

  const remoteImages: RemoteImage[] = []
  const seenRemote = new Set<string>()
  let inlineImagesOmitted = false
  const largeAttachScan =
    options.stripLargeAttachments === true
      ? scanLargeAttachments(input)
      : { entries: [], imageSrcs: new Set<string>() }
  const largeAttachments = largeAttachScan.entries

  const html = sanitizeHtml(input, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      '*': [
        'title',
        'dir',
        'lang',
        'align',
        'valign',
        'width',
        'height',
        'style',
        // div transform 写入：class 会在属性过滤时被删除，先落成受控标记。
        'data-big-attach',
      ],
      a: ['href', 'title', 'data-email-link'],
      img: [
        'src',
        'alt',
        'title',
        'width',
        'height',
        'data-inline-cid',
        'data-inline-state',
        'data-remote-src',
      ],
      table: [
        'width',
        'height',
        'border',
        'cellpadding',
        'cellspacing',
        'align',
        'bgcolor',
        'summary',
      ],
      td: [
        'width',
        'height',
        'colspan',
        'rowspan',
        'align',
        'valign',
        'bgcolor',
        'nowrap',
      ],
      th: [
        'width',
        'height',
        'colspan',
        'rowspan',
        'align',
        'valign',
        'bgcolor',
        'nowrap',
      ],
      col: ['width', 'span', 'align', 'valign'],
      colgroup: ['width', 'span', 'align', 'valign'],
      font: ['color', 'face', 'size'],
      ol: ['start', 'type'],
      ul: ['type'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'data'],
    allowedSchemesByTag: {
      a: ['http', 'https', 'mailto', 'tel'],
      img: ['data'],
    },
    allowProtocolRelative: false,
    allowedStyles: ALLOWED_STYLES,
    nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript'],
    // 识别到超大附件时移除整个服务商容器（含文件类型图标），由详情页
    // 换成结构化列表；没有识别结果时完全不启用，正文保持原样。
    ...(largeAttachments.length > 0
      ? { exclusiveFilter: (frame) => isBigAttachBlock(frame) }
      : {}),
    transformTags: {
      div: (tagName, attribs) => {
        const cleaned = stripUnsafeAttributes(attribs)
        // class 不在允许属性里，onopentag 阶段会被原地删除；先转成
        // 允许保留的标记，exclusiveFilter 闭合时才能认出整个块。
        if (isBigAttachClass(attribs['class'])) {
          cleaned['data-big-attach'] = 'true'
        }
        return { tagName, attribs: cleaned }
      },
      a: (tagName, attribs) => {
        const cleaned = stripUnsafeAttributes(attribs)
        const href = (attribs['href'] ?? '').trim()
        if (!/^(?:https?|mailto|tel):/i.test(href)) {
          delete cleaned['href']
          return { tagName, attribs: cleaned }
        }
        cleaned['href'] = href
        cleaned['data-email-link'] = 'true'
        return { tagName, attribs: cleaned }
      },
      img: (tagName, attribs) => {
        // 1×1/隐藏的追踪像素直接移除整个标签：不留下占位、不进入远程图清单，
        // 页面与助手读信都不会为它发起请求。
        if (isHiddenTrackingImage(attribs)) {
          return { tagName: 'img-removed', attribs: {} }
        }
        const cleaned = stripUnsafeAttributes(attribs)
        const alt = cleanAlt(attribs['alt'])
        if (alt) cleaned['alt'] = alt
        else delete cleaned['alt']
        const src = (attribs['src'] ?? '').trim()

        if (/^cid:/i.test(src)) {
          const contentId = normalizeContentId(src.slice(4))
          const dataUrl =
            inline.get(contentId) ?? inlineLower.get(contentId.toLowerCase())
          if (dataUrl) {
            cleaned['src'] = dataUrl
            // 仅写信链路需要：写信层据此把 data URL 还原成 cid: 占位。
            if (options.markInlineCids) {
              cleaned['data-inline-cid'] = contentId
            }
            return { tagName, attribs: cleaned }
          }
          const skip = skipped.get(contentId)
          if (!skip && pendingIds.has(contentId.toLowerCase())) {
            inlineImagesOmitted = true
            delete cleaned['src']
            cleaned['data-inline-cid'] = contentId
            cleaned['data-inline-state'] = 'pending'
            cleaned['alt'] = alt ?? PLACEHOLDER_TEXT['pending'] ?? '图片加载中'
            return { tagName, attribs: cleaned }
          }
          const reason = skip?.reason ?? 'missing'
          inlineImagesOmitted = true
          delete cleaned['src']
          cleaned['data-inline-cid'] = contentId
          cleaned['data-inline-state'] = reason
          cleaned['alt'] = alt ?? PLACEHOLDER_TEXT[reason] ?? '图片未显示'
          return { tagName, attribs: cleaned }
        }

        if (/^https?:/i.test(src)) {
          if (!seenRemote.has(src)) {
            seenRemote.add(src)
            remoteImages.push({ src, ...(alt ? { alt } : {}) })
          }
          delete cleaned['src']
          cleaned['data-remote-src'] = src
          // 没有 src 的 img 靠 alt 撑起可见占位；否则只剩一个极小的虚线框。
          cleaned['alt'] = alt ?? '远程图片未加载'
          return { tagName, attribs: cleaned }
        }

        if (!src) return { tagName, attribs: cleaned }

        // data: / blob: / 相对地址 / 其他 scheme：一律不可加载。
        inlineImagesOmitted = true
        delete cleaned['src']
        cleaned['data-inline-state'] = 'unsafe_type'
        cleaned['alt'] =
          alt ?? PLACEHOLDER_TEXT['unsafe_type'] ?? '图片未显示'
        return { tagName, attribs: cleaned }
      },
    },
  })

  // 块内图标已经随块剥离，不能再计入“正文包含 N 张远程图片”的提示。
  for (let index = remoteImages.length - 1; index >= 0; index -= 1) {
    if (largeAttachScan.imageSrcs.has(remoteImages[index]!.src)) {
      remoteImages.splice(index, 1)
    }
  }

  return { html, remoteImages, inlineImagesOmitted, largeAttachments }
}

/** 解析内联样式中的单个属性值（去掉 !important 与首尾空白）。 */
function styleValueOf(style: string, property: string): string | undefined {
  for (const declaration of style.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon < 0) continue
    if (declaration.slice(0, colon).trim().toLowerCase() !== property) continue
    return declaration
      .slice(colon + 1)
      .replace(/!\s*important/gi, '')
      .trim()
      .toLowerCase()
  }
  return undefined
}

/** 解析像素尺寸；百分比、auto 等无法确定尺寸的值返回 undefined。 */
function pixelSizeOf(value: string | undefined): number | undefined {
  if (!value) return undefined
  const match = /^(\d+(?:\.\d+)?)\s*(?:px)?$/.exec(value.trim())
  if (!match?.[1]) return undefined
  const number = Number(match[1])
  return Number.isFinite(number) ? number : undefined
}

/**
 * 1×1、隐藏或透明度为 0 的图片视为追踪像素。
 * 追踪像素常见写法：hidden 属性、display:none、visibility:hidden、
 * opacity:0，以及宽高属性/内联样式同时 ≤1px。
 */
export function isHiddenTrackingImage(
  attribs: Record<string, string>,
): boolean {
  if (Object.prototype.hasOwnProperty.call(attribs, 'hidden')) return true
  const style = attribs['style'] ?? ''
  if (style) {
    const display = styleValueOf(style, 'display')
    if (display === 'none') return true
    if (styleValueOf(style, 'visibility') === 'hidden') return true
    const opacity = styleValueOf(style, 'opacity')
    if (opacity !== undefined) {
      const number = Number(opacity)
      if (Number.isFinite(number) && number <= 0) return true
    }
  }
  const styleWidth = styleValueOf(style, 'width')
  const styleHeight = styleValueOf(style, 'height')
  const width =
    styleWidth !== undefined
      ? pixelSizeOf(styleWidth)
      : pixelSizeOf(attribs['width']?.trim())
  const height =
    styleHeight !== undefined
      ? pixelSizeOf(styleHeight)
      : pixelSizeOf(attribs['height']?.trim())
  return (
    width !== undefined &&
    height !== undefined &&
    width <= 1 &&
    height <= 1
  )
}

/** 丢弃原邮件自带的 data-*、srcset 与事件属性（后续只写受控值）。 */
function stripUnsafeAttributes(
  attribs: Record<string, string>,
): Record<string, string> {
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(attribs)) {
    const name = key.toLowerCase()
    if (name.startsWith('data-')) continue
    if (name === 'srcset' || name === 'sizes' || name === 'background')
      continue
    if (name.startsWith('on')) continue
    cleaned[key] = value
  }
  return cleaned
}
