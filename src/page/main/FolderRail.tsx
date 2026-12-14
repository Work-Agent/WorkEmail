// ─── 左侧账号/文件夹栏 ──────────────────────────────────────────────

import type { JSX } from 'react'
import {
  FileText,
  Folder,
  Inbox,
  Loader2,
  PenLine,
  RefreshCw,
  Send,
  Settings,
  Trash2,
  Users,
} from 'lucide-react'
import type { AccountInfo, FolderInfo } from '../shared/types'

export type Panel = 'mail' | 'contacts' | 'settings'

interface FolderRailProps {
  accounts: AccountInfo[]
  folders: Record<string, FolderInfo[]>
  selectedAccountId: string
  selectedFolder: string
  syncing: string[]
  panel: Panel
  draftsView: boolean
  composing: boolean
  draftCount: number
  onSelectFolder(accountId: string, folder: string): void
  onRefreshFolders(accountId: string): void
  onCompose(): void
  onDrafts(): void
  onPanel(panel: Panel): void
}

export function FolderRail({
  accounts,
  folders,
  selectedAccountId,
  selectedFolder,
  syncing,
  panel,
  draftsView,
  composing,
  draftCount,
  onSelectFolder,
  onRefreshFolders,
  onCompose,
  onDrafts,
  onPanel,
}: FolderRailProps): JSX.Element {
  return (
    <aside className="mail-rail">
      <div className="rail-head">
        <span className="rail-title">邮件</span>
        <div className="rail-head-actions">
          <button
            type="button"
            className={`btn btn-primary rail-compose${
              composing ? ' active' : ''
            }`}
            title="写邮件"
            aria-pressed={composing}
            onClick={onCompose}
          >
            <PenLine size={14} />
            写信
          </button>
        </div>
      </div>

      <div className="rail-scroll">
        {accounts.length === 0 && (
          <div className="rail-empty">还没有账号，请先在设置中添加。</div>
        )}
        {accounts.map((account) => {
          const list = sortFolders(folders[account.id] ?? [])
          // 草稿箱与写信都是独立视图：打开时账号与文件夹不再显示邮件选中态。
          const active =
            panel === 'mail' &&
            !draftsView &&
            !composing &&
            account.id === selectedAccountId
          return (
            <section className="rail-account" key={account.id}>
              <div className="rail-account-head">
                <button
                  type="button"
                  className={`rail-account-name${active ? ' active' : ''}`}
                  title={account.email}
                  onClick={() => onSelectFolder(account.id, 'INBOX')}
                >
                  <span>{account.label || account.email}</span>
                  {syncing.includes(account.id) && (
                    <Loader2 size={12} className="spin" />
                  )}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="刷新文件夹"
                  onClick={() => onRefreshFolders(account.id)}
                >
                  <RefreshCw size={13} />
                </button>
              </div>
              {!account.enabled && (
                <div className="rail-account-state">已停用</div>
              )}
              <div className="rail-folders">
                {list.map((folder) => {
                  // 未读优先显示为「未读/总数」；没有未读时只显示总数。
                  const total = Math.max(
                    folder.totalCount,
                    folder.unreadCount,
                  )
                  return (
                    <button
                      type="button"
                      key={folder.name}
                      className={`rail-folder${
                        active && folder.name === selectedFolder ? ' active' : ''
                      }`}
                      title={folder.name}
                      onClick={() => onSelectFolder(account.id, folder.name)}
                    >
                      {folderIcon(folder.name)}
                      <span className="rail-folder-name">
                        {displayFolderName(folder.name)}
                      </span>
                      {folder.unreadCount > 0 ? (
                        <span className="rail-count">
                          <strong className="rail-count-unread">
                            {folder.unreadCount}
                          </strong>
                          /{total}
                        </span>
                      ) : (
                        total > 0 && (
                          <span className="rail-count">{total}</span>
                        )
                      )}
                    </button>
                  )
                })}
                {list.length === 0 && (
                  <div className="rail-folder muted">尚未同步文件夹</div>
                )}
              </div>
            </section>
          )
        })}
      </div>

      <nav className="rail-nav">
        <button
          type="button"
          className={`rail-nav-item${
            panel === 'mail' && draftsView && !composing ? ' active' : ''
          }`}
          onClick={onDrafts}
        >
          <FileText size={15} />
          <span className="rail-nav-label">本地草稿</span>
          {draftCount > 0 && <span className="rail-count">{draftCount}</span>}
        </button>
        <button
          type="button"
          className={`rail-nav-item${
            panel === 'contacts' && !composing ? ' active' : ''
          }`}
          onClick={() => onPanel('contacts')}
        >
          <Users size={15} />
          联系人
        </button>
        <button
          type="button"
          className={`rail-nav-item${
            panel === 'settings' && !composing ? ' active' : ''
          }`}
          onClick={() => onPanel('settings')}
        >
          <Settings size={15} />
          设置
        </button>
      </nav>
    </aside>
  )
}

const SENT_PATTERN = /^(sent|sent items|sent mail|已发送|已发送邮件|寄件备份)$/i
const DRAFT_PATTERN = /^(drafts|草稿|草稿箱)$/i
const TRASH_PATTERN =
  /^(trash|deleted|deleted messages|deleted items|bin|已删除|已删除邮件|回收站|垃圾箱)$/i

/** 文件夹显示名：层级路径只取最后一段（INBOX 保持原样）。 */
export function displayFolderName(name: string): string {
  const parts = name.split(/[/.]/).filter(Boolean)
  return parts[parts.length - 1] ?? name
}

function folderIcon(name: string): JSX.Element {
  const leaf = displayFolderName(name)
  if (leaf.toUpperCase() === 'INBOX') return <Inbox size={14} />
  if (SENT_PATTERN.test(leaf)) return <Send size={14} />
  if (DRAFT_PATTERN.test(leaf)) return <FileText size={14} />
  if (TRASH_PATTERN.test(leaf)) return <Trash2 size={14} />
  return <Folder size={14} />
}

function sortFolders(folders: FolderInfo[]): FolderInfo[] {
  return [...folders].sort((a, b) => {
    const aInbox = a.name.toUpperCase() === 'INBOX' ? 0 : 1
    const bInbox = b.name.toUpperCase() === 'INBOX' ? 0 : 1
    return aInbox - bInbox || a.name.localeCompare(b.name)
  })
}
