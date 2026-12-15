// ─── 引用块节点 ─────────────────────────────────────────────────────
//
// 默认 emailQuote 是 atom：原始 HTML 只存在属性里，不进入 ProseMirror
// schema，展开/折叠不影响内容。用户显式编辑时替换为 emailQuoteEdit
// 包装节点，内部才按邮件 schema 解析（接受保真度下降）。

import {
  Node,
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  mergeAttributes,
  type Editor,
  type NodeViewProps,
} from '@tiptap/react'
import {
  DOMParser as PMDOMParser,
  DOMSerializer,
  type Node as PMNode,
} from '@tiptap/pm/model'
import type { JSX } from 'react'
import {
  applyQuoteImageSources,
  restoreQuoteImageCids,
} from './quote-images'

export interface EmailQuoteOptions {
  /** cid → data URL；仅本端渲染，不写入节点属性。 */
  quoteImages: Record<string, string>
}

interface QuoteAttrs {
  quoteId: string
  sourceRef: string
  header: string
  html: string
  collapsed: boolean
  edited: boolean
  htmlOmitted: boolean
}

function quoteAttributes() {
  return {
    quoteId: {
      default: '',
      parseHTML: (element: HTMLElement) =>
        element.getAttribute('data-quote-id') ?? '',
      renderHTML: (attributes: Record<string, unknown>) =>
        attributes['quoteId']
          ? { 'data-quote-id': String(attributes['quoteId']) }
          : {},
    },
    sourceRef: {
      default: '',
      parseHTML: (element: HTMLElement) =>
        element.getAttribute('data-quote-source') ?? '',
      renderHTML: (attributes: Record<string, unknown>) =>
        attributes['sourceRef']
          ? { 'data-quote-source': String(attributes['sourceRef']) }
          : {},
    },
    header: {
      default: '',
      parseHTML: (element: HTMLElement) =>
        element.getAttribute('data-quote-header') ?? '',
      renderHTML: (attributes: Record<string, unknown>) => ({
        'data-quote-header': String(attributes['header'] ?? ''),
      }),
    },
    html: {
      default: '',
      parseHTML: (element: HTMLElement) =>
        element.getAttribute('data-quote-html') ?? '',
      renderHTML: (attributes: Record<string, unknown>) => ({
        'data-quote-html': String(attributes['html'] ?? ''),
      }),
    },
    collapsed: {
      default: true,
      parseHTML: (element: HTMLElement) =>
        element.getAttribute('data-quote-collapsed') !== 'false',
      renderHTML: (attributes: Record<string, unknown>) => ({
        'data-quote-collapsed':
          attributes['collapsed'] === false ? 'false' : 'true',
      }),
    },
    edited: {
      default: false,
      parseHTML: (element: HTMLElement) =>
        element.getAttribute('data-quote-edited') === 'true',
      renderHTML: (attributes: Record<string, unknown>) => ({
        'data-quote-edited': attributes['edited'] === true ? 'true' : 'false',
      }),
    },
    htmlOmitted: {
      default: false,
      parseHTML: (element: HTMLElement) =>
        element.getAttribute('data-quote-html-omitted') === 'true',
      renderHTML: (attributes: Record<string, unknown>) => ({
        'data-quote-html-omitted':
          attributes['htmlOmitted'] === true ? 'true' : 'false',
      }),
    },
  }
}

export const EmailQuote = Node.create<EmailQuoteOptions>({
  name: 'emailQuote',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return { quoteImages: {} }
  },

  addAttributes() {
    return quoteAttributes()
  },

  parseHTML() {
    return [{ tag: 'div[data-email-quote]' }]
  },

  renderHTML({ HTMLAttributes }) {
    // 草稿格式：原文只放在 data-quote-html 属性里；发送时由
    // serializeComposeHtml 展开，避免 DOM 往返改写引用 HTML。
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-email-quote': '' }),
    ]
  },

  addNodeView() {
    return ReactNodeViewRenderer(EmailQuoteView, {
      // 只拦截按钮；其余事件交给编辑器处理光标进出。
      stopEvent: ({ event }) =>
        event.target instanceof HTMLElement &&
        Boolean(event.target.closest('[data-quote-action]')),
      // NodeView 内部由 React 更新，不需要 ProseMirror 重新解析。
      ignoreMutation: () => true,
    })
  },
})

export const EmailQuoteEdit = Node.create<EmailQuoteOptions>({
  name: 'emailQuoteEdit',
  group: 'block',
  content: 'block+',
  defining: true,
  selectable: false,

  addOptions() {
    return { quoteImages: {} }
  },

  addAttributes() {
    return quoteAttributes()
  },

  parseHTML() {
    return [{ tag: 'div[data-email-quote-edit]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-email-quote-edit': '' }),
      0,
    ]
  },

  addNodeView() {
    return ReactNodeViewRenderer(EmailQuoteEditView, {
      stopEvent: ({ event }) =>
        event.target instanceof HTMLElement &&
        Boolean(event.target.closest('[data-quote-action]')),
    })
  },
})

function EmailQuoteView({
  node,
  updateAttributes,
  editor,
  extension,
}: NodeViewProps): JSX.Element {
  const attrs = node.attrs as QuoteAttrs
  const images = (extension.options as EmailQuoteOptions).quoteImages ?? {}
  const collapsed = attrs.collapsed !== false
  const summary = quoteSummary(attrs.header)

  return (
    <NodeViewWrapper className="email-quote" contentEditable={false}>
      <div className="email-quote-bar">
        <button
          type="button"
          className="email-quote-toggle"
          data-quote-action=""
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => updateAttributes({ collapsed: !collapsed })}
        >
          <span className="email-quote-caret">{collapsed ? '▸' : '▾'}</span>
          {collapsed ? '显示引用内容' : '隐藏引用内容'}
          {collapsed && summary && (
            <span className="email-quote-summary">{summary}</span>
          )}
        </button>
        <button
          type="button"
          className="email-quote-edit"
          data-quote-action=""
          disabled={attrs.htmlOmitted}
          title={
            attrs.htmlOmitted
              ? '引用内容过大，未载入原文，无法编辑'
              : '编辑引用内容（可能降低格式保真度）'
          }
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => enterQuoteEdit(editor, attrs.quoteId, images)}
        >
          编辑引用内容
        </button>
      </div>
      {!collapsed && (
        <div className="email-quote-content">
          <QuoteHeader text={attrs.header} />
          <blockquote
            className="email-quote-body"
            // 内容来自 mail.body 的清洗结果；图片 cid 用本端 data URL 还原。
            dangerouslySetInnerHTML={{
              __html: renderQuoteHtml(attrs.html, images),
            }}
          />
        </div>
      )}
    </NodeViewWrapper>
  )
}

function EmailQuoteEditView({
  node,
  editor,
  extension,
}: NodeViewProps): JSX.Element {
  const attrs = node.attrs as QuoteAttrs
  const images = (extension.options as EmailQuoteOptions).quoteImages ?? {}
  return (
    <NodeViewWrapper
      className="email-quote email-quote-editing"
      data-quote-edit-id={attrs.quoteId}
    >
      <div className="email-quote-bar" contentEditable={false}>
        <span className="email-quote-editing-label">
          编辑引用内容（原有格式可能丢失）
        </span>
        <button
          type="button"
          className="email-quote-edit"
          data-quote-action=""
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => finishQuoteEdit(editor, attrs.quoteId, true, images)}
        >
          完成编辑
        </button>
        <button
          type="button"
          className="email-quote-cancel"
          data-quote-action=""
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => finishQuoteEdit(editor, attrs.quoteId, false, images)}
        >
          取消
        </button>
      </div>
      <NodeViewContent className="email-quote-editable" />
    </NodeViewWrapper>
  )
}

function QuoteHeader({ text }: { text: string }): JSX.Element {
  const lines = text.split('\n')
  return (
    <div className="email-quote-header">
      {lines.map((line, index) => (
        <span key={`${index}-${line}`}>
          {index > 0 && <br />}
          {line}
        </span>
      ))}
    </div>
  )
}

function quoteSummary(header: string): string {
  const from = /发件人：(.+)/.exec(header)?.[1]?.trim()
  const date = /时间：(.+)/.exec(header)?.[1]?.trim()
  return [from, date].filter(Boolean).join(' · ')
}

/** 展示用：把 cid: 图片换成本端 data URL；不改写节点里的原文。 */
function renderQuoteHtml(
  html: string,
  images: Record<string, string>,
): string {
  if (!html) return '<p></p>'
  if (!Object.keys(images).length) return html
  const doc = new DOMParser().parseFromString('<div></div>', 'text/html')
  const container = doc.createElement('div')
  container.innerHTML = html
  for (const image of container.querySelectorAll('img')) {
    const src = image.getAttribute('src') ?? ''
    if (!/^cid:/i.test(src)) continue
    const cid = src.slice(4)
    const dataUrl = images[cid] ?? images[cid.toLowerCase()]
    if (dataUrl) {
      image.setAttribute('src', dataUrl)
    } else {
      image.removeAttribute('src')
      image.setAttribute('alt', image.getAttribute('alt') || '图片未显示')
    }
  }
  return container.innerHTML
}

// ─── 节点查找与状态切换 ─────────────────────────────────────────────

interface NodeRange {
  node: PMNode
  from: number
  to: number
}

function findNodeRange(
  doc: PMNode,
  typeName: string,
  quoteId: string,
): NodeRange | null {
  let found: NodeRange | null = null
  doc.descendants((node, pos) => {
    if (found) return false
    if (node.type.name === typeName && node.attrs['quoteId'] === quoteId) {
      found = { node, from: pos, to: pos + node.nodeSize }
      return false
    }
    return true
  })
  return found
}

export function enterQuoteEdit(
  editor: Editor,
  quoteId: string,
  images: Record<string, string> = {},
): void {
  const editType = editor.schema.nodes['emailQuoteEdit']
  if (!editType) return
  const range = findNodeRange(editor.state.doc, 'emailQuote', quoteId)
  if (!range) return
  const attrs = range.node.attrs as QuoteAttrs
  if (!attrs.html) return

  const container = document.createElement('div')
  container.innerHTML = attrs.html
  applyQuoteImageSources(container, images)
  const parsed = PMDOMParser.fromSchema(editor.schema).parse(container)
  const content =
    parsed.content.size > 0
      ? parsed.content
      : editor.schema.nodes['paragraph']?.create() ?? parsed.content

  const editNode = editType.create(
    {
      quoteId: attrs.quoteId,
      sourceRef: attrs.sourceRef,
      header: attrs.header,
      html: attrs.html,
      collapsed: false,
      edited: attrs.edited,
      htmlOmitted: false,
    },
    content,
  )
  // 整段替换是一个事务，撤销可一次还原。
  editor.view.dispatch(editor.state.tr.replaceWith(range.from, range.to, editNode))
}

export function finishQuoteEdit(
  editor: Editor,
  quoteId: string,
  save: boolean,
  images: Record<string, string> = {},
): void {
  const quoteType = editor.schema.nodes['emailQuote']
  if (!quoteType) return
  const range = findNodeRange(editor.state.doc, 'emailQuoteEdit', quoteId)
  if (!range) return
  const attrs = range.node.attrs as QuoteAttrs

  let html = attrs.html
  let edited = attrs.edited
  if (save) {
    const container = document.createElement('div')
    container.appendChild(
      DOMSerializer.fromSchema(editor.schema).serializeFragment(
        range.node.content,
      ),
    )
    restoreQuoteImageCids(container, images)
    html = container.innerHTML
    edited = true
  }

  const quoteNode = quoteType.create({
    quoteId: attrs.quoteId,
    sourceRef: attrs.sourceRef,
    header: attrs.header,
    html,
    collapsed: false,
    edited,
    htmlOmitted: false,
  })
  editor.view.dispatch(
    editor.state.tr.replaceWith(range.from, range.to, quoteNode),
  )
}
