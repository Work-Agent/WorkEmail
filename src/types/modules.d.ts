// 第三方模块补充声明（仅 html-to-text 未自带类型）。

declare module 'html-to-text' {
  export interface HtmlToTextOptions {
    wordwrap?: number | false | null
    selectors?: Array<{
      selector: string
      format?: string
      options?: Record<string, unknown>
    }>
    preserveNewlines?: boolean
    [key: string]: unknown
  }

  export function htmlToText(
    html: string,
    options?: HtmlToTextOptions,
  ): string
}
