// ─── 写信会话状态机 ─────────────────────────────────────────────────
//
// 主界面与详情页各持一份实例：共享同一套发送、草稿与错误处理逻辑，
// 但运行时状态互不影响。页面只负责决定初始内容与展示位置。

import { useRef, useState } from 'react'
import { describeError } from '../../../shared/page-client'
import { mailErrorHints } from '../../../shared/mail-error-hints'
import { mailApi } from '../api'
import { composeToDraftInput, composeToSendInput } from './compose'
import { isEditorEmpty } from './editor/editor-state'
import type {
  ComposeInlineImage,
  ComposeState,
  MailSendResult,
} from '../types'

export interface ComposeNotice {
  type: 'ok' | 'error'
  text: string
}

export interface ComposeSessionOptions {
  /** 发送成功并清空写信状态后调用，用于刷新列表或显示页面提示。 */
  onSent?(result: MailSendResult): Promise<void> | void
  /** 草稿新增/删除后调用，用于刷新草稿列表。 */
  onDraftsChanged?(): Promise<void> | void
  /** 云端草稿写入或替换后调用，用于刷新草稿文件夹列表。 */
  onRemoteDraftsChanged?(): Promise<void> | void
  /** 发送/草稿操作失败时调用；页面用顶部 toast 同步提示。 */
  onError?(text: string): void
}

export interface ComposeSession {
  compose: ComposeState | null
  busy: boolean
  notice: ComposeNotice | null
  /** 用调用方构造好的初始内容打开写信。 */
  open(state: ComposeState): void
  update(patch: Partial<ComposeState>): void
  /** 关闭并丢弃内容；有未保存内容时先确认。返回 false 表示没有关闭。 */
  close(): boolean
  /**
   * 发送成功返回 true（此时 compose 已清空）；失败保留内容并返回 false。
   * latestSendHtml 是展开引用后的发送正文；latestDraftHtml 保留引用块结构，
   * 发送失败自动存草稿时使用。两者都由 ComposePanel 的编辑器 ref 提供。
   */
  send(
    latestSendHtml?: string,
    latestDraftHtml?: string,
    inlineImages?: ComposeInlineImage[],
  ): Promise<boolean>
  saveDraft(latestHtml?: string): Promise<void>
  /** 直接写入服务器草稿箱；不创建本地草稿记录。 */
  saveRemoteDraft(latestHtml?: string): Promise<void>
  deleteDraft(): Promise<void>
}

export function useComposeSession(
  options: ComposeSessionOptions = {},
): ComposeSession {
  const [compose, setCompose] = useState<ComposeState | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<ComposeNotice | null>(null)
  // 每次打开递增；父组件用 key 重挂载 ComposePanel，清空编辑器与撤销栈。
  const sessionKey = useRef(0)

  function open(state: ComposeState): void {
    sessionKey.current += 1
    setNotice(null)
    setCompose({ ...state, sessionKey: sessionKey.current })
  }

  function update(patch: Partial<ComposeState>): void {
    setCompose((current) => (current ? { ...current, ...patch } : current))
  }

  function close(): boolean {
    if (!compose || busy) return false
    if (isComposeDirty(compose)) {
      if (!window.confirm('关闭写邮件？未保存的修改会丢失。')) return false
    }
    // 转发附件是导出到临时区的副本；放弃写信时一并清理。
    if (compose.attachments.some((item) => item.source)) {
      void mailApi.tempImage
        .clear(
          compose.attachments
            .filter((item) => item.source)
            .map((item) => item.token),
        )
        .catch(() => undefined)
    }
    setCompose(null)
    setNotice(null)
    return true
  }

  async function send(
    latestSendHtml?: string,
    latestDraftHtml?: string,
    inlineImages?: ComposeInlineImage[],
  ): Promise<boolean> {
    if (!compose || busy) return false
    if (compose.to.trim() === '') {
      setNotice({ type: 'error', text: '请填写收件人' })
      return false
    }
    setBusy(true)
    setNotice(null)
    try {
      const result = await mailApi.send(
        composeToSendInput(compose, latestSendHtml, inlineImages),
      )
      const draftId = compose.draftId
      if (draftId) {
        await mailApi.drafts.remove(draftId).catch(() => undefined)
      }
      // 云端草稿发送后永久删除原件，避免草稿箱里留下旧副本。
      if (compose.remoteDraftRef) {
        await mailApi
          .remove([compose.remoteDraftRef], true)
          .catch(() => undefined)
      }
      setCompose(null)
      await options.onSent?.(result)
      return true
    } catch (cause) {
      // SMTP 失败：自动把当前内容保留为草稿，避免用户丢失正文。
      let kept = false
      try {
        const row = await mailApi.drafts.save(
          draftInputOf(compose, latestDraftHtml ?? latestSendHtml),
        )
        update({ draftId: row.id })
        kept = true
      } catch {
        kept = false
      }
      const errorText = describeError(cause)
      // 只在明确匹配到 SMTP/网络错误特征时补充可能原因，避免参数校验错误
      // 也被套上通用排查建议。
      const hints = mailErrorHints(
        { protocol: 'smtp', message: errorText },
        { fallback: false },
      )
      const hintText =
        hints.length > 0 ? `可能原因：${hints.slice(0, 2).join('；')}。` : ''
      const text = `发送失败：${errorText}${hintText ? `。${hintText}` : ''}${
        kept ? '内容已保留为草稿。' : '草稿保存也失败了，请先复制正文。'
      }`
      setNotice({ type: 'error', text })
      options.onError?.(text)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function saveDraft(latestHtml?: string): Promise<void> {
    if (!compose || busy) return
    setBusy(true)
    setNotice(null)
    try {
      const row = await mailApi.drafts.save(
        draftInputOf(compose, latestHtml),
      )
      update({ draftId: row.id })
      setNotice({ type: 'ok', text: '草稿已保存' })
      await options.onDraftsChanged?.()
    } catch (cause) {
      const text = `保存草稿失败：${describeError(cause)}`
      setNotice({ type: 'error', text })
      options.onError?.(text)
    } finally {
      setBusy(false)
    }
  }

  /** 把当前内容写入服务器草稿箱；与本地草稿相互独立。 */
  async function saveRemoteDraft(latestHtml?: string): Promise<void> {
    if (!compose || busy) return
    setBusy(true)
    setNotice(null)
    try {
      const previousRef = compose.remoteDraftRef
      const result = await mailApi.drafts.saveRemote(
        draftInputOf(compose, latestHtml),
      )
      // 新副本已写入服务器，再清理旧草稿；每次保存都追加一封，
      // 不清理会越存越多。服务器支持 UIDPLUS 时记住新副本，便于下次替换。
      let cleanupFailed = false
      if (previousRef) {
        try {
          await mailApi.remove([previousRef], true)
        } catch {
          cleanupFailed = true
        }
      }
      const nextRef =
        result.uid !== undefined
          ? `email://${compose.accountId}/${encodeURIComponent(result.folder)}/${result.uid}`
          : undefined
      update({ remoteDraftRef: nextRef })
      setNotice({
        type: cleanupFailed ? 'error' : 'ok',
        text: cleanupFailed
          ? `已存到云端草稿箱（${result.folder}），但旧草稿删除失败`
          : `已存到云端草稿箱（${result.folder}）`,
      })
      if (previousRef || nextRef) {
        // 列表刷新失败不影响已经成功的云端保存。
        await Promise.resolve(options.onRemoteDraftsChanged?.()).catch(
          () => undefined,
        )
      }
    } catch (cause) {
      const text = `保存云端草稿失败：${describeError(cause)}`
      setNotice({ type: 'error', text })
      options.onError?.(text)
    } finally {
      setBusy(false)
    }
  }

  async function deleteDraft(): Promise<void> {
    if (!compose?.draftId || busy) return
    if (!window.confirm('删除这封草稿？')) return
    setBusy(true)
    try {
      await mailApi.drafts.remove(compose.draftId)
      update({ draftId: undefined })
      setNotice({ type: 'ok', text: '草稿已删除' })
      await options.onDraftsChanged?.()
    } catch (cause) {
      const text = `删除草稿失败：${describeError(cause)}`
      setNotice({ type: 'error', text })
      options.onError?.(text)
    } finally {
      setBusy(false)
    }
  }

  return {
    compose,
    busy,
    notice,
    open,
    update,
    close,
    send,
    saveDraft,
    saveRemoteDraft,
    deleteDraft,
  }
}

function draftInputOf(
  compose: ComposeState,
  latestHtml?: string,
): Record<string, unknown> {
  return {
    ...composeToDraftInput(compose, latestHtml),
    ...(compose.draftId ? { id: compose.draftId } : {}),
  }
}

export function isComposeDirty(compose: ComposeState): boolean {
  return Boolean(
    compose.to.trim() ||
      compose.cc.trim() ||
      compose.bcc.trim() ||
      compose.subject.trim() ||
      !isEditorEmpty(compose.body) ||
      compose.attachments.length > 0,
  )
}
