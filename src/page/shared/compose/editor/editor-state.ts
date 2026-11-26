// ─── 编辑器纯函数 ───────────────────────────────────────────────────
//
// 不依赖 DOM，Node 测试可直接导入；编辑器组件只负责把这里的结果接到 TipTap。

export const EMPTY_EDITOR_HTML = '<p></p>'

/**
 * 判断编辑器 HTML 是否为空。
 * TipTap 的空文档会序列化成空段落；引用、图片、表格、分隔线都算有内容。
 */
export function isEditorEmpty(html: string): boolean {
  const source = html.trim()
  if (!source) return true

  // 先移除只含空白、&nbsp; 或 <br> 的段落，再判断剩余结构。
  const withoutEmpty = source
    .replace(/<p>(?:\s|&nbsp;|<br\s*\/?>)*<\/p>/gi, '')
    .trim()
  if (!withoutEmpty) return true

  if (/<(img|table|hr|blockquote)\b/i.test(withoutEmpty)) return false
  if (/data-email-quote/i.test(withoutEmpty)) return false

  const text = withoutEmpty
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .trim()
  return text.length === 0
}

/** 纯文本按行转义后输出，保留换行；用于引用头等纯文本片段。 */
export function escapeTextWithBreaks(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    )
    .join('<br>')
}
