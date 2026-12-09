// ─── 邮件 HTML 清洗 ─────────────────────────────────────────────────
//
// 输出只给 sandbox iframe：脚本/表单/iframe/style 标签全部移除；
// 图片只允许受控 data: 位图、远程占位与内嵌占位；外链保留受控标记，
// 由父页面确认后打开。默认零网络请求。

import sanitizeHtml from 'sanitize-html'
import type {
  EmailInlineImage,
  EmailInlineImageSkipped,
  PendingInlineImage,
  RemoteImage,
} from '../../shared/types'
import { cleanAlt, normalizeContentId } from './inline-image'

export const MAX_REMOTE_IMAGES = 100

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
}

export interface SanitizedHtml {
  html: string
  remoteImages: RemoteImage[]
  /** 存在任何未内联的图片占位。 */
  inlineImagesOmitted: boolean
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
    transformTags: {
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
          if (
            remoteImages.length < MAX_REMOTE_IMAGES &&
            !seenRemote.has(src)
          ) {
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

  return { html, remoteImages, inlineImagesOmitted }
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
