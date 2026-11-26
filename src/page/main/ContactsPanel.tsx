// ─── 联系人面板 ─────────────────────────────────────────────────────
//
// 账号私有联系人只在对应账号下可见；全局联系人（accountId 为空）所有账号共享。

import { useEffect, useMemo, useState, type JSX } from 'react'
import {
  Mail,
  Pencil,
  Plus,
  Search,
  Trash2,
  UserRoundPlus,
  X,
} from 'lucide-react'
import { describeError } from '../../shared/page-client'
import { mailApi } from '../shared/api'
import { useToast } from '../shared/toast'
import type { AccountInfo, ContactRow } from '../shared/types'

interface ContactsPanelProps {
  accounts: AccountInfo[]
  onComposeTo(contact: ContactRow): void
}

interface ContactDraft {
  id?: string
  accountId: string
  name: string
  email: string
  org: string
  note: string
}

const EMPTY_FORM: ContactDraft = {
  accountId: '',
  name: '',
  email: '',
  org: '',
  note: '',
}

export function ContactsPanel({
  accounts,
  onComposeTo,
}: ContactsPanelProps): JSX.Element {
  const [contacts, setContacts] = useState<ContactRow[]>([])
  const [accountId, setAccountId] = useState('')
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const toast = useToast()
  const [form, setForm] = useState<ContactDraft | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void mailApi.contacts
      .list(accountId || undefined)
      .then((rows) => {
        if (!cancelled) {
          setContacts(rows)
          setError('')
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(describeError(cause))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [accountId])

  const visible = useMemo(() => {
    const keyword = text.trim().toLowerCase()
    if (!keyword) return contacts
    return contacts.filter((contact) =>
      [contact.name, contact.email, contact.org, contact.note]
        .filter(Boolean)
        .some((value) => value!.toLowerCase().includes(keyword)),
    )
  }, [contacts, text])

  function startCreate(): void {
    setForm({ ...EMPTY_FORM, accountId })
    setError('')
  }

  function startEdit(contact: ContactRow): void {
    setForm({
      id: contact.id,
      accountId: contact.accountId ?? '',
      name: contact.name ?? '',
      email: contact.email,
      org: contact.org ?? '',
      note: contact.note ?? '',
    })
    setError('')
  }

  async function save(): Promise<void> {
    if (!form) return
    const email = form.email.trim()
    if (!email) {
      setError('请填写邮箱地址')
      return
    }
    setSaving(true)
    try {
      const row = await mailApi.contacts.save({
        ...(form.id ? { id: form.id } : {}),
        ...(form.accountId ? { accountId: form.accountId } : {}),
        email,
        ...(form.name.trim() ? { name: form.name.trim() } : {}),
        ...(form.org.trim() ? { org: form.org.trim() } : {}),
        ...(form.note.trim() ? { note: form.note.trim() } : {}),
      })
      setContacts((current) => {
        const index = current.findIndex((item) => item.id === row.id)
        if (index === -1) return [row, ...current]
        const next = [...current]
        next[index] = row
        return next
      })
      setForm(null)
      toast.success(form.id ? '联系人已更新' : '联系人已添加')
      setError('')
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setSaving(false)
    }
  }

  async function remove(contact: ContactRow): Promise<void> {
    if (!window.confirm(`删除联系人「${contact.name || contact.email}」？`)) {
      return
    }
    try {
      await mailApi.contacts.remove(contact.id)
      setContacts((current) => current.filter((item) => item.id !== contact.id))
      toast.success('联系人已删除')
    } catch (cause) {
      setError(describeError(cause))
    }
  }

  return (
    <section className="panel contacts-panel">
      <header className="panel-head">
        <div>
          <h2 className="panel-title">联系人</h2>
          <p className="panel-subtitle">
            全局联系人所有账号可见；选择账号后添加的联系人只属于该账号。
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={startCreate}>
          <UserRoundPlus size={14} />
          新建联系人
        </button>
      </header>

      <div className="panel-toolbar">
        <div className="search-box">
          <Search size={14} />
          <input
            className="search-input"
            value={text}
            placeholder="搜索姓名、邮箱、公司或备注"
            spellCheck={false}
            onChange={(event) => setText(event.target.value)}
          />
          {text && (
            <button
              type="button"
              className="icon-btn"
              title="清除"
              onClick={() => setText('')}
            >
              <X size={14} />
            </button>
          )}
        </div>
        <select
          className="input panel-select"
          value={accountId}
          onChange={(event) => setAccountId(event.target.value)}
          title="按账号筛选"
        >
          <option value="">全部账号</option>
          {accounts.map((account) => (
            <option key={account.id} value={account.id}>
              {account.label || account.email}
            </option>
          ))}
        </select>
        <span className="toolbar-spacer" />
        <span className="panel-count">{visible.length} 位联系人</span>
      </div>

      {error && <div className="notice danger panel-notice">{error}</div>}

      <div className="contact-list">
        {loading && <div className="list-empty">正在加载联系人…</div>}
        {!loading && visible.length === 0 && (
          <div className="list-empty">
            {text ? '没有匹配的联系人' : '还没有联系人'}
          </div>
        )}
        {visible.map((contact) => (
          <article className="contact-row" key={contact.id}>
            <div className="contact-avatar" aria-hidden>
              {(contact.name || contact.email).slice(0, 1).toUpperCase()}
            </div>
            <div className="contact-main">
              <div className="contact-name">
                {contact.name || contact.email}
                {contact.accountId ? (
                  <span className="contact-tag">
                    {accountLabel(accounts, contact.accountId)}
                  </span>
                ) : (
                  <span className="contact-tag muted">全局</span>
                )}
              </div>
              <div className="contact-meta">
                <span>{contact.email}</span>
                {contact.org && <span>{contact.org}</span>}
                {contact.note && <span>{contact.note}</span>}
              </div>
            </div>
            <div className="contact-actions">
              <button
                type="button"
                className="icon-btn"
                title="写信给此联系人"
                onClick={() => onComposeTo(contact)}
              >
                <Mail size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="编辑"
                onClick={() => startEdit(contact)}
              >
                <Pencil size={14} />
              </button>
              <button
                type="button"
                className="icon-btn danger"
                title="删除"
                onClick={() => void remove(contact)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </article>
        ))}
      </div>

      {form && (
        <div className="contact-form-overlay">
          <form
            className="contact-form"
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            <header className="contact-form-head">
              <h3>{form.id ? '编辑联系人' : '新建联系人'}</h3>
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                onClick={() => setForm(null)}
              >
                <X size={16} />
              </button>
            </header>
            <label className="compose-field">
              <span className="compose-label">邮箱</span>
              <input
                className="input"
                value={form.email}
                required
                spellCheck={false}
                disabled={saving}
                onChange={(event) =>
                  setForm({ ...form, email: event.target.value })
                }
              />
            </label>
            <label className="compose-field">
              <span className="compose-label">姓名</span>
              <input
                className="input"
                value={form.name}
                disabled={saving}
                onChange={(event) =>
                  setForm({ ...form, name: event.target.value })
                }
              />
            </label>
            <label className="compose-field">
              <span className="compose-label">公司</span>
              <input
                className="input"
                value={form.org}
                disabled={saving}
                onChange={(event) =>
                  setForm({ ...form, org: event.target.value })
                }
              />
            </label>
            <label className="compose-field">
              <span className="compose-label">归属账号</span>
              <select
                className="input"
                value={form.accountId}
                disabled={saving}
                onChange={(event) =>
                  setForm({ ...form, accountId: event.target.value })
                }
              >
                <option value="">全局（所有账号）</option>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.label || account.email}
                  </option>
                ))}
              </select>
            </label>
            <label className="compose-field">
              <span className="compose-label">备注</span>
              <textarea
                className="input contact-note"
                value={form.note}
                disabled={saving}
                onChange={(event) =>
                  setForm({ ...form, note: event.target.value })
                }
              />
            </label>
            <footer className="contact-form-actions">
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => setForm(null)}
              >
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                <Plus size={14} />
                {saving ? '保存中…' : '保存'}
              </button>
            </footer>
          </form>
        </div>
      )}
    </section>
  )
}

function accountLabel(accounts: AccountInfo[], id: string): string {
  const account = accounts.find((item) => item.id === id)
  return account?.label || account?.email || '账号'
}
