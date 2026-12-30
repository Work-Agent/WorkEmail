// ─── 邮件主界面 ─────────────────────────────────────────────────────
//
// 左侧账号/文件夹栏 + 中间列表/搜索/草稿 + 写信、联系人、设置面板。
// 所有读写都经页面桥命令；页面不接触正文缓存、数据库、凭证或本地路径。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react'
import { Mail, Settings } from 'lucide-react'
import {
  describeError,
  hostCommand,
  setTabTitle,
  workStudioBridge,
} from '../../shared/page-client'
import { mailApi } from '../shared/api'
import { ComposePanel } from '../shared/compose/ComposePanel'
import { ContactsPanel } from './ContactsPanel'
import { DraftsView } from './DraftsView'
import { FolderRail, type Panel, displayFolderName } from './FolderRail'
import { MessageList, type SearchFilters } from './MessageList'
import { SettingsPanel } from './SettingsPanel'
import {
  composeFromMessage,
  draftToCompose,
  hydrateDraftQuotes,
  remoteDraftToCompose,
} from '../shared/compose/compose'
import {
  isComposeDirty,
  useComposeSession,
} from '../shared/compose/useComposeSession'
import { useToast } from '../shared/toast'
import {
  exportForwardAttachments,
  prepareOutgoingHtml,
  type PreparedOutgoing,
} from '../shared/compose/outgoing'
import {
  isSmtpEnabled,
  type BodySyncPlan,
  type BodySyncProgress,
  type BodySyncScope,
  type ContactRow,
  type DraftRow,
  type FolderInfo,
  type MailState,
  type MailSummary,
} from '../shared/types'

const PAGE_SIZE = 50

interface Notice {
  type: 'ok' | 'warning' | 'error'
  text: string
}

interface Cursor {
  date: number
  uid: number
}

export function App(): JSX.Element {
  const [state, setState] = useState<MailState | null>(null)
  const [bootError, setBootError] = useState('')
  const [selection, setSelection] = useState({
    accountId: '',
    folder: 'INBOX',
  })
  const [panel, setPanel] = useState<Panel>('mail')

  const [items, setItems] = useState<MailSummary[]>([])
  const [nextCursor, setNextCursor] = useState<Cursor | undefined>()
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState('')
  const [query, setQuery] = useState('')
  const [from, setFrom] = useState('')
  const [since, setSince] = useState('')
  const [before, setBefore] = useState('')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [hasAttachments, setHasAttachments] = useState(false)
  const [searchNonce, setSearchNonce] = useState(0)
  const [syncingIds, setSyncingIds] = useState<string[]>([])
  const [markingAllRead, setMarkingAllRead] = useState(false)

  // 手动正文同步：任务按账号持有；当前文件夹的进度由 accountId+folder 派生。
  const [bodySyncs, setBodySyncs] = useState<BodySyncProgress[]>([])
  const [bodyPlan, setBodyPlan] = useState<BodySyncPlan | null>(null)
  const [bodyPlanLoading, setBodyPlanLoading] = useState(false)
  const bodyPlanTicket = useRef(0)
  /** 最近应用的正文进度序号；过期的 mail.state 快照不能复活已结束的任务。 */
  const lastBodySeqRef = useRef(0)

  const [draftsView, setDraftsView] = useState(false)
  const [drafts, setDrafts] = useState<DraftRow[]>([])
  const [draftsLoading, setDraftsLoading] = useState(false)

  // 写信的展现方式（每个页面实例独立）：inline 占用右侧主区域，modal 为弹窗。
  const [composeView, setComposeView] = useState<'inline' | 'modal'>('inline')
  // 写信页是否展示；与 compose 内容分开，切到别的页面时只隐藏、不丢弃草稿内容。
  const [composeOpen, setComposeOpen] = useState(false)

  const accountId = selection.accountId
  const folder = selection.folder
  const searchActive =
    query.trim() !== '' ||
    from.trim() !== '' ||
    since !== '' ||
    before !== '' ||
    unreadOnly ||
    hasAttachments

  const mailVisible = panel === 'mail' && !draftsView
  const mailVisibleRef = useRef(mailVisible)
  useEffect(() => {
    mailVisibleRef.current = mailVisible
  }, [mailVisible])

  const requestSeq = useRef(0)

  const toast = useToast()
  /** 操作结果统一走顶部轻提示；列表加载失败等常驻状态仍用内联 notice。 */
  const showNotice = useCallback(
    (type: Notice['type'], text: string) => {
      if (type === 'error') toast.error(text)
      else if (type === 'warning') toast.warning(text)
      else toast.success(text)
    },
    [toast],
  )

  const loadState = useCallback(async (): Promise<MailState> => {
    const next = await mailApi.state()
    setState(next)
    // 页面重开时恢复进行中的正文任务；旧快照（seq 更小）直接丢弃。
    if (next.bodySyncSeq >= lastBodySeqRef.current) {
      lastBodySeqRef.current = next.bodySyncSeq
      setBodySyncs(next.bodySync)
    }
    setSelection((current) => {
      const existing = next.accounts.find(
        (account) => account.id === current.accountId,
      )
      if (existing) {
        const folders = next.folders[current.accountId] ?? []
        if (
          folders.length === 0 ||
          folders.some((item) => item.name === current.folder)
        ) {
          return current
        }
        return {
          accountId: current.accountId,
          folder: preferredFolder(folders),
        }
      }
      const first = next.accounts[0]
      return first
        ? {
            accountId: first.id,
            folder: preferredFolder(next.folders[first.id]),
          }
        : { accountId: '', folder: 'INBOX' }
    })
    return next
  }, [])

  const loadDrafts = useCallback(async () => {
    setDraftsLoading(true)
    try {
      setDrafts(await mailApi.drafts.list())
    } catch (cause) {
      showNotice('error', `读取草稿失败：${describeError(cause)}`)
    } finally {
      setDraftsLoading(false)
    }
  }, [showNotice])

  useEffect(() => {
    let cancelled = false
    void loadState().catch((cause) => {
      if (!cancelled) setBootError(describeError(cause))
    })
    void loadDrafts()
    return () => {
      cancelled = true
    }
  }, [loadState, loadDrafts])

  // 列表请求必须与 UI 条件一一对应：请求发起时记录 key，响应回来时
  // 只有 key 仍是当前值才允许写入。快速切换文件夹或搜索条件时，旧请求
  // 以及旧同步回调发起的请求都不能覆盖新页面。
  const listQueryKey = [
    accountId,
    folder,
    searchActive ? '1' : '0',
    query,
    from,
    since,
    before,
    unreadOnly ? '1' : '0',
    hasAttachments ? '1' : '0',
  ].join('\u0000')
  const listQueryKeyRef = useRef(listQueryKey)
  useLayoutEffect(() => {
    listQueryKeyRef.current = listQueryKey
  }, [listQueryKey])

  const loadList = useCallback(async () => {
    if (!accountId) {
      setItems([])
      setNextCursor(undefined)
      return
    }
    // 旧闭包发起的加载直接放弃，不要影响当前列表的 loading/错误状态。
    if (listQueryKey !== listQueryKeyRef.current) return
    const requestKey = listQueryKey
    const ticket = ++requestSeq.current
    setListLoading(true)
    setListError('')
    try {
      if (searchActive) {
        const sinceTs = dayStart(since)
        const beforeTs = dayAfter(before)
        const page = await mailApi.search({
          accountId,
          folder,
          text: query.trim(),
          from: from.trim(),
          ...(sinceTs !== undefined ? { since: sinceTs } : {}),
          ...(beforeTs !== undefined ? { before: beforeTs } : {}),
          unreadOnly,
          hasAttachments,
          limit: PAGE_SIZE,
        })
        if (ticket !== requestSeq.current) return
        if (requestKey !== listQueryKeyRef.current) return
        setItems(page.items)
        setNextCursor(page.nextCursor)
      } else {
        const page = await mailApi.list({
          accountId,
          folder,
          limit: PAGE_SIZE,
        })
        if (ticket !== requestSeq.current) return
        if (requestKey !== listQueryKeyRef.current) return
        setItems(page.items)
        setNextCursor(page.nextCursor)
      }
    } catch (cause) {
      if (
        ticket === requestSeq.current &&
        requestKey === listQueryKeyRef.current
      ) {
        setListError(describeError(cause))
      }
    } finally {
      if (
        ticket === requestSeq.current &&
        requestKey === listQueryKeyRef.current
      ) {
        setListLoading(false)
      }
    }
  }, [
    accountId,
    folder,
    searchActive,
    query,
    from,
    since,
    before,
    unreadOnly,
    hasAttachments,
    listQueryKey,
  ])

  // 同步回调可能晚于用户切换文件夹返回；始终调用当前列表加载函数，
  // 避免用旧文件夹的闭包重新发起请求。
  const loadListRef = useRef(loadList)
  useLayoutEffect(() => {
    loadListRef.current = loadList
  }, [loadList])

  useEffect(() => {
    void loadList()
  }, [loadList, searchNonce])

  // 首次进入文件夹时拉一次服务器；已有本地索引也能立即看到旧邮件。
  const syncedFolders = useRef(new Set<string>())
  useEffect(() => {
    if (!accountId || panel !== 'mail' || draftsView) return
    const key = `${accountId}\u0000${folder}`
    if (syncedFolders.current.has(key)) return
    syncedFolders.current.add(key)
    void mailApi
      .sync({ accountId, folder })
      .then(async (outcomes) => {
        const failure = outcomes.find(
          (item) => item.error && !item.error.includes('正在同步'),
        )
        if (failure?.error) showNotice('error', `同步失败：${failure.error}`)
        await loadState()
        await loadListRef.current()
      })
      .catch((cause) => {
        showNotice('error', `同步失败：${describeError(cause)}`)
      })
  }, [accountId, folder, panel, draftsView, loadState, showNotice])

  const selectionRef = useRef(selection)
  useEffect(() => {
    selectionRef.current = selection
  }, [selection])

  // 事件订阅只建立一次：handler 放 ref，避免搜索/选择变化导致退订
  // 期间丢失正文同步的终态事件。
  const pageEventHandlerRef = useRef<
    (event: { channel: string; payload: unknown }) => void
  >(() => undefined)
  // 助手写完草稿后由事件触发打开；用 ref 保证拿到最新渲染的会话状态。
  // auto 表示由助手触发：不覆盖用户正在写的未保存内容。
  const openDraftRef = useRef<
    (draft: DraftRow, options?: { auto?: boolean }) => Promise<void>
  >(async () => undefined)

  // 后台同步产生新邮件时刷新；用户正在写信/联系人时不打断。
  useEffect(() => {
    pageEventHandlerRef.current = (event) => {
      if (event.channel === 'mail:changed') {
        // 账号/文件夹/同步结果变化只影响文件计数与选择；邮件列表的
        // 新增仍由 mail:new 触发，避免重复查询。
        void loadState().catch(() => undefined)
        // 已读、星标、移动、删除只改已有行的状态，当前列表可见时补一次查询。
        if (isMessageStateChange(event.payload) && mailVisibleRef.current) {
          void loadList()
        }
        return
      }
      if (event.channel === 'mail:drafts') {
        // 详情页保存/删除草稿后刷新草稿列表与图标计数；与当前面板无关，
        // 设置页或联系人页打开时同样需要更新。
        void loadDrafts()
        // 助手写草稿只落库；主界面已打开时载入写信视图供用户确认发送。
        const payload = event.payload as { openDraftId?: unknown } | null
        const openDraftId =
          typeof payload?.openDraftId === 'string' ? payload.openDraftId : ''
        if (openDraftId) {
          void mailApi.drafts
            .get(openDraftId)
            .then((draft) => {
              if (!draft) return
              setPanel('mail')
              return openDraftRef.current(draft, { auto: true })
            })
            .catch(() => undefined)
        }
        return
      }
      if (event.channel === 'mail:new') {
        void loadState().catch(() => undefined)
        if (mailVisibleRef.current) void loadList()
        return
      }
      if (event.channel === 'mail:bodies') {
        const progress = bodyProgressOf(event.payload)
        if (!progress) return
        lastBodySeqRef.current = Math.max(
          lastBodySeqRef.current,
          progress.seq,
        )
        setBodySyncs((current) => {
          const rest = current.filter(
            (item) => item.accountId !== progress.accountId,
          )
          // 终态从任务列表移除；其他状态覆盖同账号的旧进度。
          return progress.type === 'running' ||
            progress.type === 'cancelling'
            ? [...rest, progress]
            : rest
        })
        const current = selectionRef.current
        const visible =
          progress.accountId === current.accountId &&
          progress.folder === current.folder &&
          mailVisibleRef.current
        if (progress.type === 'done') {
          if (visible) void loadList()
          showNotice(
            progress.failed > 0 ? 'warning' : 'ok',
            progress.failed > 0
              ? `正文同步完成：${progress.done} 封，${progress.failed} 封失败`
              : `正文同步完成：${progress.done} 封`,
          )
        } else if (progress.type === 'cancelled') {
          if (visible) void loadList()
          showNotice('ok', `已停止正文同步：已完成 ${progress.done} 封`)
        } else if (progress.type === 'error') {
          if (visible) void loadList()
          showNotice(
            'error',
            `正文同步中断：${progress.error ?? '未知错误'}`,
          )
        }
        return
      }
      if (event.channel !== 'mail:sync') return
      const payload = event.payload as
        | { accountId?: unknown; syncing?: unknown }
        | null
      const syncAccountId =
        typeof payload?.accountId === 'string' ? payload.accountId : ''
      if (!syncAccountId) return
      const syncing = payload?.syncing === true
      setSyncingIds((current) =>
        syncing
          ? current.includes(syncAccountId)
            ? current
            : [...current, syncAccountId]
          : current.filter((item) => item !== syncAccountId),
      )
      setState((current) =>
        current
          ? {
              ...current,
              syncing: syncing
                ? [...new Set([...current.syncing, syncAccountId])]
                : current.syncing.filter(
                    (item) => item !== syncAccountId,
                  ),
            }
          : current,
      )
      if (!syncing) {
        void loadState().catch(() => undefined)
        if (mailVisibleRef.current) void loadList()
      }
    }
  }, [loadState, loadList, loadDrafts, showNotice])

  // 订阅插件事件资源；只接收 email/events，避免把其他域的事件当成邮件事件。
  useEffect(() => {
    const bridge = workStudioBridge()
    if (!bridge) return
    const stop = bridge.onUpdate((update) => {
      if (update.type !== 'event') return
      if (update.domain !== 'email' || update.resource !== 'events') return
      pageEventHandlerRef.current({
        channel: update.event,
        payload: update.data,
      })
    })
    void bridge.subscribe('email', 'events').catch(() => undefined)
    return () => {
      stop()
      bridge.unsubscribe('email', 'events')
    }
  }, [])

  // 写信会话：发送、草稿与错误处理与详情页共用一套逻辑，实例各自维护。
  const composeSession = useComposeSession({
    onSent: async (result) => {
      await Promise.all([loadState(), loadDrafts()])
      await loadList()
      if (result.warning) {
        showNotice(
          'warning',
          `邮件已发送，但保存到已发送文件夹失败：${result.warning}`,
        )
      } else {
        showNotice('ok', '邮件已发送')
      }
      // 副本在后台写入 Sent，稍后再刷新一次列表，避免看不到刚发的邮件。
      if (result.copyPending) {
        window.setTimeout(() => {
          void loadState()
          void loadList()
        }, 3000)
      }
    },
    onDraftsChanged: loadDrafts,
    // 云端草稿是服务器上的一封邮件；保存/替换后刷新文件夹计数与当前列表。
    onRemoteDraftsChanged: async () => {
      await loadState()
      await loadList()
    },
    onError: (text) => toast.error(text),
  })
  const compose = composeSession.compose
  const composeBusy = composeSession.busy
  const composeNotice = composeSession.notice

  const accounts = state?.accounts ?? []
  const currentAccount = accounts.find((account) => account.id === accountId)
  const syncing = useMemo(
    () => [...new Set([...(state?.syncing ?? []), ...syncingIds])],
    [state?.syncing, syncingIds],
  )

  // 服务器总数大于已显示条数时，本地分页耗尽后仍可向前补历史。
  // 搜索模式只看本地 cursor，不把“加载更多”扩展到服务器。
  const currentFolderInfo = state?.folders[accountId]?.find(
    (item) => item.name === folder,
  )
  // 宿主标签跟随当前视图：写信优先，其次底部选项卡；邮件列表显示文件夹名。
  // 草稿箱属于邮件面板内部视图，只在 panel 为 mail 时参与判断。
  const composeVisible = composeOpen && compose !== null
  const tabTitle = composeVisible
    ? '邮件 写信'
    : panel === 'contacts'
      ? '邮件 联系人'
      : panel === 'settings'
        ? '邮件 设置'
        : draftsView
          ? '邮件 本地草稿'
          : currentFolderInfo
            ? `邮件 ${displayFolderName(currentFolderInfo.name)}`
            : '邮件'
  useEffect(() => {
    void setTabTitle(tabTitle).catch(() => undefined)
  }, [tabTitle])
  const currentFolderTotal = currentFolderInfo?.totalCount ?? 0
  // 已发送/草稿列表展示收件人；搜索结果跨文件夹，仍按发件人展示。
  const showRecipients = !searchActive && isRecipientFolder(currentFolderInfo)
  const hasMore =
    Boolean(nextCursor) || (!searchActive && currentFolderTotal > items.length)

  /** 当前文件夹进行中的正文同步；其他账号/文件夹的任务在后台继续。 */
  const bodySync = useMemo(
    () =>
      bodySyncs.find(
        (item) =>
          item.accountId === accountId && item.folder === folder,
      ) ?? null,
    [bodySyncs, accountId, folder],
  )

  /** 读取三档待同步计数；切换账号/文件夹后旧响应直接丢弃。 */
  const refreshBodyPlan = useCallback(async (): Promise<void> => {
    if (!accountId) return
    const target = { accountId, folder }
    const ticket = ++bodyPlanTicket.current
    setBodyPlan(null)
    setBodyPlanLoading(true)
    try {
      const plan = await mailApi.bodies.plan(target)
      if (ticket !== bodyPlanTicket.current) return
      const current = selectionRef.current
      if (
        current.accountId !== target.accountId ||
        current.folder !== target.folder
      ) {
        return
      }
      setBodyPlan(plan)
    } catch (cause) {
      if (ticket === bodyPlanTicket.current) {
        showNotice('error', `读取待同步数量失败：${describeError(cause)}`)
      }
    } finally {
      if (ticket === bodyPlanTicket.current) setBodyPlanLoading(false)
    }
  }, [accountId, folder, showNotice])

  const startBodySync = useCallback(
    async (scope: BodySyncScope): Promise<void> => {
      if (!accountId) return
      try {
        const result = await mailApi.bodies.sync({
          accountId,
          folder,
          scope,
        })
        if (result.total === 0) {
          showNotice('ok', '当前范围内没有需要同步的正文')
          await refreshBodyPlan()
        }
      } catch (cause) {
        showNotice('error', `同步正文失败：${describeError(cause)}`)
      }
    },
    [accountId, folder, refreshBodyPlan, showNotice],
  )

  const cancelBodySync = useCallback(async (): Promise<void> => {
    if (!accountId) return
    try {
      const result = await mailApi.bodies.cancel(accountId)
      if (!result.cancelled) {
        showNotice('ok', '当前没有进行中的正文同步')
      }
    } catch (cause) {
      showNotice('error', `停止正文同步失败：${describeError(cause)}`)
    }
  }, [accountId, showNotice])

  function addSyncing(id: string): void {
    setSyncingIds((current) =>
      current.includes(id) ? current : [...current, id],
    )
  }

  function removeSyncing(id: string): void {
    setSyncingIds((current) => current.filter((item) => item !== id))
  }

  function selectFolder(nextAccountId: string, nextFolder: string): void {
    hideCompose()
    setPanel('mail')
    setDraftsView(false)
    // 上一个文件夹的计划已失效；进行中的任务仍在后台继续。
    bodyPlanTicket.current += 1
    setBodyPlan(null)
    setBodyPlanLoading(false)
    setSelection({ accountId: nextAccountId, folder: nextFolder })
  }

  async function refreshFolders(targetAccountId: string): Promise<void> {
    addSyncing(targetAccountId)
    try {
      const folders = await mailApi.folders(targetAccountId)
      setState((current) =>
        current
          ? {
              ...current,
              folders: { ...current.folders, [targetAccountId]: folders },
            }
          : current,
      )
    } catch (cause) {
      showNotice('error', `刷新文件夹失败：${describeError(cause)}`)
    } finally {
      removeSyncing(targetAccountId)
    }
  }

  async function syncCurrentFolder(): Promise<void> {
    if (!accountId) return
    addSyncing(accountId)
    try {
      const outcomes = await mailApi.sync({ accountId, folder })
      const failure = outcomes.find((item) => item.error)
      if (failure?.error) {
        showNotice('error', `同步失败：${failure.error}`)
      } else {
        const added = outcomes.reduce((sum, item) => sum + item.added, 0)
        showNotice(
          'ok',
          added > 0 ? `同步完成，新增 ${added} 封邮件` : '同步完成',
        )
      }
      await loadState()
      await refreshFolders(accountId)
      await loadList()
    } catch (cause) {
      showNotice('error', `同步失败：${describeError(cause)}`)
    } finally {
      removeSyncing(accountId)
    }
  }

  function submitSearch(text: string, filters: SearchFilters): void {
    setQuery(text)
    setFrom(filters.from)
    setSince(filters.since)
    setBefore(filters.before)
    setUnreadOnly(filters.unreadOnly)
    setHasAttachments(filters.hasAttachments)
    setSearchNonce((value) => value + 1)
  }

  function clearSearch(): void {
    setQuery('')
    setFrom('')
    setSince('')
    setBefore('')
    setUnreadOnly(false)
    setHasAttachments(false)
    setSearchNonce((value) => value + 1)
  }

  async function loadMore(): Promise<void> {
    if (!accountId || listLoading) return
    const requestKey = listQueryKey
    const ticket = ++requestSeq.current
    const sinceTs = dayStart(since)
    const beforeTs = dayAfter(before)
    setListLoading(true)
    try {
      let cursor = nextCursor
      // 本地分页耗尽后，非搜索视图才向服务器要更早的一批；搜索范围
      // 已经覆盖全部本地索引，不能靠补历史改变结果。
      if (!cursor && !searchActive) {
        const result = await mailApi.loadMore({ accountId, folder })
        if (ticket !== requestSeq.current) return
        if (requestKey !== listQueryKeyRef.current) return
        if (result.added === 0 && !result.hasMore) {
          showNotice('ok', '没有更多邮件了')
          return
        }
        const last = items[items.length - 1]
        if (!last) return
        cursor = { date: last.date, uid: last.uid }
      }
      if (!cursor) return
      const page = searchActive
        ? await mailApi.search({
            accountId,
            folder,
            text: query.trim(),
            from: from.trim(),
            ...(sinceTs !== undefined ? { since: sinceTs } : {}),
            ...(beforeTs !== undefined ? { before: beforeTs } : {}),
            unreadOnly,
            hasAttachments,
            limit: PAGE_SIZE,
            cursor,
          })
        : await mailApi.list({
            accountId,
            folder,
            cursor,
            limit: PAGE_SIZE,
          })
      if (ticket !== requestSeq.current) return
      if (requestKey !== listQueryKeyRef.current) return
      setItems((current) => {
        const seen = new Set(current.map((item) => item.ref))
        return [
          ...current,
          ...page.items.filter((item) => !seen.has(item.ref)),
        ]
      })
      setNextCursor(page.nextCursor)
    } catch (cause) {
      if (
        ticket === requestSeq.current &&
        requestKey === listQueryKeyRef.current
      ) {
        setListError(describeError(cause))
      }
    } finally {
      if (
        ticket === requestSeq.current &&
        requestKey === listQueryKeyRef.current
      ) {
        setListLoading(false)
      }
    }
  }

  async function openMessage(item: MailSummary): Promise<void> {
    try {
      // 云端草稿和本地草稿一致：列出的是未发送内容，点击应回到写信界面。
      const folderInfo = state?.folders[item.accountId]?.find(
        (entry) => entry.name === item.folder,
      )
      if (isDraftsFolder(folderInfo)) {
        await openRemoteDraft(item)
        return
      }
      // 资源标签由宿主按 item.title 命名；用主题而不是 ref 作为标题。
      const workspaceId = workStudioBridge()?.workspaceId
      if (!workspaceId) throw new Error('请先打开一个工作区')
      // 宿主已改为资源森林：打开节点走 resources/action，由宿主按
      // node.meta.ref 创建资源页；node.title 只用于节点展示。
      await hostCommand('workspace', `${workspaceId}/resources`, 'action', {
        action: 'open',
        node: {
          key: item.ref,
          type: 'item',
          title: item.subject || '(无主题)',
          meta: { ref: item.ref, type: 'email' },
        },
      })
      if (item.unread) {
        // 详情页会幂等标记已读；列表先同步，避免回来时仍显示未读。
        setItems((current) =>
          current.map((row) =>
            row.ref === item.ref ? { ...row, unread: false } : row,
          ),
        )
        setState((current) =>
          current
            ? adjustUnread(current, item.accountId, item.folder, -1)
            : current,
        )
      }
    } catch (cause) {
      showNotice('error', `打开邮件失败：${describeError(cause)}`)
    }
  }

  /** 将当前收件箱的全部未读邮件标为已读；有剩余时询问是否重试。 */
  async function markAllInboxRead(): Promise<void> {
    if (!accountId || markingAllRead) return
    const targetAccountId = accountId
    const targetFolder = folder
    setMarkingAllRead(true)
    try {
      let result = await mailApi.markAllRead({
        accountId: targetAccountId,
        folder: targetFolder,
      })
      // 剩余未读统一询问用户是否重试，不区分新到邮件与未改成功的邮件；
      // 本次一封都没标成说明重试也不会前进，直接提示剩余数量，避免无限确认框。
      while (result.remaining > 0 && result.marked > 0) {
        const retry = window.confirm(
          `还有 ${result.remaining} 封未读未能标记为已读，是否再试一次？`,
        )
        if (!retry) break
        result = await mailApi.markAllRead({
          accountId: targetAccountId,
          folder: targetFolder,
        })
      }
      if (result.remaining === 0) {
        showNotice(
          'ok',
          result.marked > 0
            ? `已将 ${result.marked} 封邮件标为已读`
            : '没有未读邮件',
        )
      } else {
        showNotice(
          'warning',
          `还有 ${result.remaining} 封未读未能标记为已读，请稍后再试`,
        )
      }
      await loadState()
      await loadListRef.current()
    } catch (cause) {
      showNotice('error', `全部标为已读失败：${describeError(cause)}`)
    } finally {
      setMarkingAllRead(false)
    }
  }

  async function toggleRead(item: MailSummary): Promise<void> {
    const read = item.unread
    setItems((current) =>
      current.map((row) =>
        row.ref === item.ref ? { ...row, unread: !read } : row,
      ),
    )
    setState((current) =>
      current
        ? adjustUnread(current, item.accountId, item.folder, read ? -1 : 1)
        : current,
    )
    try {
      await mailApi.markRead([item.ref], read)
      showNotice('ok', read ? '已标记为已读' : '已标记为未读')
    } catch (cause) {
      setItems((current) =>
        current.map((row) =>
          row.ref === item.ref ? { ...row, unread: item.unread } : row,
        ),
      )
      setState((current) =>
        current
          ? adjustUnread(current, item.accountId, item.folder, read ? 1 : -1)
          : current,
      )
      showNotice('error', `更新已读状态失败：${describeError(cause)}`)
    }
  }

  async function toggleFlag(item: MailSummary): Promise<void> {
    const flagged = !item.flagged
    setItems((current) =>
      current.map((row) =>
        row.ref === item.ref ? { ...row, flagged } : row,
      ),
    )
    try {
      await mailApi.markFlagged([item.ref], flagged)
      showNotice('ok', flagged ? '已加星标' : '已取消星标')
    } catch (cause) {
      setItems((current) =>
        current.map((row) =>
          row.ref === item.ref ? { ...row, flagged: item.flagged } : row,
        ),
      )
      showNotice('error', `更新星标失败：${describeError(cause)}`)
    }
  }

  async function deleteMessage(item: MailSummary): Promise<void> {
    if (
      !window.confirm(`删除「${item.subject || '(无主题)'}」？`)
    ) {
      return
    }
    try {
      const result = await mailApi.remove([item.ref])
      setItems((current) =>
        current.filter((row) => row.ref !== item.ref),
      )
      await loadState()
      const done = result.permanent
        ? '邮件已永久删除'
        : result.folder
          ? `邮件已移入「${result.folder}」`
          : '邮件已删除'
      if (result.warning) {
        showNotice('warning', `${done}，但后续同步失败：${result.warning}`)
      } else {
        showNotice('ok', done)
      }
    } catch (cause) {
      showNotice('error', `删除失败：${describeError(cause)}`)
    }
  }

  async function startReply(
    item: MailSummary,
    mode: 'reply' | 'replyAll' | 'forward',
  ): Promise<void> {
    try {
      // 回复/转发默认用浮窗，保持轻量；需要时再切换到页面。
      setComposeView('modal')
      const [meta, body] = await Promise.all([
        mailApi.message(item.ref),
        mailApi.body(item.ref, { markInlineCids: true }),
      ])
      const account = accounts.find(
        (entry) => entry.id === item.accountId,
      )
      if (!account) throw new Error('邮件账号不存在')
      const state = composeFromMessage(
        meta,
        mode,
        {
          id: account.id,
          email: account.email,
        },
        body,
      )
      if (mode === 'forward') {
        const exported = await exportForwardAttachments(meta)
        state.attachments = exported.attachments
        if (exported.failed > 0) {
          showNotice(
            'warning',
            `有 ${exported.failed} 个附件导出失败，请在写信页手动添加`,
          )
        }
      }
      composeSession.open(state)
      setComposeOpen(true)
    } catch (cause) {
      showNotice('error', `准备${mode === 'forward' ? '转发' : '回复'}失败：${describeError(cause)}`)
    }
  }

  function composeAccount(preferredId?: string) {
    const sendable = accounts.filter(
      (account) => account.enabled && isSmtpEnabled(account),
    )
    return (
      sendable.find((account) => account.id === preferredId) ??
      sendable.find((account) => account.id === accountId) ??
      sendable[0] ??
      null
    )
  }

  function startCompose(): void {
    // 有未发送的内容时恢复原来的写信页，不新建、不覆盖。
    if (compose) {
      setComposeOpen(true)
      return
    }
    const account = composeAccount()
    if (!account) {
      showNotice('error', '请先在设置中添加并启用一个已开启 SMTP 发信的账号')
      setPanel('settings')
      return
    }
    // 新建写信默认铺满页面；回复/转发才默认浮窗。
    setComposeView('inline')
    composeSession.open({
      mode: 'new',
      accountId: account.id,
      to: '',
      cc: '',
      bcc: '',
      subject: '',
      body: '',
      attachments: [],
      quoteImages: {},
      references: [],
      sessionKey: 0,
    })
    setComposeOpen(true)
  }

  function composeToContact(contact: ContactRow): void {
    const account = composeAccount(contact.accountId)
    if (!account) {
      showNotice('error', '请先在设置中添加并启用一个已开启 SMTP 发信的账号')
      setPanel('settings')
      return
    }
    // 从联系人发起也是新建写信，默认铺满页面。
    setComposeView('inline')
    composeSession.open({
      mode: 'new',
      accountId: account.id,
      to: contact.name
        ? `${contact.name} <${contact.email}>`
        : contact.email,
      cc: '',
      bcc: '',
      subject: '',
      body: '',
      attachments: [],
      quoteImages: {},
      references: [],
      sessionKey: 0,
    })
    setComposeOpen(true)
  }

  function openDrafts(): void {
    hideCompose()
    setPanel('mail')
    setDraftsView(true)
    void loadDrafts()
  }

  /**
   * 云端草稿：把服务器上的草稿邮件还原成写信状态。
   * 正文按阅读链路清洗并保留内嵌图；普通附件导出到临时区供再次发送。
   */
  async function openRemoteDraft(item: MailSummary): Promise<void> {
    const account = accounts.find((entry) => entry.id === item.accountId)
    if (!account) throw new Error('邮件账号不存在')
    const [meta, body] = await Promise.all([
      mailApi.message(item.ref),
      mailApi.body(item.ref, { markInlineCids: true }),
    ])
    const exported = await exportForwardAttachments(meta)
    // 继续编辑草稿属于写信场景，默认铺满页面。
    setComposeView('inline')
    composeSession.open(
      remoteDraftToCompose(meta, body, account.id, exported.attachments),
    )
    setComposeOpen(true)
    setDraftsView(false)
    if (exported.failed > 0) {
      showNotice(
        'warning',
        `有 ${exported.failed} 个附件导出失败，请在写信页重新添加`,
      )
    }
  }

  async function openDraft(
    draft: DraftRow,
    options?: { auto?: boolean },
  ): Promise<void> {
    // 助手自动载入时用户可能正在写另一封邮件；不覆盖未保存的内容，
    // 草稿已经落库，提示用户到草稿箱查看。
    if (options?.auto && compose && isComposeDirty(compose)) {
      showNotice(
        'warning',
        '助手已保存草稿；当前写信内容未受影响，可在草稿箱查看新草稿',
      )
      return
    }
    // 草稿只保存 cid；按 sourceRef 重新拉取正文，恢复引用图片与超限引用。
    let state = draftToCompose(draft)
    try {
      state = await hydrateDraftQuotes(state, (ref) =>
        mailApi.body(ref, { markInlineCids: true }),
      )
    } catch {
      // 引用恢复失败时按草稿内容打开，用户仍可编辑与发送。
    }
    // 继续编辑本地草稿同样属于写信场景，默认铺满页面。
    setComposeView('inline')
    composeSession.open(state)
    setComposeOpen(true)
    setDraftsView(false)
  }

  // 事件 handler 只建立一次，通过 ref 调用最新渲染的 openDraft，
  // 避免闭包里的写信会话状态过期。
  useEffect(() => {
    openDraftRef.current = openDraft
  }, [openDraft])

  // 助手写完草稿时宿主会打开主界面并带上 openDraft 参数。
  // 页面启动后载入这封草稿，并清掉参数，避免刷新时重复打开。
  useEffect(() => {
    const openDraftId = new URLSearchParams(location.search).get('openDraft')
    if (!openDraftId) return
    const url = new URL(location.href)
    url.searchParams.delete('openDraft')
    history.replaceState(null, '', url)
    void mailApi.drafts
      .get(openDraftId)
      .then((draft) => {
        if (!draft) return
        setPanel('mail')
        return openDraftRef.current(draft, { auto: true })
      })
      .catch(() => undefined)
  }, [])

  async function deleteDraft(draft: DraftRow): Promise<void> {
    if (
      !window.confirm(
        `删除草稿「${draft.subject || '(无主题)'}」？`,
      )
    ) {
      return
    }
    try {
      await mailApi.drafts.remove(draft.id)
      setDrafts((current) =>
        current.filter((item) => item.id !== draft.id),
      )
      if (compose?.draftId === draft.id) {
        composeSession.update({ draftId: undefined })
      }
      showNotice('ok', '草稿已删除')
    } catch (cause) {
      showNotice('error', `删除草稿失败：${describeError(cause)}`)
    }
  }

  /** 主动关闭写信：丢弃内容前由会话统一确认。 */
  function closeCompose(): void {
    if (composeSession.close()) setComposeOpen(false)
  }

  /** 切换左侧导航：只隐藏写信页，保留未发送的内容，下次点“写信”即可恢复。 */
  function hideCompose(): void {
    setComposeOpen(false)
  }

  async function sendCompose(
    latestSendHtml: string,
    latestDraftHtml: string,
  ): Promise<void> {
    // 先把正文里的 data URL 图片落盘并换成 cid，再交给逻辑层组装 MIME。
    const forwardedTokens =
      compose?.attachments
        .filter((item) => item.source)
        .map((item) => item.token) ?? []
    let prepared: PreparedOutgoing | null = null
    let sent = false
    try {
      prepared = await prepareOutgoingHtml(
        latestSendHtml,
        compose?.quoteImages ?? {},
      )
      // 发送失败时无论当前在哪个页面，都回到写信页展示错误。
      sent = await composeSession.send(
        prepared.html,
        latestDraftHtml,
        prepared.inlineImages,
      )
      if (!sent) setComposeOpen(true)
    } catch (cause) {
      showNotice('error', `发送失败：${describeError(cause)}`)
      setComposeOpen(true)
    } finally {
      // 本次写入的内嵌图始终可清理；转发附件只在发送成功后清理，
      // 失败时草稿仍引用这些临时文件，交给启动时的 24 小时清理。
      if (prepared) {
        await mailApi
          .tempImage.clear(
            sent
              ? [...prepared.tempTokens, ...forwardedTokens]
              : prepared.tempTokens,
          )
          .catch(() => undefined)
      }
    }
  }

  function renderComposePanel(inline: boolean): JSX.Element | null {
    if (!compose) return null
    return (
      <ComposePanel
        key={compose.sessionKey}
        inline={inline}
        onToggleLayout={() =>
          setComposeView((current) =>
            current === 'inline' ? 'modal' : 'inline',
          )
        }
        compose={compose}
        accounts={accounts}
        busy={composeBusy}
        notice={composeNotice}
        onChange={composeSession.update}
        onClose={closeCompose}
        onSend={(latestSendHtml, latestDraftHtml) =>
          void sendCompose(latestSendHtml, latestDraftHtml)
        }
        onSaveDraft={(latestHtml) =>
          void composeSession.saveDraft(latestHtml)
        }
        onSaveRemoteDraft={(latestHtml) =>
          void composeSession.saveRemoteDraft(latestHtml)
        }
        onDeleteDraft={() => void composeSession.deleteDraft()}
      />
    )
  }

  if (bootError) {
    return (
      <div className="mail-app mail-boot">
        <div className="notice danger">
          邮件界面加载失败：{bootError}
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => window.location.reload()}
        >
          重新加载
        </button>
      </div>
    )
  }

  if (!state) {
    return <div className="mail-app mail-boot">正在加载邮件…</div>
  }

  const composeInline =
    compose !== null && composeOpen && composeView === 'inline'

  return (
    <div className="mail-app">
      <FolderRail
        accounts={accounts}
        folders={state.folders}
        selectedAccountId={accountId}
        selectedFolder={folder}
        syncing={syncing}
        panel={panel}
        draftsView={draftsView}
        composing={composeVisible}
        draftCount={drafts.length}
        onSelectFolder={selectFolder}
        onRefreshFolders={(id) => void refreshFolders(id)}
        onCompose={startCompose}
        onDrafts={openDrafts}
        onPanel={(next) => {
          hideCompose()
          setPanel(next)
          // 草稿箱是邮件面板的内部视图；切到其他面板时一并退出。
          setDraftsView(false)
        }}
      />

      <main className="mail-main">
        {composeInline && renderComposePanel(true)}

        {!composeInline && panel === 'mail' && draftsView && (
          <DraftsView
            drafts={drafts}
            loading={draftsLoading}
            onOpen={openDraft}
            onDelete={(draft) => void deleteDraft(draft)}
          />
        )}

        {!composeInline && panel === 'mail' && !draftsView && !accountId && (
          <section className="panel empty-state">
            <Mail size={32} />
            <h2>还没有邮件账号</h2>
            <p>添加 IMAP 账号后即可同步收件箱，配置 SMTP 后可以发信。</p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setPanel('settings')}
            >
              <Settings size={14} />
              去设置
            </button>
          </section>
        )}

        {!composeInline && panel === 'mail' && !draftsView && accountId && (
          <MessageList
            items={items}
            loading={listLoading}
            error={listError}
            showRecipients={showRecipients}
            searching={searchActive}
            query={query}
            from={from}
            since={since}
            before={before}
            unreadOnly={unreadOnly}
            hasAttachments={hasAttachments}
            hasMore={hasMore}
            syncing={syncing.includes(accountId)}
            showMarkAllRead={folder.toUpperCase() === 'INBOX'}
            markingAllRead={markingAllRead}
            bodySync={bodySync}
            bodyPlan={bodyPlan}
            bodyPlanLoading={bodyPlanLoading}
            emptyText={
              searchActive
                ? '没有匹配的邮件'
                : currentAccount
                  ? '这个文件夹还没有邮件'
                  : '邮件账号不可用'
            }
            onSearch={submitSearch}
            onClearSearch={clearSearch}
            onRefresh={() => void syncCurrentFolder()}
            onMarkAllRead={() => void markAllInboxRead()}
            onPlanBodies={() => void refreshBodyPlan()}
            onSyncBodies={(scope) => void startBodySync(scope)}
            onCancelBodySync={() => void cancelBodySync()}
            onLoadMore={() => void loadMore()}
            onOpen={(item) => void openMessage(item)}
            onReply={(item) => void startReply(item, 'reply')}
            onForward={(item) => void startReply(item, 'forward')}
            onToggleRead={(item) => void toggleRead(item)}
            onToggleFlag={(item) => void toggleFlag(item)}
            onDelete={(item) => void deleteMessage(item)}
          />
        )}

        {!composeInline && panel === 'contacts' && (
          <ContactsPanel accounts={accounts} onComposeTo={composeToContact} />
        )}

        {!composeInline && panel === 'settings' && (
          <SettingsPanel
            accounts={accounts}
            syncIntervalMs={state.syncIntervalMs}
            bodySyncs={bodySyncs}
            onChanged={async () => {
              await loadState()
              await loadDrafts()
            }}
          />
        )}
      </main>

      {compose && composeView === 'modal' && renderComposePanel(false)}
    </div>
  )
}

/** YYYY-MM-DD → 本地当天 00:00（含）；空值或非法日期返回 undefined。 */
function dayStart(value: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return undefined
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  )
  return Number.isNaN(date.getTime()) ? undefined : date.getTime()
}

/** YYYY-MM-DD → 本地次日 00:00（不含），让结束日包含当天。 */
function dayAfter(value: string): number | undefined {
  const start = dayStart(value)
  if (start === undefined) return undefined
  const date = new Date(start)
  date.setDate(date.getDate() + 1)
  return date.getTime()
}

function preferredFolder(folders: FolderInfo[] | undefined): string {
  if (!folders || folders.length === 0) return 'INBOX'
  const inbox = folders.find(
    (item) => item.name.toUpperCase() === 'INBOX',
  )
  return inbox?.name ?? folders[0]!.name
}

/** 已发送文件夹的常见名称；旧库还没写入 specialUse 时兜底。 */
const SENT_FOLDER_NAMES = new Set([
  'sent',
  'sent items',
  'sent messages',
  'sent mail',
  '已发送',
  '已发送邮件',
  '已发送箱',
  '寄件备份',
  '寄件備份',
])

/** 草稿文件夹的常见名称；旧库还没写入 specialUse 时兜底。 */
const DRAFT_FOLDER_NAMES = new Set([
  'drafts',
  'draft',
  '草稿',
  '草稿箱',
  '草稿夹',
  '草稿夾',
])

/** 已发送/草稿的列表应显示收件人而不是发件人。 */
function isRecipientFolder(folder: FolderInfo | undefined): boolean {
  return isSentFolder(folder) || isDraftsFolder(folder)
}

function isSentFolder(folder: FolderInfo | undefined): boolean {
  return specialUseOrName(folder, '\\Sent', SENT_FOLDER_NAMES)
}

/** 云端草稿邮件点开应进入写信界面。 */
function isDraftsFolder(folder: FolderInfo | undefined): boolean {
  return specialUseOrName(folder, '\\Drafts', DRAFT_FOLDER_NAMES)
}

function specialUseOrName(
  folder: FolderInfo | undefined,
  specialUse: string,
  names: Set<string>,
): boolean {
  if (!folder) return false
  if (folder.specialUse === specialUse) return true
  const leaf = folder.delimiter
    ? folder.name.split(folder.delimiter).pop()
    : folder.name
  return names.has((leaf ?? folder.name).toLowerCase())
}

/** mail:changed 是否来自已读、星标、移动、删除等邮件状态变化。 */
function isMessageStateChange(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)['reason'] === 'messages'
  )
}

/** mail:bodies 的 payload 来自宿主桥；逐字段校验，格式不对就忽略。 */
function bodyProgressOf(value: unknown): BodySyncProgress | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const type = raw['type']
  if (
    type !== 'running' &&
    type !== 'cancelling' &&
    type !== 'done' &&
    type !== 'cancelled' &&
    type !== 'error'
  ) {
    return null
  }
  const accountId = raw['accountId']
  const folder = raw['folder']
  const scope = raw['scope']
  if (
    typeof accountId !== 'string' ||
    typeof folder !== 'string' ||
    (scope !== 'recent50' && scope !== 'recent200' && scope !== 'all')
  ) {
    return null
  }
  const taskId = numberField(raw['taskId'])
  const seq = numberField(raw['seq'])
  const done = numberField(raw['done'])
  const total = numberField(raw['total'])
  const failed = numberField(raw['failed'])
  if (
    taskId === null ||
    seq === null ||
    done === null ||
    total === null ||
    failed === null
  ) {
    return null
  }
  const error = raw['error']
  return {
    type,
    taskId,
    seq,
    accountId,
    folder,
    scope,
    done,
    total,
    failed,
    ...(typeof error === 'string' ? { error } : {}),
  }
}

function numberField(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function adjustUnread(
  state: MailState,
  accountId: string,
  folder: string,
  delta: number,
): MailState {
  const folders = state.folders[accountId]
  if (!folders) return state
  return {
    ...state,
    folders: {
      ...state.folders,
      [accountId]: folders.map((item) =>
        item.name === folder
          ? {
              ...item,
              unreadCount: Math.max(0, item.unreadCount + delta),
            }
          : item,
      ),
    },
  }
}
