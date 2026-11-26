// ─── 草稿列表 ───────────────────────────────────────────────────────
//
// 草稿存在本地 SQLite；发信成功后由写信面板删除，这里负责恢复与清理。

import type { JSX } from 'react'
import { ArrowLeft, FileText, Pencil, Paperclip, Trash2 } from 'lucide-react'
import { formatDate } from '../../shared/page-client'
import { formatAddressList } from '../shared/compose/compose'
import type { DraftRow } from '../shared/types'

interface DraftsViewProps {
  drafts: DraftRow[]
  loading: boolean
  onOpen(draft: DraftRow): void
  onDelete(draft: DraftRow): void
  onClose(): void
}

export function DraftsView({
  drafts,
  loading,
  onOpen,
  onDelete,
  onClose,
}: DraftsViewProps): JSX.Element {
  return (
    <section className="mail-list-panel">
      <div className="list-toolbar">
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          <ArrowLeft size={14} />
          返回邮件
        </button>
        <span className="toolbar-spacer" />
        <span className="panel-count">{drafts.length} 封草稿</span>
      </div>

      <div className="mail-rows">
        {loading && <div className="list-empty">正在加载草稿…</div>}
        {!loading && drafts.length === 0 && (
          <div className="list-empty">没有草稿</div>
        )}
        {drafts.map((draft) => (
          <article
            className="mail-row draft-row"
            key={draft.id}
            onClick={() => onOpen(draft)}
          >
            <div className="mail-row-main">
              <div className="mail-row-line">
                <span className="mail-row-from">
                  {draft.to.length > 0
                    ? formatAddressList(draft.to)
                    : '(无收件人)'}
                </span>
                <span className="mail-row-date">
                  {formatDate(draft.updatedAt)}
                </span>
              </div>
              <div className="mail-row-subject">
                {draft.subject || '(无主题)'}
                {draft.attachments.length > 0 && (
                  <>
                    <Paperclip size={12} className="mail-row-clip" />
                    <span className="draft-attach-count">
                      {draft.attachments.length}
                    </span>
                  </>
                )}
              </div>
              <div className="mail-row-snippet">
                <FileText size={12} />
                草稿
                {draft.bodyText
                  ? ` · ${draft.bodyText.slice(0, 80)}`
                  : draft.bodyHtml
                    ? ' · HTML 正文'
                    : ''}
              </div>
            </div>
            <div
              className="mail-row-actions"
              onClick={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                className="icon-btn"
                title="继续编辑"
                onClick={() => onOpen(draft)}
              >
                <Pencil size={14} />
              </button>
              <button
                type="button"
                className="icon-btn danger"
                title="删除草稿"
                onClick={() => onDelete(draft)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}
