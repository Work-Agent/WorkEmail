// ─── 旧缓存正文回填 ─────────────────────────────────────────────────
//
// 早期版本只把 text/plain part 写入 body_text，HTML-only 邮件的
// body_text 是空串。cache 文件里仍然有 html，启动时在本地补一份纯文本，
// 不访问 IMAP；补写会同时更新 snippet 与全文索引。

import { textOfHtml } from './body-view'
import { sanitizeEmailHtml } from './mime/sanitize'
import type { BodyCacheLike } from './store/body-cache'
import type { MailStore } from './store/store'

/** 每批读取的缺失行数；整批失败时退出，避免反复读同一批。 */
const BATCH_SIZE = 20

export async function backfillLegacyBodyText(
  store: MailStore,
  bodyCache: BodyCacheLike,
  log: (message: string) => void = () => undefined,
): Promise<void> {
  let filled = 0
  for (;;) {
    const rows = await store.listMessagesMissingBodyText(BATCH_SIZE)
    if (rows.length === 0) break
    let progressed = 0
    for (const row of rows) {
      const ref = {
        accountId: row.accountId,
        folder: row.folder,
        uid: row.uid,
      }
      const cached = await bodyCache.read(ref, row.uidValidity)
      if (!cached?.html) continue
      const sanitized = sanitizeEmailHtml(cached.html, {
        inlineImages: cached.inlineImages ?? [],
        inlineImagesSkipped: cached.inlineImagesSkipped ?? [],
      })
      const text = sanitized.html ? textOfHtml(sanitized.html) : ''
      if (!text) continue
      await store.setBodyText(ref, text)
      filled += 1
      progressed += 1
    }
    // 本批没有任何进展（cache 缺失或 HTML 清洗后无文本）就结束；
    // 这些邮件留待下次打开时重新拉取。
    if (rows.length < BATCH_SIZE || progressed === 0) break
  }
  if (filled > 0) {
    log(`旧缓存正文回填完成：${filled} 封`)
  }
}
