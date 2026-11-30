// ─── 写信/回复/转发面板 ─────────────────────────────────────────────
//
// 附件只保存宿主签发的不透明 token；页面不读取文件内容，也不持有绝对
// 路径，大小与类型校验最终由逻辑层执行。

import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type JSX,
} from 'react'
import {
  ChevronDown,
  CloudUpload,
  FilePlus2,
  Maximize2,
  Minimize2,
  Paperclip,
  Save,
  Send,
  Trash2,
  X,
} from 'lucide-react'
import { formatSize, fileTokenOf } from '../../../shared/page-client'
import { mailApi } from '../api'
import {
  RichTextEditor,
  type RichTextEditorHandle,
} from './editor/RichTextEditor'
import type {
  AccountInfo,
  ComposeAttachment,
  ComposeState,
  ContactRow,
} from '../types'

type AddressField = 'to' | 'cc' | 'bcc'

interface ComposePanelProps {
  /**
   * 内联模式：作为右侧主区域页面展示；
   * 默认 false 时渲染为覆盖全屏的弹窗（两种形式都保留，便于后续切换）。
   */
  inline?: boolean
  /** 提供后头部显示“弹窗 / 页面”切换按钮。 */
  onToggleLayout?(): void
  compose: ComposeState
  accounts: AccountInfo[]
  busy: boolean
  notice: { type: 'ok' | 'error'; text: string } | null
  onChange(patch: Partial<ComposeState>): void
  onClose(): void
  onSend(latestSendHtml: string, latestDraftHtml: string): void
  onSaveDraft(latestHtml: string): void
  /** 写入服务器草稿箱；与本地草稿相互独立。 */
  onSaveRemoteDraft(latestHtml: string): void
  onDeleteDraft(): void
}

export function ComposePanel({
  inline = false,
  onToggleLayout,
  compose,
  accounts,
  busy,
  notice,
  onChange,
  onClose,
  onSend,
  onSaveDraft,
  onSaveRemoteDraft,
  onDeleteDraft,
}: ComposePanelProps): JSX.Element {
  const fileInput = useRef<HTMLInputElement>(null)
  const editorRef = useRef<RichTextEditorHandle>(null)
  const [localError, setLocalError] = useState('')
  const [suggestions, setSuggestions] = useState<ContactRow[]>([])
  const [suggestField, setSuggestField] = useState<AddressField | null>(null)
  const [showCc, setShowCc] = useState(
    Boolean(compose.cc || compose.bcc),
  )
  const [dragging, setDragging] = useState(false)

  const sendable = accounts.filter(
    (account) => account.enabled && account.smtp,
  )

  useEffect(() => {
    if (!suggestField) {
      setSuggestions([])
      return
    }
    const value = compose[suggestField]
    const token = value.split(/[,;，；\n]/).pop()?.trim() ?? ''
    if (token.length < 1) {
      setSuggestions([])
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void mailApi.contacts
        .search(compose.accountId, token)
        .then((rows) => {
          if (!cancelled) setSuggestions(rows.slice(0, 8))
        })
        .catch(() => {
          if (!cancelled) setSuggestions([])
        })
    }, 180)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [suggestField, compose])

  function pickContact(field: AddressField, contact: ContactRow): void {
    const parts = compose[field].split(/[,;，；\n]/)
    parts[parts.length - 1] =
      contact.name
        ? `${contact.name} <${contact.email}>`
        : contact.email
    const next = parts
      .map((part) => part.trim())
      .filter(Boolean)
      .join(', ')
    onChange({ [field]: `${next}, ` } as Partial<ComposeState>)
    setSuggestField(null)
    setSuggestions([])
  }

  async function addFiles(files: FileList | File[]): Promise<void> {
    const list = Array.from(files)
    if (list.length === 0) return
    const next: ComposeAttachment[] = [...compose.attachments]
    let failure = ''
    for (const file of list) {
      // 同一文件重复选择时按名称+大小去重，避免重复复制。
      if (
        next.some((item) => item.name === file.name && item.size === file.size)
      ) {
        continue
      }
      try {
        const imported = await fileTokenOf(file)
        next.push({
          token: imported.token,
          name: imported.name,
          size: imported.size,
        })
      } catch (cause) {
        failure = `无法添加「${file.name}」：${
          cause instanceof Error ? cause.message : '宿主未接受该文件'
        }`
      }
    }
    setLocalError(failure)
    onChange({ attachments: next })
  }

  function removeAttachment(token: string): void {
    onChange({
      attachments: compose.attachments.filter((item) => item.token !== token),
    })
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault()
    setDragging(false)
    if (event.dataTransfer?.files?.length) {
      void addFiles(event.dataTransfer.files)
    }
  }

  const totalBytes = compose.attachments.reduce(
    (sum, item) => sum + item.size,
    0,
  )
  const account = accounts.find((item) => item.id === compose.accountId)
  const noticeText = localError || notice?.text || ''

  const panel = (
    <section
      className={`compose-panel${inline ? ' compose-panel-inline' : ''}`}
    >
      <header className="compose-head">
        <h2 className="compose-title">
          {compose.mode === 'reply'
            ? '回复'
            : compose.mode === 'replyAll'
              ? '全部回复'
              : compose.mode === 'forward'
                ? '转发'
                : '写邮件'}
        </h2>
        <div className="compose-head-actions">
          {onToggleLayout && (
            <button
              type="button"
              className="icon-btn"
              title={inline ? '切换到弹窗' : '切换到页面'}
              disabled={busy}
              onClick={onToggleLayout}
            >
              {inline ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="关闭"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {(notice || localError) && (
        <div
          className={`notice${notice?.type === 'error' || localError ? ' danger' : ''}`}
        >
          <span>{noticeText}</span>
        </div>
      )}

      <div className="compose-fields">
        <label className="compose-field">
          <span className="compose-label">发件账号</span>
          <select
            className="input compose-input"
            value={compose.accountId}
            disabled={busy}
            onChange={(event) =>
              onChange({ accountId: event.target.value })
            }
          >
            {sendable.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label || item.email}
              </option>
            ))}
            {sendable.length === 0 && (
              <option value={compose.accountId}>
                没有可发信的账号
              </option>
            )}
          </select>
        </label>

        <AddressInput
          label="收件人"
          value={compose.to}
          disabled={busy}
          active={suggestField === 'to'}
          suggestions={suggestField === 'to' ? suggestions : []}
          onChange={(value) => onChange({ to: value })}
          onFocus={() => setSuggestField('to')}
          onBlur={() => setSuggestField(null)}
          onPick={(contact) => pickContact('to', contact)}
        />

        {!showCc && (
          <button
            type="button"
            className="compose-cc-toggle"
            onClick={() => setShowCc(true)}
          >
            <ChevronDown size={13} />
            添加抄送/密送
          </button>
        )}

        {showCc && (
          <>
            <AddressInput
              label="抄送"
              value={compose.cc}
              disabled={busy}
              active={suggestField === 'cc'}
              suggestions={suggestField === 'cc' ? suggestions : []}
              onChange={(value) => onChange({ cc: value })}
              onFocus={() => setSuggestField('cc')}
              onBlur={() => setSuggestField(null)}
              onPick={(contact) => pickContact('cc', contact)}
            />
            <AddressInput
              label="密送"
              value={compose.bcc}
              disabled={busy}
              active={suggestField === 'bcc'}
              suggestions={suggestField === 'bcc' ? suggestions : []}
              onChange={(value) => onChange({ bcc: value })}
              onFocus={() => setSuggestField('bcc')}
              onBlur={() => setSuggestField(null)}
              onPick={(contact) => pickContact('bcc', contact)}
            />
          </>
        )}

        <label className="compose-field">
          <span className="compose-label">主题</span>
          <input
            className="input compose-input"
            value={compose.subject}
            disabled={busy}
            spellCheck={false}
            onChange={(event) => onChange({ subject: event.target.value })}
          />
        </label>
      </div>

      <RichTextEditor
        ref={editorRef}
        initialHtml={compose.body}
        disabled={busy}
        quoteImages={compose.quoteImages}
        autoFocus
        onError={(message) => setLocalError(message)}
        placeholder={
          compose.mode === 'reply' || compose.mode === 'replyAll'
            ? '输入回复内容…'
            : compose.mode === 'forward'
              ? '输入转发说明…'
              : '正文…'
        }
        onChange={(body) => onChange({ body })}
      />

      <div
        className={`compose-attachments${dragging ? ' dragging' : ''}`}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <div className="compose-attach-head">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
          >
            <Paperclip size={13} />
            添加附件
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files) void addFiles(event.target.files)
              event.target.value = ''
            }}
          />
          <span className="compose-attach-hint">
            {compose.attachments.length > 0
              ? `${compose.attachments.length} 个附件 · ${formatSize(totalBytes)}`
              : '也可以把文件拖到这里'}
          </span>
        </div>
        {compose.attachments.length > 0 && (
          <ul className="compose-attach-list">
            {compose.attachments.map((item) => (
              <li key={item.token} className="compose-attach-item">
                <FilePlus2 size={13} />
                <span className="compose-attach-name" title={item.name}>
                  {item.name}
                </span>
                <span className="compose-attach-size">
                  {formatSize(item.size)}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  title="移除附件"
                  disabled={busy}
                  onClick={() => removeAttachment(item.token)}
                >
                  <X size={13} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <footer className="compose-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !account}
          onClick={() =>
            onSend(
              editorRef.current?.getSendHtml() ?? compose.body,
              editorRef.current?.getHTML() ?? compose.body,
            )
          }
          title={
            account
              ? '发送'
              : '请先在设置中配置 SMTP 服务器'
          }
        >
          <Send size={14} />
          {busy ? '发送中…' : '发送'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() =>
            onSaveDraft(editorRef.current?.getHTML() ?? compose.body)
          }
        >
          <Save size={14} />
          {compose.draftId ? '更新本地草稿' : '保存本地草稿'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          title="保存到服务器草稿箱"
          onClick={() =>
            onSaveRemoteDraft(editorRef.current?.getHTML() ?? compose.body)
          }
        >
          <CloudUpload size={14} />
          存云端草稿箱
        </button>
        {compose.draftId && (
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={onDeleteDraft}
          >
            <Trash2 size={14} />
            删除本地草稿
          </button>
        )}
        <span className="compose-hint">
          附件由宿主复制到插件临时区，发送时由逻辑层读取；发送成功后自动清理草稿。
        </span>
      </footer>
    </section>
  )

  return inline ? panel : <div className="compose-overlay">{panel}</div>
}

interface AddressInputProps {
  label: string
  value: string
  disabled: boolean
  active: boolean
  suggestions: ContactRow[]
  onChange(value: string): void
  onFocus(): void
  onBlur(): void
  onPick(contact: ContactRow): void
}

function AddressInput({
  label,
  value,
  disabled,
  active,
  suggestions,
  onChange,
  onFocus,
  onBlur,
  onPick,
}: AddressInputProps): JSX.Element {
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // 地址多时允许换行；高度随内容增长，超过上限后在框内滚动。
  useEffect(() => {
    const element = inputRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(Math.max(element.scrollHeight, 30), 92)}px`
  }, [value])

  return (
    <div className="compose-field compose-address">
      <span className="compose-label">{label}</span>
      <textarea
        ref={inputRef}
        className="input compose-input compose-address-input"
        value={value}
        rows={1}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        placeholder="姓名 <name@example.com>，多个用逗号分隔或换行"
        onChange={(event) => onChange(event.target.value)}
        onFocus={onFocus}
        onBlur={() => {
          // 让下拉项的 mousedown 先执行。
          window.setTimeout(onBlur, 120)
        }}
      />
      {active && suggestions.length > 0 && (
        <ul className="contact-suggest">
          {suggestions.map((contact) => (
            <li key={contact.id}>
              <button
                type="button"
                className="contact-suggest-item"
                onMouseDown={(event) => {
                  event.preventDefault()
                  onPick(contact)
                }}
              >
                <span className="contact-suggest-name">
                  {contact.name || contact.email}
                </span>
                {contact.name && (
                  <span className="contact-suggest-email">
                    {contact.email}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
