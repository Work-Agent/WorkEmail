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
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ChevronDown,
  CircleAlert,
  CloudUpload,
  FilePlus2,
  Maximize2,
  Minimize2,
  Paperclip,
  Pencil,
  Save,
  Send,
  Trash2,
  X,
} from 'lucide-react'
import { formatSize, fileTokenOf } from '../../../shared/page-client'
import { isSmtpEnabled, type EmailAddress } from '../../../shared/types'
import { mailApi } from '../api'
import {
  formatAddressList,
  isValidEmailAddress,
  parseAddressText,
} from './compose'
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
  const [showCc, setShowCc] = useState(
    Boolean(compose.cc || compose.bcc),
  )
  const [dragging, setDragging] = useState(false)
  // 浮窗位置：null 表示默认居中；拖动后固定为视口坐标。
  const [floatPos, setFloatPos] = useState<{ x: number; y: number } | null>(
    null,
  )
  const [floatDragging, setFloatDragging] = useState(false)
  const floatRef = useRef<HTMLDivElement>(null)

  const sendable = accounts.filter(
    (account) => account.enabled && isSmtpEnabled(account),
  )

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

  // 拖动浮窗标题栏。位置直接写 DOM，松手后再同步回 React，
  // 避免每帧重渲染写正文编辑器。
  function startDrag(event: ReactPointerEvent<HTMLElement>): void {
    if (inline || event.button !== 0) return
    const target = event.target as HTMLElement
    // 标题栏里的按钮保持点击行为。
    if (target.closest('button, a, input, select, textarea, label')) return
    const node = floatRef.current
    if (!node) return
    event.preventDefault()
    const rect = node.getBoundingClientRect()
    const drag = {
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      x: rect.left,
      y: rect.top,
    }
    // 从居中布局切换为明确的视口坐标，视觉位置不变。
    setFloatPos({ x: rect.left, y: rect.top })
    setFloatDragging(true)
    const previousCursor = document.body.style.cursor
    document.body.style.cursor = 'move'

    let frame = 0
    const onMove = (moveEvent: PointerEvent): void => {
      drag.x = clampFloatX(drag.left + moveEvent.clientX - drag.startX, drag.width)
      drag.y = clampFloatY(drag.top + moveEvent.clientY - drag.startY)
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        const current = floatRef.current
        if (!current) return
        current.style.left = `${drag.x}px`
        current.style.top = `${drag.y}px`
      })
    }
    const finish = (): void => {
      if (frame) window.cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      window.removeEventListener('blur', finish)
      document.body.style.cursor = previousCursor
      setFloatDragging(false)
      setFloatPos({ x: drag.x, y: drag.y })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    // 拖到窗口外松开时恢复状态，避免浮窗卡在拖动中。
    window.addEventListener('blur', finish)
  }

  // 窗口缩放后把浮窗拉回可见范围，避免位置丢在视口外。
  useEffect(() => {
    if (!floatPos) return
    const onResize = (): void => {
      setFloatPos((current) => {
        if (!current) return current
        const width = floatRef.current?.offsetWidth ?? 0
        const x = clampFloatX(current.x, width)
        const y = clampFloatY(current.y)
        return x === current.x && y === current.y
          ? current
          : { x, y }
      })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [floatPos])

  const totalBytes = compose.attachments.reduce(
    (sum, item) => sum + item.size,
    0,
  )
  const account = accounts.find((item) => item.id === compose.accountId)
  // 与逻辑层 mail.send 保持一致：停用或未启用 SMTP 的账号不能发信。
  const canSend = Boolean(account?.enabled && isSmtpEnabled(account))
  const sendHint = !account
    ? '邮件账号不存在'
    : !account.enabled
      ? '该账号已停用，请先在设置中启用'
      : !isSmtpEnabled(account)
        ? '请先在设置中启用 SMTP 服务器'
        : '发送'
  const noticeText = localError || notice?.text || ''

  const panel = (
    <section
      className={`compose-panel${inline ? ' compose-panel-inline' : ''}`}
    >
      <header className="compose-head" onPointerDown={startDrag}>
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
            {/* 当前账号不可发信时仍显示它的状态，避免下拉框悄悄跳到别的账号。 */}
            {!sendable.some((item) => item.id === compose.accountId) &&
              (account ? (
                <option value={account.id} disabled>
                  {account.label || account.email}
                  {!account.enabled
                    ? '（已停用）'
                    : account.smtp
                      ? '（SMTP 已停用）'
                      : '（未配置 SMTP）'}
                </option>
              ) : (
                <option value={compose.accountId}>
                  没有可发信的账号
                </option>
              ))}
          </select>
        </label>

        <AddressInput
          label="收件人"
          value={compose.to}
          disabled={busy}
          accountId={compose.accountId}
          onChange={(value) => onChange({ to: value })}
          onError={setLocalError}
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
              accountId={compose.accountId}
              onChange={(value) => onChange({ cc: value })}
              onError={setLocalError}
            />
            <AddressInput
              label="密送"
              value={compose.bcc}
              disabled={busy}
              accountId={compose.accountId}
              onChange={(value) => onChange({ bcc: value })}
              onError={setLocalError}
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

      <footer className="compose-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !canSend}
          onClick={() => {
            const invalid = invalidAddressesOf(compose)
            if (invalid.length > 0) {
              setLocalError(
                `请修正邮箱地址：${invalid
                  .map((item) => item.addr)
                  .join('、')}`,
              )
              return
            }
            setLocalError('')
            onSend(
              editorRef.current?.getSendHtml() ?? compose.body,
              editorRef.current?.getHTML() ?? compose.body,
            )
          }}
          title={sendHint}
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

  if (inline) return panel
  return (
    <>
      {/* 拖动时铺一层透明遮罩，防止指针经过正文 iframe 时丢失移动事件。 */}
      {floatDragging && <div className="compose-drag-shield" />}
      <div
        ref={floatRef}
        className={`compose-float${floatPos ? ' is-positioned' : ''}${
          floatDragging ? ' is-dragging' : ''
        }`}
        style={floatPos ? { left: floatPos.x, top: floatPos.y } : undefined}
      >
        {panel}
      </div>
    </>
  )
}

/** 浮窗至少保留 80px 宽度在视口内，避免整窗拖出后找不回来。 */
function clampFloatX(value: number, width: number): number {
  return Math.min(Math.max(value, 80 - width), window.innerWidth - 80)
}

/** 纵向只允许标题栏在视口内移动，保证还能拖回来。 */
function clampFloatY(value: number): number {
  return Math.min(
    Math.max(value, 0),
    Math.max(0, window.innerHeight - 48),
  )
}

/**
 * 发送前集中检查收件人/抄送/密送的地址结构。
 * 地址框只负责把不合规项标红，真正的 header 校验仍由逻辑层执行。
 */
function invalidAddressesOf(compose: ComposeState): EmailAddress[] {
  const seen = new Set<string>()
  const invalid: EmailAddress[] = []
  const all = [
    ...parseAddressText(compose.to),
    ...parseAddressText(compose.cc),
    ...parseAddressText(compose.bcc),
  ]
  for (const item of all) {
    const key = item.addr.toLowerCase()
    if (isValidEmailAddress(item.addr) || seen.has(key)) continue
    seen.add(key)
    invalid.push(item)
  }
  return invalid
}

interface AddressInputProps {
  label: string
  value: string
  disabled: boolean
  accountId: string
  onChange(value: string): void
  onError?(message: string): void
}

/**
 * 地址输入：已确认的地址显示为卡片，输入框只保留正在编辑的片段。
 * 回车/逗号/分号把片段收成卡片；不合规地址留在输入框并提示。
 */
function AddressInput({
  label,
  value,
  disabled,
  accountId,
  onChange,
  onError,
}: AddressInputProps): JSX.Element {
  const [chips, setChips] = useState<EmailAddress[]>(() =>
    parseAddressText(value),
  )
  const [draft, setDraft] = useState('')
  const [focused, setFocused] = useState(false)
  const [suggestions, setSuggestions] = useState<ContactRow[]>([])
  const inputRef = useRef<HTMLInputElement>(null)
  // 最近一次上报给页面的地址串；用于区分外部更新与组件自身回写。
  const emitted = useRef(value)

  useEffect(() => {
    if (value === emitted.current) return
    // 草稿恢复、切换账号等外部更新：整串重建为卡片。
    emitted.current = value
    setChips(parseAddressText(value))
    setDraft('')
  }, [value])

  const token = draft.split(/[,;，；\n]/).pop()?.trim() ?? ''
  useEffect(() => {
    if (!focused || disabled || !token) {
      setSuggestions([])
      return
    }
    let cancelled = false
    // 输入停顿后再查，避免每个按键都触发一次宿主调用。
    const timer = window.setTimeout(() => {
      mailApi.contacts
        .search(accountId, token)
        .then((rows) => {
          if (!cancelled) setSuggestions(rows)
        })
        .catch(() => {
          if (!cancelled) setSuggestions([])
        })
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [token, focused, disabled, accountId])

  const known = new Set(chips.map((item) => item.addr.toLowerCase()))
  const visibleSuggestions = suggestions.filter(
    (item) => !known.has(item.email.toLowerCase()),
  )

  /** 已确认卡片 + 输入中的片段拼回页面使用的字符串。 */
  function emit(nextChips: EmailAddress[], nextDraft: string): void {
    setChips(nextChips)
    setDraft(nextDraft)
    const pending = nextDraft.trim()
    const confirmed = formatAddressList(nextChips)
    const next = pending
      ? confirmed
        ? `${confirmed}, ${pending}`
        : pending
      : confirmed
    emitted.current = next
    onChange(next)
  }

  /** 提交输入片段；不合规也收成红卡片，发送时再统一拦截。 */
  function commit(text: string): void {
    const parsed = parseAddressText(text)
    if (parsed.length === 0) {
      emit(chips, '')
      return
    }
    const seen = new Set(chips.map((item) => item.addr.toLowerCase()))
    const additions = parsed.filter((item) => {
      const key = item.addr.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    onError?.('')
    setSuggestions([])
    emit([...chips, ...additions], '')
  }

  function pick(contact: ContactRow): void {
    setSuggestions([])
    onError?.('')
    const address: EmailAddress = contact.name
      ? { name: contact.name, addr: contact.email }
      : { addr: contact.email }
    if (
      chips.some(
        (item) => item.addr.toLowerCase() === address.addr.toLowerCase(),
      )
    ) {
      emit(chips, '')
    } else {
      emit([...chips, address], '')
    }
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }

  function handleChange(next: string): void {
    onError?.('')
    // 逗号/分号/换行等价于回车：先收下前面完整的地址。
    if (/[,;，；\n]$/.test(next)) {
      commit(next.slice(0, -1))
      return
    }
    emit(chips, next)
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    // 中文输入法选词时的回车不能当作确认地址。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      commit(draft)
      return
    }
    if (event.key === 'Backspace' && draft === '' && chips.length > 0) {
      event.preventDefault()
      emit(chips.slice(0, -1), '')
    }
  }

  function editChip(index: number): void {
    const address = chips[index]
    if (!address) return
    onError?.('')
    // 卡片移回输入框继续编辑；确认后重新成为卡片。
    emit(
      chips.filter((_, current) => current !== index),
      formatAddressList([address]),
    )
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }

  function removeChip(index: number): void {
    onError?.('')
    emit(
      chips.filter((_, current) => current !== index),
      draft,
    )
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }

  return (
    <div className="compose-field compose-address">
      <span className="compose-label">{label}</span>
      <div
        className={`compose-address-input${disabled ? ' is-disabled' : ''}`}
        onMouseDown={(event) => {
          const target = event.target as HTMLElement
          if (target.closest('button') || target === inputRef.current) return
          // 点卡片之外的空白也把焦点交给输入框。
          event.preventDefault()
          inputRef.current?.focus()
        }}
      >
        {chips.map((address, index) => {
          const valid = isValidEmailAddress(address.addr)
          return (
            <span
              key={`${address.addr}-${index}`}
              className={`address-chip${valid ? '' : ' is-invalid'}`}
              title={`${formatAddressList([address])}${
                valid ? '' : '（地址格式不正确）'
              }`}
            >
              {!valid && <CircleAlert size={11} />}
              <span className="address-chip-name">
                {address.name || address.addr}
              </span>
              <button
                type="button"
                className="address-chip-action"
                title={`编辑 ${address.name || address.addr}`}
                aria-label={`编辑 ${address.name || address.addr}`}
                disabled={disabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => editChip(index)}
              >
                <Pencil size={11} />
              </button>
              <button
                type="button"
                className="address-chip-action"
                title={`移除 ${address.name || address.addr}`}
                aria-label={`移除 ${address.name || address.addr}`}
                disabled={disabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => removeChip(index)}
              >
                <X size={11} />
              </button>
            </span>
          )
        })}
        <input
          ref={inputRef}
          className="address-entry"
          value={draft}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          placeholder={
            chips.length === 0
              ? '姓名 <name@example.com>，回车确认'
              : '继续添加…'
          }
          onChange={(event) => handleChange(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            // 让下拉项的 mousedown 先执行。
            window.setTimeout(() => setFocused(false), 120)
          }}
          onKeyDown={handleKeyDown}
        />
      </div>
      {focused && visibleSuggestions.length > 0 && (
        <ul className="contact-suggest">
          {visibleSuggestions.map((contact) => (
            <li key={contact.id}>
              <button
                type="button"
                className="contact-suggest-item"
                onMouseDown={(event) => {
                  event.preventDefault()
                  pick(contact)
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
