// ─── 写信编辑器扩展 ─────────────────────────────────────────────────
//
// M1 只注册格式化所需扩展；表格、图片、引用分别在 M2/M3/M4 接入。
// StarterKit 3 已内置 Link / Underline / Gapcursor / ListKeymap / UndoRedo，
// 不要再单独注册，否则会报重复扩展名。

import type { Extensions } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import {
  BackgroundColor,
  Color,
  FontFamily,
  FontSize,
  TextStyle,
} from '@tiptap/extension-text-style'
import { TextAlign } from '@tiptap/extension-text-align'
import { Placeholder } from '@tiptap/extension-placeholder'
import { Image } from '@tiptap/extension-image'
import { Table, TableRow } from '@tiptap/extension-table'
import { EmailQuote, EmailQuoteEdit } from './EmailQuote'
import { RemoteImage } from './RemoteImage'
import { MailTableCell, MailTableHeader } from './table'

export interface ComposeExtensionOptions {
  placeholder?: string
  editable?: boolean
  /** 引用内嵌图 cid → data URL；只在 NodeView 展示时使用。 */
  quoteImages?: Record<string, string>
}

export function buildComposeExtensions(
  options: ComposeExtensionOptions = {},
): Extensions {
  void options.editable
  return [
    StarterKit.configure({
      // 邮件正文不需要代码块；保留行内 code 与其余块级能力。
      codeBlock: false,
      heading: { levels: [1, 2, 3] },
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        HTMLAttributes: {
          rel: 'noopener noreferrer',
          target: '_blank',
        },
        validate: (href: string) =>
          /^(?:https?:\/\/|mailto:|tel:)/i.test(href),
      },
    }),
    TextStyle,
    Color,
    BackgroundColor,
    FontFamily,
    FontSize,
    TextAlign.configure({
      types: ['heading', 'paragraph'],
    }),
    Placeholder.configure({
      placeholder: options.placeholder ?? '正文…',
      // 空段落显示占位符；引用块等 atom 节点不会触发。
      showOnlyWhenEditable: true,
    }),
    // 表格按邮件习惯输出内联边框，避免依赖收件客户端的外部样式。
    Table.configure({
      resizable: true,
      lastColumnResizable: true,
      allowTableNodeSelection: true,
      HTMLAttributes: {
        style: 'border-collapse: collapse;',
      },
    }),
    TableRow,
    MailTableHeader,
    MailTableCell,
    Image.configure({
      // 编辑期用 data URL，发送前由页面写入临时文件并换 cid。
      allowBase64: true,
      inline: false,
      // 右下角拖拽调整尺寸；宽高会写回节点属性，草稿和发送 HTML 都会保留。
      resize: {
        enabled: true,
        directions: ['bottom-right'],
        minWidth: 40,
        minHeight: 40,
        alwaysPreserveAspectRatio: true,
      },
      HTMLAttributes: {
        style: 'max-width:100%;height:auto;',
      },
    }),
    RemoteImage,
    EmailQuote.configure({
      quoteImages: options.quoteImages ?? {},
    }),
    EmailQuoteEdit.configure({
      quoteImages: options.quoteImages ?? {},
    }),
  ]
}
