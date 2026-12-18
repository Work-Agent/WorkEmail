// ─── 写信与内嵌图片上限 ─────────────────────────────────────────────
//
// 编辑器插图、助手草稿与发信共用同一组上限，并与阅读侧单张 5 MB、
// 单封 20 MB 的预算保持一致；图片数量不设上限。草稿正文以 data URL 保存图片，base64
// 会增加约三分之一体积，因此正文 HTML 上限单独放宽到 32 MB。

/** 单张内嵌图片字节上限。 */
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024
/** 单封邮件内嵌图片总字节上限。 */
export const MAX_INLINE_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024
/** 正文 HTML 上限（含草稿里的 data URL 图片）。 */
export const MAX_BODY_HTML_BYTES = 32 * 1024 * 1024
/** 草稿正文上限；与编辑器、发信保持一致。 */
export const MAX_DRAFT_HTML_BYTES = MAX_BODY_HTML_BYTES
