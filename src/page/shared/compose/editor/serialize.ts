// ─── 发送用 HTML 序列化 ─────────────────────────────────────────────
//
// 草稿用 Editor.getHTML() 保留 data-quote-*，方便重新打开；
// 发送用这里的序列化器展开引用，避免引用 HTML 被 DOM 往返改写，
// 并移除编辑器内部属性。

import { DOMSerializer, type Node as PMNode } from '@tiptap/pm/model'
import type { Editor } from '@tiptap/react'

const QUOTE_BODY_STYLE =
  'margin:0;padding:0 0 0 12px;border-left:2px solid #d4d4d8;color:#3f3f46'

interface QuoteAttributes {
  header?: string
  html?: string
  htmlOmitted?: boolean
}

export function serializeComposeHtml(editor: Editor): string {
  return serializeBlockNodes(editor.state.doc, editor)
}

function serializeBlockNodes(doc: PMNode, editor: Editor): string {
  const parts: string[] = []
  doc.forEach((node) => {
    parts.push(serializeBlock(node, editor))
  })
  return parts.join('')
}

function serializeBlock(node: PMNode, editor: Editor): string {
  if (node.type.name === 'emailQuote') {
    const attrs = node.attrs as QuoteAttributes
    return quoteShell(attrs.header ?? '', cleanQuoteHtml(attrs.html ?? ''))
  }
  if (node.type.name === 'emailQuoteEdit') {
    // 发送时仍停留在编辑态：去掉包装，内容按普通节点序列化。
    // 仍需还原远程图 data-remote-src 并清理编辑器内部属性。
    const attrs = node.attrs as QuoteAttributes
    return quoteShell(
      attrs.header ?? '',
      cleanQuoteHtml(serializeContentHtml(node, editor)),
    )
  }
  return serializeNodeHtml(node, editor)
}

function serializeNodeHtml(node: PMNode, editor: Editor): string {
  const serializer = DOMSerializer.fromSchema(editor.schema)
  const container = document.createElement('div')
  container.appendChild(serializer.serializeNode(node))
  return container.innerHTML
}

function serializeContentHtml(node: PMNode, editor: Editor): string {
  const serializer = DOMSerializer.fromSchema(editor.schema)
  const container = document.createElement('div')
  container.appendChild(serializer.serializeFragment(node.content))
  return container.innerHTML
}

function quoteShell(header: string, contentHtml: string): string {
  if (!contentHtml) {
    // 引用原文未载入时只输出引用头，不把“加载失败”占位发给收件人。
    return `<div class="mail-quote"><div class="mail-quote-header">${escapeTextWithBreaks(header)}</div></div>`
  }
  return (
    '<div class="mail-quote">' +
    `<div class="mail-quote-header">${escapeTextWithBreaks(header)}</div>` +
    `<blockquote class="mail-quote-body" style="${QUOTE_BODY_STYLE}">${contentHtml}</blockquote>` +
    '</div>'
  )
}

/** 引用 HTML 是阅读链路清洗过的结果，这里只做外发前的属性归一化。 */
export function cleanQuoteHtml(html: string): string {
  if (!html) return ''
  return html
    .replace(/<img\b[^>]*>/gi, restoreRemoteImage)
    .replace(/\sdata-(?:email-link|inline-cid|inline-state)="[^"]*"/gi, '')
    .replace(/\scontenteditable="[^"]*"/gi, '')
}

function restoreRemoteImage(tag: string): string {
  let next = tag
  const remote = /\sdata-remote-src="([^"]*)"/i.exec(next)
  if (remote) {
    const src = decodeAttribute(remote[1] ?? '')
    next = next.replace(/\sdata-remote-src="[^"]*"/i, '')
    next = next.replace(/\ssrc="[^"]*"/i, '')
    next = next.replace(/<img\b/i, `<img src="${escapeAttribute(src)}"`)
  }
  return next
    .replace(/\sdata-(?:email-link|inline-cid|inline-state)="[^"]*"/gi, '')
    .replace(/\scontenteditable="[^"]*"/gi, '')
}

export function escapeTextWithBreaks(text: string): string {
  return escapeHtml(text).replace(/\n/g, '<br>')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeAttribute(text: string): string {
  return escapeHtml(text)
}

/** 还原 sanitize-html 转义过的属性值，供正则改写远程图 src。 */
function decodeAttribute(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}
