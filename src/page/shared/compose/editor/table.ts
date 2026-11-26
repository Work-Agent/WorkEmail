// ─── 表格扩展 ───────────────────────────────────────────────────────
//
// 在 TipTap 默认表格上补充邮件常用属性：内联边框/底纹、宽高。
// 这样粘贴 Excel/Word 表格时，单元格样式不会在 schema 里被丢掉。

import { TableCell, TableHeader } from '@tiptap/extension-table'

/** 新插入单元格的默认内联样式；邮件客户端不加载外部 CSS。 */
export const TABLE_CELL_STYLE = 'border:1px solid #d4d4d8;padding:4px 6px;'

function cellStyleAttribute() {
  return {
    style: {
      default: TABLE_CELL_STYLE,
      parseHTML: (element: HTMLElement) =>
        element.getAttribute('style') ?? TABLE_CELL_STYLE,
      renderHTML: (attributes: Record<string, unknown>) => ({
        style: String(attributes['style'] ?? TABLE_CELL_STYLE),
      }),
    },
    bgcolor: {
      default: null,
      parseHTML: (element: HTMLElement) => element.getAttribute('bgcolor'),
      renderHTML: (attributes: Record<string, unknown>) =>
        attributes['bgcolor']
          ? { bgcolor: String(attributes['bgcolor']) }
          : {},
    },
    width: {
      default: null,
      parseHTML: (element: HTMLElement) => element.getAttribute('width'),
      renderHTML: (attributes: Record<string, unknown>) =>
        attributes['width'] ? { width: String(attributes['width']) } : {},
    },
    height: {
      default: null,
      parseHTML: (element: HTMLElement) => element.getAttribute('height'),
      renderHTML: (attributes: Record<string, unknown>) =>
        attributes['height'] ? { height: String(attributes['height']) } : {},
    },
  }
}

export const MailTableCell = TableCell.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...cellStyleAttribute(),
    }
  },
})

export const MailTableHeader = TableHeader.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...cellStyleAttribute(),
    }
  },
})
