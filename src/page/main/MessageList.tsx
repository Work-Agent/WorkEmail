// ─── 邮件列表与搜索 ─────────────────────────────────────────────────

import { useEffect, useRef, useState, type JSX } from 'react'
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Download,
  Forward,
  Loader2,
  Mail,
  MailCheck,
  MailOpen,
  Paperclip,
  RefreshCw,
  Reply,
  Search,
  SlidersHorizontal,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import type {
  BodySyncPlan,
  BodySyncProgress,
  BodySyncScope,
  MailSummary,
} from '../shared/types'

/** 搜索条件；日期为 YYYY-MM-DD，空串表示不限。结束日期含当天。 */
export interface SearchFilters {
  from: string
  since: string
  before: string
  unreadOnly: boolean
  hasAttachments: boolean
}

interface MessageListProps {
  items: MailSummary[]
  loading: boolean
  error: string
  /** 已发送/草稿列表：显示收件人而不是发件人。 */
  showRecipients: boolean
  searching: boolean
  query: string
  from: string
  since: string
  before: string
  unreadOnly: boolean
  hasAttachments: boolean
  /** 本地还有分页，或服务器上还有更早的邮件可补。 */
  hasMore: boolean
  syncing: boolean
  /** 是否显示「全部已读」按钮（仅收件箱）。 */
  showMarkAllRead: boolean
  /** 「全部已读」执行中。 */
  markingAllRead: boolean
  /** 当前文件夹进行中的正文同步；其他文件夹的任务不在这里显示。 */
  bodySync: BodySyncProgress | null
  bodyPlan: BodySyncPlan | null
  bodyPlanLoading: boolean
  emptyText: string
  onSearch(query: string, filters: SearchFilters): void
  onClearSearch(): void
  onRefresh(): void
  onMarkAllRead(): void
  onPlanBodies(): void
  onSyncBodies(scope: BodySyncScope): void
  onCancelBodySync(): void
  onLoadMore(): void
  onOpen(item: MailSummary): void
  onReply(item: MailSummary): void
  onForward(item: MailSummary): void
  onToggleRead(item: MailSummary): void
  onToggleFlag(item: MailSummary): void
  onDelete(item: MailSummary): void
}

export function MessageList({
  items,
  loading,
  error,
  showRecipients,
  searching,
  query,
  from,
  since,
  before,
  unreadOnly,
  hasAttachments,
  hasMore,
  syncing,
  showMarkAllRead,
  markingAllRead,
  bodySync,
  bodyPlan,
  bodyPlanLoading,
  emptyText,
  onSearch,
  onClearSearch,
  onRefresh,
  onMarkAllRead,
  onPlanBodies,
  onSyncBodies,
  onCancelBodySync,
  onLoadMore,
  onOpen,
  onReply,
  onForward,
  onToggleRead,
  onToggleFlag,
  onDelete,
}: MessageListProps): JSX.Element {
  const [text, setText] = useState(query)
  const [fromText, setFromText] = useState(from)
  const [sinceDate, setSinceDate] = useState(since)
  const [beforeDate, setBeforeDate] = useState(before)
  const [onlyUnread, setOnlyUnread] = useState(unreadOnly)
  const [onlyAttachments, setOnlyAttachments] = useState(hasAttachments)
  // 高级条件默认收起；已有生效条件时展开，避免条件被藏起来。
  const [filtersOpen, setFiltersOpen] = useState(
    Boolean(from || since || before || unreadOnly || hasAttachments),
  )
  const [bodyDialogOpen, setBodyDialogOpen] = useState(false)
  const bodyWasRunning = useRef(false)
  const activeFilterCount =
    (fromText.trim() ? 1 : 0) +
    (sinceDate ? 1 : 0) +
    (beforeDate ? 1 : 0) +
    (onlyUnread ? 1 : 0) +
    (onlyAttachments ? 1 : 0)

  // 任务结束（含停止/失败）后自动收起进度弹窗；任务期间允许关闭并后台继续。
  useEffect(() => {
    const running =
      bodySync?.type === 'running' || bodySync?.type === 'cancelling'
    if (running) {
      bodyWasRunning.current = true
      return
    }
    if (bodyWasRunning.current) {
      bodyWasRunning.current = false
      setBodyDialogOpen(false)
    }
  }, [bodySync])

  useEffect(() => {
    setText(query)
    setFromText(from)
    setSinceDate(since)
    setBeforeDate(before)
    setOnlyUnread(unreadOnly)
    setOnlyAttachments(hasAttachments)
  }, [query, from, since, before, unreadOnly, hasAttachments])

  function resetInputs(): void {
    setText('')
    setFromText('')
    setSinceDate('')
    setBeforeDate('')
  }

  function submit(): void {
    const value = text.trim()
    const sender = fromText.trim()
    if (
      !value &&
      !sender &&
      !sinceDate &&
      !beforeDate &&
      !onlyUnread &&
      !onlyAttachments
    ) {
      onClearSearch()
      return
    }
    onSearch(value, {
      from: sender,
      since: sinceDate,
      before: beforeDate,
      unreadOnly: onlyUnread,
      hasAttachments: onlyAttachments,
    })
  }

  return (
    <section className="mail-list-panel">
      <div className="list-toolbar">
        <div className="list-toolbar-main">
          <div className="search-box">
            <Search size={14} />
            <input
              className="search-input"
              value={text}
              placeholder="搜索主题或正文…"
              spellCheck={false}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') submit()
                if (event.key === 'Escape') {
                  resetInputs()
                  onClearSearch()
                }
              }}
            />
            {(searching || text || activeFilterCount > 0) && (
              <button
                type="button"
                className="icon-btn"
                title="清除搜索"
                onClick={() => {
                  resetInputs()
                  onClearSearch()
                }}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="btn"
            onClick={submit}
            disabled={loading}
          >
            <Search size={13} />
            搜索
          </button>
          <button
            type="button"
            className={`btn btn-ghost filter-toggle${
              filtersOpen ? ' is-open' : ''
            }${activeFilterCount > 0 ? ' has-filters' : ''}`}
            title={filtersOpen ? '收起筛选' : '更多筛选'}
            aria-expanded={filtersOpen}
            aria-controls="mail-search-filters"
            onClick={() => setFiltersOpen((open) => !open)}
          >
            <SlidersHorizontal size={14} />
            筛选
            {activeFilterCount > 0 && (
              <span className="filter-count">{activeFilterCount}</span>
            )}
          </button>
          <span className="toolbar-spacer" />
          {bodySync ? (
            <button
              type="button"
              className="btn btn-ghost"
              title="查看正文同步进度"
              aria-haspopup="dialog"
              onClick={() => setBodyDialogOpen(true)}
            >
              <Loader2 size={14} className="spin" />
              正文 {bodySync.done}/{bodySync.total}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost"
              title="同步邮件正文"
              onClick={() => {
                setBodyDialogOpen(true)
                onPlanBodies()
              }}
            >
              <Download size={14} />
              正文
            </button>
          )}
          {showMarkAllRead && (
            <button
              type="button"
              className="btn btn-ghost"
              title="将收件箱的全部未读邮件标为已读"
              onClick={onMarkAllRead}
              disabled={markingAllRead || syncing}
            >
              {markingAllRead ? (
                <Loader2 size={14} className="spin" />
              ) : (
                <MailCheck size={14} />
              )}
              {markingAllRead ? '标记中' : '全部已读'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost"
            title="同步当前文件夹"
            onClick={onRefresh}
            disabled={syncing}
          >
            <RefreshCw size={14} className={syncing ? 'spin' : undefined} />
            {syncing ? '同步中' : '同步'}
          </button>
        </div>

        {filtersOpen && (
          <div className="list-toolbar-filters" id="mail-search-filters">
            <label className="filter-box">
              <AtSign size={13} />
              <input
                className="filter-input"
                value={fromText}
                placeholder="发件人"
                spellCheck={false}
                onChange={(event) => setFromText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submit()
                  if (event.key === 'Escape') {
                    resetInputs()
                    onClearSearch()
                  }
                }}
              />
            </label>
            <div className="date-range">
              <label className="date-filter">
                从
                <input
                  type="date"
                  value={sinceDate}
                  max={beforeDate || undefined}
                  onChange={(event) => setSinceDate(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') submit()
                  }}
                />
              </label>
              <label className="date-filter">
                到
                <input
                  type="date"
                  value={beforeDate}
                  min={sinceDate || undefined}
                  onChange={(event) => setBeforeDate(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') submit()
                  }}
                />
              </label>
            </div>
            <label className="toolbar-check">
              <input
                type="checkbox"
                checked={onlyUnread}
                onChange={(event) => setOnlyUnread(event.target.checked)}
              />
              未读
            </label>
            <label className="toolbar-check">
              <input
                type="checkbox"
                checked={onlyAttachments}
                onChange={(event) => setOnlyAttachments(event.target.checked)}
              />
              有附件
            </label>
          </div>
        )}
      </div>

      {error && <div className="notice danger list-notice">{error}</div>}

      <div className="mail-rows">
        {loading && items.length === 0 && (
          <div className="list-empty">正在加载邮件…</div>
        )}
        {!loading && items.length === 0 && (
          <div className="list-empty">{emptyText}</div>
        )}
        {items.map((item) => (
          <article
            key={item.ref}
            className={`mail-row${item.unread ? ' unread' : ''}`}
            onClick={() => onOpen(item)}
          >
            <div className="mail-row-main">
              <div className="mail-row-line">
                <span
                  className="mail-row-from"
                  title={
                    showRecipients
                      ? recipientLabel(item)
                      : item.from.name || item.from.addr
                  }
                >
                  {showRecipients
                    ? recipientLabel(item)
                    : item.from.name || item.from.addr}
                </span>
                <span className="mail-row-date">{formatListDate(item.date)}</span>
              </div>
              <div className="mail-row-subject">
                {item.subject || '(无主题)'}
                {item.hasAttachment && (
                  <Paperclip size={12} className="mail-row-clip" />
                )}
              </div>
              {item.snippet && (
                <div className="mail-row-snippet">{item.snippet}</div>
              )}
            </div>

            <div className="mail-row-actions" onClick={(event) => event.stopPropagation()}>
              <button
                type="button"
                className={`icon-btn${item.flagged ? ' is-flagged' : ''}`}
                title={item.flagged ? '取消星标' : '加星标'}
                onClick={() => onToggleFlag(item)}
              >
                <Star size={14} fill={item.flagged ? 'currentColor' : 'none'} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="回复"
                onClick={() => onReply(item)}
              >
                <Reply size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="转发"
                onClick={() => onForward(item)}
              >
                <Forward size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title={item.unread ? '标记为已读' : '标记为未读'}
                onClick={() => onToggleRead(item)}
              >
                {item.unread ? <MailOpen size={14} /> : <Mail size={14} />}
              </button>
              <button
                type="button"
                className="icon-btn danger"
                title="删除"
                onClick={() => onDelete(item)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </article>
        ))}
      </div>

      {items.length > 0 && (
        <div className="list-footer">
          {hasMore ? (
            <button
              type="button"
              className="btn"
              disabled={loading}
              onClick={onLoadMore}
            >
              {loading ? '加载中…' : '加载更多'}
              <ArrowDown size={13} />
            </button>
          ) : (
            <span className="list-end">
              共 {items.length} 封
              <ArrowUp size={12} />
            </span>
          )}
        </div>
      )}

      {bodyDialogOpen && (
        <div
          className="link-overlay"
          role="dialog"
          aria-modal="true"
          onClick={() => setBodyDialogOpen(false)}
        >
          <div
            className="link-dialog"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="link-title">
              <Download size={14} />
              <span>同步邮件正文</span>
            </div>
            {bodySync ? (
              <>
                <div className="body-intro">
                  {bodySync.type === 'cancelling'
                    ? '正在停止，当前这封完成后结束。'
                    : '正在下载当前文件夹中缺少正文的邮件，可随时停止。'}
                </div>
                <div className="body-progress">
                  <div className="body-progress-line">
                    <span>
                      {bodySync.done}/{bodySync.total}
                    </span>
                    <span>{progressPercent(bodySync)}%</span>
                  </div>
                  <div className="body-progress-track">
                    <span
                      style={{ width: `${progressPercent(bodySync)}%` }}
                    />
                  </div>
                  {bodySync.failed > 0 && (
                    <div className="body-hint">
                      已有 {bodySync.failed} 封失败，其余邮件继续处理。
                    </div>
                  )}
                </div>
                <div className="link-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={bodySync.type === 'cancelling'}
                    onClick={onCancelBodySync}
                  >
                    {bodySync.type === 'cancelling'
                      ? '停止中…'
                      : '停止'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="body-intro">
                  只为当前文件夹中还没有正文的邮件下载；已有正文的会跳过。下载后可离线阅读并参与正文搜索。
                </div>
                <div className="move-list">
                  {bodyPlanLoading && (
                    <div className="move-empty">
                      正在统计待同步邮件…
                    </div>
                  )}
                  {!bodyPlanLoading && !bodyPlan && (
                    <div className="move-empty">
                      读取待同步数量失败，请重试。
                    </div>
                  )}
                  {!bodyPlanLoading && bodyPlan && (
                    <>
                      <button
                        type="button"
                        className="move-item body-sync-option"
                        disabled={bodyPlan.recent50 === 0}
                        onClick={() => onSyncBodies('recent50')}
                      >
                        最近 50 封
                        <span className="body-sync-count">
                          {bodyPlan.recent50 === 0
                            ? '已全部缓存'
                            : `待同步 ${bodyPlan.recent50} 封`}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="move-item body-sync-option"
                        disabled={bodyPlan.recent200 === 0}
                        onClick={() => onSyncBodies('recent200')}
                      >
                        最近 200 封
                        <span className="body-sync-count">
                          {bodyPlan.recent200 === 0
                            ? '已全部缓存'
                            : `待同步 ${bodyPlan.recent200} 封`}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="move-item body-sync-option"
                        disabled={bodyPlan.all === 0}
                        onClick={() => onSyncBodies('all')}
                      >
                        全部本地邮件
                        <span className="body-sync-count">
                          {bodyPlan.all === 0
                            ? '已全部缓存'
                            : `待同步 ${bodyPlan.all} 封`}
                        </span>
                      </button>
                    </>
                  )}
                </div>
                {!bodyPlanLoading && bodyPlan && bodyPlan.all > 0 && (
                  <div className="body-hint">
                    {bodyPlan.all > 200
                      ? '全部下载可能需要较长时间，可随时停止；已下载的正文会保留。'
                      : '下载会包含邮件内的图片，单封上限 5MB。'}
                  </div>
                )}
                {!bodyPlanLoading &&
                  bodyPlan &&
                  bodyPlan.recent50 === 0 &&
                  bodyPlan.recent200 === 0 &&
                  bodyPlan.all === 0 && (
                    <div className="body-hint">
                      当前文件夹的邮件都已缓存正文。
                    </div>
                  )}
                <div className="link-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setBodyDialogOpen(false)}
                  >
                    关闭
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

/** 已发送/草稿列出全部收件人；有姓名用姓名，没有姓名时退回地址。 */
function recipientLabel(item: MailSummary): string {
  if (item.to.length === 0) return '(无收件人)'
  return item.to.map((address) => address.name || address.addr).join(', ')
}

function progressPercent(progress: BodySyncProgress): number {
  if (progress.total <= 0) return 0
  return Math.min(
    100,
    Math.round((progress.done / progress.total) * 100),
  )
}

function formatListDate(value: number): string {
  if (!value) return ''
  const date = new Date(value)
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
    })
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
    })
  }
  return date.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}
