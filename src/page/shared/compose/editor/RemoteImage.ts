// ─── 远程图片占位节点 ────────────────────────────────────────────────
//
// 引用 HTML 里的远程图片被清洗成只有 data-remote-src、没有 src 的占位
// <img>。默认 Image 扩展只解析 img[src]，进入引用编辑时这类节点会被
// 直接丢弃。这里用独立节点保存原属性，编辑区只展示占位符、不发起网络
// 请求；发送时仍由 cleanQuoteHtml 把 data-remote-src 还原成 src。

import { Node, mergeAttributes, type NodeViewRendererProps } from '@tiptap/react'

const PLACEHOLDER_TEXT = '远程图片未加载'
const REMOTE_HTTP_URL = /^https?:\/\//i

interface RemoteImageAttrs {
  remoteSrc: string | null
  alt: string | null
  title: string | null
  width: string | null
  height: string | null
  style: string | null
}

export const RemoteImage = Node.create({
  name: 'remoteImage',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addAttributes() {
    return {
      remoteSrc: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          normalizeRemoteSrc(element.getAttribute('data-remote-src')),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes['remoteSrc']
            ? { 'data-remote-src': String(attributes['remoteSrc']) }
            : {},
      },
      alt: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const alt = element.getAttribute('alt')
          return alt && alt.trim() ? alt : PLACEHOLDER_TEXT
        },
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes['alt'] != null
            ? { alt: String(attributes['alt']) }
            : { alt: PLACEHOLDER_TEXT },
      },
      title: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('title'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes['title'] != null
            ? { title: String(attributes['title']) }
            : {},
      },
      width: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('width'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes['width'] != null
            ? { width: String(attributes['width']) }
            : {},
      },
      height: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('height'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes['height'] != null
            ? { height: String(attributes['height']) }
            : {},
      },
      style: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('style'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes['style'] != null
            ? { style: String(attributes['style']) }
            : {},
      },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'img[data-remote-src]',
        getAttrs: (element) => {
          const remoteSrc = normalizeRemoteSrc(
            element.getAttribute('data-remote-src'),
          )
          return remoteSrc ? { remoteSrc } : false
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    // 不写 src，避免编辑器/预览阶段触发远程请求；发送前再还原。
    return ['img', mergeAttributes(HTMLAttributes)]
  },

  addNodeView() {
    if (typeof document === 'undefined') return null
    return ({ node }: NodeViewRendererProps) => {
      const dom = document.createElement('span')
      dom.className = 'email-remote-placeholder'
      dom.setAttribute('contenteditable', 'false')
      dom.setAttribute('role', 'img')
      dom.setAttribute('title', PLACEHOLDER_TEXT)
      applyPlaceholder(dom, node.attrs as RemoteImageAttrs)
      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type !== node.type) return false
          applyPlaceholder(dom, updatedNode.attrs as RemoteImageAttrs)
          return true
        },
        ignoreMutation: () => true,
      }
    }
  },
})

function normalizeRemoteSrc(value: string | null): string | null {
  const src = (value ?? '').trim()
  return REMOTE_HTTP_URL.test(src) ? src : null
}

function applyPlaceholder(dom: HTMLElement, attrs: RemoteImageAttrs): void {
  const style = typeof attrs.style === 'string' ? attrs.style : ''
  const width = imageDimension(attrs.width, style, 'width')
  const height = imageDimension(attrs.height, style, 'height')
  const compact =
    width !== undefined &&
    height !== undefined &&
    (width <= 80 || height <= 40)
  dom.classList.toggle('is-compact', compact)
  dom.style.width = width !== undefined ? `${width}px` : ''
  dom.style.height = height !== undefined ? `${height}px` : ''
  const radius = styleProperty(style, 'border-radius')
  dom.style.borderRadius = radius === '50%' ? '50%' : ''
  dom.textContent = compact ? '' : PLACEHOLDER_TEXT
  dom.setAttribute('aria-label', PLACEHOLDER_TEXT)
}

function imageDimension(
  attribute: string | null,
  style: string,
  property: 'width' | 'height',
): number | undefined {
  const raw = (attribute ?? '').replace(/\s*px\s*$/i, '').trim()
  if (raw) {
    const number = Number(raw)
    if (Number.isFinite(number) && number > 0) return number
  }
  const value = styleProperty(style, property)
  if (!value) return undefined
  const match = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(value)
  if (!match) return undefined
  const number = Number(match[1])
  return Number.isFinite(number) && number > 0 ? number : undefined
}

function styleProperty(style: string, property: string): string | undefined {
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, 'i').exec(
    style,
  )
  const value = match?.[1]?.replace(/!\s*important/i, '').trim()
  return value || undefined
}
