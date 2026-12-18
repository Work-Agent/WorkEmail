// ─── 邮件详情页（资源页） ───────────────────────────────────────────
//
// 正文只读展示，支持星标/移动/删除以及回复、全部回复、转发。
// 页面地址由宿主的资源标签给出（plugin://email/content?ref=...），
// 打开时用 mail.body + mail.message 组装阅读数据。HTML 正文放进无
// allow-same-origin 的 sandbox iframe，CSP 默认拒绝一切网络请求；
// 外链只在父页面确认后交给 shell/native 的 openExternal，且只接受
// http(s)。写信复用 page/shared/compose 的组件与会话逻辑，与本页实例绑定。

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createRoot } from 'react-dom/client'
import {
  AlertTriangle,
  Download,
  ExternalLink,
  Eye,
  FolderInput,
  Forward,
  Mail,
  Paperclip,
  RefreshCw,
  Reply,
  ReplyAll,
  RotateCcw,
  RotateCw,
  ShieldAlert,
  Star,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import type {
  EmailInlineImageSkipped,
  MailHeader,
  PendingInlineImage,
  RemoteImage,
} from '../shared/types'
import {
  closeCurrentTab,
  describeError,
  formatAddresses,
  formatDate,
  formatSize,
  hostCommand,
  pluginCall,
  setTabTitle,
  workStudioBridge,
} from '../shared/page-client'
import { isTrashFolder, isTrashFolderName } from '../shared/folders'
import {
  INLINE_IMAGE_TYPES,
  normalizeContentId,
  normalizeImageType,
} from '../logic/mime/inline-image'
import { parseEmailRef } from '../logic/ref'
import { initTheme, type Theme } from '../shared/theme'
import { mailApi } from './shared/api'
import { ComposePanel } from './shared/compose/ComposePanel'
import {
  composeFromMessage,
  prependReplyContent,
  type ReplyInitialContent,
} from './shared/compose/compose'
import {
  exportForwardAttachments,
  prepareOutgoingHtml,
  type PreparedOutgoing,
} from './shared/compose/outgoing'
import { useComposeSession } from './shared/compose/useComposeSession'
import { ToastProvider, useToast } from './shared/toast'
import {
  isSmtpEnabled,
  type AccountInfo,
  type AttachmentMeta,
  type LargeAttachment,
  type MailBodyView,
  type MailMessageMeta,
  type MailState,
  type ReplyRequestView,
} from './shared/types'
import './styles.css'

interface EmailDetailData {
  ref: string
  header: MailHeader
  flags: string[]
  text: string
  html?: string
  htmlOmitted?: 'too_large' | 'offline'
  inlineImagesSkipped?: EmailInlineImageSkipped[]
  inlineImagesPending?: PendingInlineImage[]
  inlineImagesOmitted: boolean
  attachments: AttachmentMeta[]
  remoteImages: RemoteImage[]
  /** 正文剥离出来的超大附件（目前为阿里企业邮）。 */
  largeAttachments?: LargeAttachment[]
  truncated: boolean
  readOnly: true
}

interface AttachmentAction {
  part: string
  filename: string
  contentType: string
  size: number
}

interface Notice {
  kind: 'ok' | 'warning' | 'danger'
  text: string
}

interface RemoteImageResult {
  url: string
  dataUrl?: string
  contentType?: string
  size?: number
  cached?: boolean
  error?: string
}

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024

/** 与逻辑层预览规则一致：位图且不超过 2MB。 */
function canPreview(item: { contentType: string; size: number }): boolean {
  return (
    INLINE_IMAGE_TYPES.has(normalizeImageType(item.contentType)) &&
    item.size > 0 &&
    item.size <= MAX_PREVIEW_BYTES
  )
}

/** 把已确认加载的远程图片替换为 data URL；未加载的保留占位。 */
function applyRemoteImages(
  html: string,
  images: Map<string, string>,
): string {
  if (images.size === 0) return html
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  let changed = false
  for (const image of parsed.querySelectorAll('img[data-remote-src]')) {
    const source = image.getAttribute('data-remote-src') ?? ''
    const dataUrl = images.get(source)
    if (!dataUrl) continue
    image.setAttribute('src', dataUrl)
    // 保留原始地址：图片查看器保存时交给逻辑层核对并取名称。
    image.setAttribute('data-remote-url', source)
    image.removeAttribute('data-remote-src')
    if (image.getAttribute('alt') === '远程图片未加载') {
      image.removeAttribute('alt')
    }
    changed = true
  }
  return changed ? parsed.body.innerHTML : html
}

/** 解析内联样式里的像素值（允许省略单位与 !important）。 */
function stylePx(
  style: string | null,
  property: string,
): number | undefined {
  if (!style) return undefined
  const match = new RegExp(
    `(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`,
    'i',
  ).exec(style)
  const value = match?.[1]?.replace(/!\s*important/i, '').trim()
  if (!value) return undefined
  const px = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(value)
  if (!px) return undefined
  const number = Number(px[1])
  return Number.isFinite(number) && number > 0 ? number : undefined
}

function imageDimension(
  image: Element,
  attribute: 'width' | 'height',
): number | undefined {
  const raw = image.getAttribute(attribute)?.replace(/\s*px\s*$/i, '').trim()
  if (raw) {
    const number = Number(raw)
    if (Number.isFinite(number) && number > 0) return number
  }
  return stylePx(image.getAttribute('style'), attribute)
}

function isCircularPlaceholder(image: Element): boolean {
  const style = image.getAttribute('style') ?? ''
  const match = /(?:^|;)\s*border-radius\s*:\s*([^;]+)/i.exec(style)
  const value = match?.[1]?.replace(/!\s*important/i, '').trim()
  return value === '50%'
}

/**
 * 未加载的远程图片不能直接作为 <img> 占位：原图的固定宽高、
 * border-radius:50% 会被浏览器作用到破损图片上，导致文字裁剪、圆形变形、
 * 溢出表格单元格并覆盖相邻文字。这里把纯占位替换为可点击的 span，
 * 并保留原图属性供加载成功后原位还原；已加载图片不受影响。
 */
function prepareRemotePlaceholders(html: string): string {
  if (!html.includes('data-remote-src')) return html
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  let changed = false
  for (const image of parsed.querySelectorAll('img[data-remote-src]')) {
    const source = image.getAttribute('data-remote-src') ?? ''
    if (!source) continue
    const width = imageDimension(image, 'width')
    const height = imageDimension(image, 'height')
    const compact =
      width !== undefined &&
      height !== undefined &&
      (width <= 80 || height <= 40)
    const rawAlt = image.getAttribute('alt')?.trim() ?? ''
    const alt = rawAlt && rawAlt !== '远程图片未加载' ? rawAlt : ''
    const label = alt || '远程图片未加载'
    const placeholder = parsed.createElement('span')
    placeholder.setAttribute('class', 'email-remote-placeholder')
    placeholder.setAttribute('data-remote-placeholder', 'true')
    placeholder.setAttribute('data-remote-url', source)
    placeholder.setAttribute('role', 'img')
    placeholder.setAttribute('aria-label', label)
    placeholder.setAttribute('title', label)
    if (alt) placeholder.setAttribute('data-remote-alt', alt)
    for (const attribute of ['width', 'height', 'style', 'title'] as const) {
      const value = image.getAttribute(attribute)
      if (value !== null && value !== '') {
        placeholder.setAttribute(`data-remote-${attribute}`, value)
      }
    }
    if (compact) {
      placeholder.setAttribute('data-remote-placeholder-size', 'compact')
      placeholder.style.width = `${width}px`
      placeholder.style.height = `${height}px`
      if (isCircularPlaceholder(image)) placeholder.style.borderRadius = '50%'
    } else {
      placeholder.textContent = label
    }
    image.replaceWith(placeholder)
    changed = true
  }
  return changed ? parsed.body.innerHTML : html
}

/**
 * 把已加载的内嵌图补丁应用到正文。iframe 重建时用：
 * 已显示的图片不会因为 remoteData 等变化退回占位。
 */
function applyInlinePatches(
  html: string,
  patches: Map<string, string>,
): string {
  if (patches.size === 0) return html
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  let changed = false
  for (const image of parsed.querySelectorAll('img[data-inline-state]')) {
    const cid = normalizeContentId(
      image.getAttribute('data-inline-cid') ?? '',
    ).toLowerCase()
    const dataUrl = patches.get(cid)
    if (!cid || !dataUrl) continue
    image.setAttribute('src', dataUrl)
    image.removeAttribute('data-inline-state')
    if (image.getAttribute('alt') === '图片加载中…') {
      image.removeAttribute('alt')
    }
    changed = true
  }
  return changed ? parsed.body.innerHTML : html
}

/** 查看器展示与另存所需的信息；contentId 优先，远程图退化为 url。 */
interface ImageViewerState {
  src: string
  name: string
  contentId?: string
  remoteUrl?: string
  width?: number
  height?: number
}

/** 图片 data URL 只接受位图白名单；单张上限与逻辑层一致（5MB 字节）。 */
const VIEWER_IMAGE_PATTERN =
  /^data:image\/(?:png|jpe?g|gif|webp|bmp|x-ms-bmp);base64,/i
const MAX_VIEWER_DATA_URL = 8 * 1024 * 1024
const MAX_VIEWER_NAME = 200
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
}

/** 远程图片展示名：取 URL 路径最后一段，失败时用 alt。 */
function remoteImageNameOf(url: string): string {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? ''
    try {
      return decodeURIComponent(last)
    } catch {
      return last
    }
  } catch {
    return ''
  }
}

/** iframe 上报的图片点击消息 → 查看器状态；字段不可信，逐项校验。 */
function viewerImageOf(payload: {
  src?: unknown
  alt?: unknown
  contentId?: unknown
  remoteUrl?: unknown
  width?: unknown
  height?: unknown
}): ImageViewerState | null {
  const src = typeof payload.src === 'string' ? payload.src : ''
  if (!VIEWER_IMAGE_PATTERN.test(src) || src.length > MAX_VIEWER_DATA_URL) {
    return null
  }
  const contentId =
    typeof payload.contentId === 'string'
      ? payload.contentId.trim().slice(0, 998)
      : ''
  const remoteUrl =
    typeof payload.remoteUrl === 'string' &&
    payload.remoteUrl.length <= 4096 &&
    /^https?:\/\//i.test(payload.remoteUrl)
      ? payload.remoteUrl
      : ''
  const alt =
    typeof payload.alt === 'string'
      ? payload.alt.trim().slice(0, MAX_VIEWER_NAME)
      : ''
  const sizeOf = (value: unknown): number | undefined => {
    const size = Number(value)
    return Number.isInteger(size) && size > 0 && size <= 100_000
      ? size
      : undefined
  }
  const width = sizeOf(payload.width)
  const height = sizeOf(payload.height)
  // 邮件里的 1×1/2×2 撑高或跟踪像素不值得弹窗。
  if (width && height && width * height <= 16) return null
  return {
    src,
    name: alt || remoteImageNameOf(remoteUrl) || '图片',
    ...(contentId ? { contentId } : {}),
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
  }
}

/** 另存对话框的默认文件名：沿用 alt/URL 名，缺扩展名时按 MIME 补齐。 */
function imageSaveName(name: string, src: string): string {
  const match = /^data:([^;,]+);base64,/i.exec(src)
  const type = normalizeImageType(match?.[1] ?? '')
  const extension = IMAGE_EXTENSIONS[type] ?? 'png'
  return /\.[A-Za-z0-9]{1,8}$/.test(name)
    ? name
    : `${name}.${extension}`
}

/**
 * 把正文末尾的引用块（最外层最后一个 blockquote）包成可折叠的 details。
 * 邮件里的 class/id 已在清洗阶段移除，只能依赖 blockquote 标签识别；
 * 识别不到时原样返回，不猜测，避免把普通排版折叠起来。
 */
function wrapQuotedContent(html: string, open = false): string {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const quotes = Array.from(parsed.body.querySelectorAll('blockquote')).filter(
    (quote) => quote.parentElement?.closest('blockquote') === null,
  )
  const quote = quotes.at(-1)
  if (!quote) return html

  const details = parsed.createElement('details')
  details.className = 'mail-quote'
  // 文档重建（如正文更新）时沿用用户当前的展开状态，避免引用被重新折叠。
  if (open) details.setAttribute('open', '')
  const summary = parsed.createElement('summary')
  summary.className = 'mail-quote-toggle'
  const show = parsed.createElement('span')
  show.className = 'mail-quote-show'
  show.textContent = '显示引用内容'
  const hide = parsed.createElement('span')
  hide.className = 'mail-quote-hide'
  hide.textContent = '隐藏引用内容'
  summary.append(show, hide)
  quote.parentNode?.insertBefore(details, quote)
  // summary 必须是 details 的第一个子元素，否则浏览器会用默认摘要“详情”。
  details.append(summary, quote)
  return parsed.body.innerHTML
}

const REPLY_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/

/** 启动参数里的回复请求 id；格式不对时当作没有，避免把任意字符串传给 API。 */
function replyRequestIdOf(value: string | null | undefined): string | null {
  const id = typeof value === 'string' ? value.trim() : ''
  return REPLY_REQUEST_ID_PATTERN.test(id) ? id : null
}

/** 比较两封邮件的引用；目录编码差异不应导致已打开详情页漏掉事件。 */
function sameMessageRef(left: string, right: string): boolean {
  if (left === right) return true
  const a = parseEmailRef(left)
  const b = parseEmailRef(right)
  return (
    a?.type === 'message' &&
    b?.type === 'message' &&
    a.accountId === b.accountId &&
    a.folder === b.folder &&
    a.uid === b.uid
  )
}

/** flags 顺序不一致也不算变化，避免无意义地触发星标按钮重渲染。 */
function sameFlags(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((flag) => right.includes(flag))
  )
}

function DetailPage(): JSX.Element {
  const [data, setData] = useState<EmailDetailData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [theme, setTheme] = useState<Theme>('light')
  const [frameHeight, setFrameHeight] = useState(320)
  const [pendingLink, setPendingLink] = useState<string | null>(null)
  const [flags, setFlags] = useState<string[]>([])
  const toast = useToast()
  const [busy, setBusy] = useState<string | null>(null)
  // 正文占位图是并发可点的，用计数显示“正在加载图片…”。
  const [inlineLoading, setInlineLoading] = useState(0)
  const [invalidated, setInvalidated] = useState(false)
  const [moveOpen, setMoveOpen] = useState(false)
  const [folders, setFolders] = useState<Array<{ name: string }>>([])
  const [deleteOpen, setDeleteOpen] = useState(false)
  // 当前邮件位于回收站时，删除即永久删除，弹窗文案与按钮需要区分。
  const [inTrash, setInTrash] = useState(false)
  const [preview, setPreview] = useState<{
    name: string
    dataUrl: string
  } | null>(null)
  const [viewer, setViewer] = useState<ImageViewerState | null>(null)
  const [ref] = useState(
    () => new URLSearchParams(location.search).get('ref'),
  )
  // 助手回复请求：启动时从 query 取，已打开页面通过 mail:reply 事件取。
  const [replyRequestId, setReplyRequestId] = useState<string | null>(() =>
    replyRequestIdOf(new URLSearchParams(location.search).get('reply')),
  )
  const [accounts, setAccounts] = useState<AccountInfo[]>([])
  const [composeOpen, setComposeOpen] = useState(false)
  const [composeInline, setComposeInline] = useState(false)
  const frameRef = useRef<HTMLIFrameElement>(null)
  // 回复请求消费在 effect 中异步执行；通过 ref 调用最新渲染的 startReply。
  const startReplyRef = useRef<
    (
      mode: 'reply' | 'replyAll' | 'forward',
      initial?: ReplyInitialContent,
    ) => Promise<void>
  >(async () => undefined)
  // 同时收到 query 与事件时同一请求只处理一次。
  const handledReplyRequestsRef = useRef(new Set<string>())
  // 页面首次打开时按源邮件兜底查一次，覆盖事件早于页面订阅的竞态。
  const replyFallbackCheckedRef = useRef(false)
  // 页面侧记录的引用展开状态；srcdoc 重建时用来恢复，不参与 React 渲染。
  const quoteOpenRef = useRef(false)
  // srcdoc 只在正文变化时重建；构建时读取最新的主题作为初始样式。
  const themeRef = useRef(theme)
  themeRef.current = theme
  // 消息监听只注册一次，点击占位加载时从这里取最新正文与引用。
  const dataRef = useRef<EmailDetailData | null>(null)
  dataRef.current = data
  // 只采用最后一次状态刷新的结果，避免连续事件乱序覆盖成旧 flags。
  const flagRefreshSeqRef = useRef(0)
  // 同一张图正在加载时忽略重复点击；成功后由新的正文替换占位。
  const inlineLoadingRef = useRef(new Set<string>())
  // 每封邮件只启动一轮自动补图；正文更新不会重启队列。
  const autoInlineStartedRef = useRef(false)
  // 已加载图片的数据；逐张替换 iframe 内的占位，不重建整篇正文。
  const inlinePatchesRef = useRef(new Map<string, string>())
  // 已加载远程图片的数据；同样原位替换占位，iframe 重建时从 patch 恢复。
  const remotePatchesRef = useRef(new Map<string, string>())
  const remoteLoadingRef = useRef(new Set<string>())

  // 写信会话：与主页面共用同一套发送/草稿逻辑，但实例各自维护、互不干扰。
  const composeSession = useComposeSession({
    onSent: (result) => {
      setComposeOpen(false)
      setComposeInline(false)
      if (result.warning) {
        toast.warning(
          `邮件已发送，但保存到已发送文件夹失败：${result.warning}`,
        )
      } else {
        toast.success('邮件已发送')
      }
    },
    onError: (text) => toast.error(text),
  })

  // 内联写信铺满视口；正文较长时先回到顶部，避免写信页被滚动位置截掉。
  useEffect(() => {
    if (composeOpen && composeInline) window.scrollTo(0, 0)
  }, [composeOpen, composeInline])

  useEffect(() => {
    void initTheme(setTheme)
    if (!ref) {
      setError('缺少邮件引用：请从 WorkStudio 资源面板或侧栏列表打开邮件')
      return
    }
    // 正文先显示；内嵌图以 pending 占位随后逐张加载，已缓存的远程图片
    // 先静默取出，正文渲染时直接显示；未缓存的远程图保持占位等待点击。
    autoInlineStartedRef.current = false
    inlinePatchesRef.current = new Map()
    remotePatchesRef.current = new Map()
    remoteLoadingRef.current.clear()
    let cancelled = false
    Promise.all([
      mailApi.bodyFast(ref, { markInlineCids: true }),
      mailApi.message(ref),
    ])
      .then(async ([body, meta]) => {
        if (body.remoteImages.length > 0) {
          try {
            const cached = await pluginCall<{ images: RemoteImageResult[] }>(
              'mail.remoteImages.load',
              {
                ref: body.ref,
                urls: body.remoteImages.map((item) => item.src),
                cachedOnly: true,
              },
            )
            for (const image of cached.images ?? []) {
              if (
                image.url &&
                image.dataUrl &&
                image.dataUrl.startsWith('data:image/')
              ) {
                remotePatchesRef.current.set(image.url, image.dataUrl)
              }
            }
          } catch {
            // 缓存读取失败不阻塞正文；远程图继续显示可点击占位。
          }
        }
        if (cancelled) return
        setData({
          ref: body.ref,
          header: body.header,
          flags: meta.flags,
          text: body.text,
          ...(body.html ? { html: body.html } : {}),
          ...(body.htmlOmitted ? { htmlOmitted: body.htmlOmitted } : {}),
          inlineImagesSkipped: body.inlineImagesSkipped,
          inlineImagesPending: body.inlineImagesPending,
          inlineImagesOmitted: body.inlineImagesOmitted,
          attachments: body.attachments,
          remoteImages: body.remoteImages,
          largeAttachments: body.largeAttachments ?? [],
          truncated: body.truncated,
          readOnly: true,
        })
        setFlags(meta.flags)
        // 打开即已读；失败不回滚正文，也不弹错误打扰阅读。
        if (!meta.flags.includes('\\Seen')) {
          void pluginCall('mail.markRead', { refs: [body.ref], read: true })
            .then(() => {
              setFlags((prev) =>
                prev.includes('\\Seen') ? prev : [...prev, '\\Seen'],
              )
            })
            .catch(() => undefined)
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(describeError(reason))
      })
    return () => {
      cancelled = true
    }
  }, [ref])

  // 清掉启动参数，避免刷新页面时再次处理已消费的回复请求。
  useEffect(() => {
    const url = new URL(location.href)
    if (!url.searchParams.has('reply')) return
    url.searchParams.delete('reply')
    history.replaceState(null, '', url)
  }, [])

  // 详情页已打开时宿主只激活标签，不刷新 URL；由插件事件通知取回复请求。
  // 同时监听邮件状态变化（如助手改星标），重新读取元数据刷新当前旗帜。
  useEffect(() => {
    const bridge = workStudioBridge()
    if (!bridge) return
    const stop = bridge.onUpdate((update) => {
      if (update.type !== 'event') return
      if (update.domain !== 'email' || update.resource !== 'events') return
      if (update.event === 'mail:changed') {
        const payload = update.data as { reason?: unknown } | null
        if (payload?.reason !== 'messages') return
        const target = dataRef.current?.ref ?? ref
        if (!target) return
        const seq = ++flagRefreshSeqRef.current
        void mailApi
          .message(target)
          .then((meta) => {
            if (seq !== flagRefreshSeqRef.current) return
            if (!sameMessageRef(dataRef.current?.ref ?? target, target)) return
            setFlags((prev) =>
              sameFlags(prev, meta.flags) ? prev : meta.flags,
            )
          })
          .catch(() => undefined)
        return
      }
      if (update.event !== 'mail:reply') return
      const payload = update.data as
        | { requestId?: unknown; ref?: unknown }
        | null
      const requestId = replyRequestIdOf(
        typeof payload?.requestId === 'string' ? payload.requestId : null,
      )
      const sourceRef =
        typeof payload?.ref === 'string' ? payload.ref.trim() : ''
      if (!requestId || !sourceRef) return
      const target = dataRef.current?.ref ?? ref
      if (!target || !sameMessageRef(target, sourceRef)) return
      setReplyRequestId(requestId)
    })
    void bridge.subscribe('email', 'events').catch(() => undefined)
    return () => {
      flagRefreshSeqRef.current += 1
      stop()
      bridge.unsubscribe('email', 'events')
    }
  }, [ref])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadedRef = data?.ref ?? null
  // 取走助手的回复请求并复用界面“回复”的同一套流程。
  // 启动 query、mail:reply 事件与首次按源邮件兜底可能同时命中，靠请求 id 去重。
  useEffect(() => {
    if (!loadedRef) return
    const requestId = replyRequestId
    if (requestId) {
      if (handledReplyRequestsRef.current.has(requestId)) return
      handledReplyRequestsRef.current.add(requestId)
    } else {
      if (replyFallbackCheckedRef.current) return
      replyFallbackCheckedRef.current = true
    }
    void mailApi.drafts
      .replyRequest({
        ref: loadedRef,
        ...(requestId ? { id: requestId } : {}),
      })
      .then(async (request: ReplyRequestView | null) => {
        if (!mountedRef.current || !request) return
        if (!sameMessageRef(request.ref, loadedRef)) return
        await startReplyRef.current(request.mode, {
          ...(request.bodyText !== undefined
            ? { text: request.bodyText }
            : {}),
          ...(request.bodyHtml !== undefined
            ? { html: request.bodyHtml }
            : {}),
        })
      })
      .catch((reason: unknown) => {
        if (mountedRef.current) {
          toast.error(`准备回复失败：${describeError(reason)}`)
        }
      })
  }, [loadedRef, replyRequestId, toast])

  // 回收站文件夹可能只靠 SPECIAL-USE 标志识别（名称未必叫 Trash），
  // 名称匹配不上时再查一次本地文件夹信息。
  useEffect(() => {
    if (!ref) return
    const parsed = parseEmailRef(ref)
    if (parsed?.type !== 'message') return
    if (isTrashFolderName(parsed.folder)) {
      setInTrash(true)
      return
    }
    let active = true
    void pluginCall<{
      folders: Record<
        string,
        Array<{ name: string; delimiter?: string; specialUse?: string }>
      >
    }>('mail.state')
      .then((state) => {
        if (!active) return
        const folder = (state.folders[parsed.accountId] ?? []).find(
          (item) => item.name === parsed.folder,
        )
        if (folder && isTrashFolder(folder)) setInTrash(true)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [ref])

  // 正文已显示后，逐张补齐首屏未拉取的内嵌图。两路并发：
  // 既能看到图片逐步出现，也不至于串行等所有往返。
  useEffect(() => {
    const current = data
    const pending = current?.inlineImagesPending ?? []
    if (!current || autoInlineStartedRef.current || pending.length === 0) {
      return
    }
    autoInlineStartedRef.current = true
    const queue = [...pending]
    let next = 0

    const loadOne = async (item: PendingInlineImage): Promise<void> => {
      const key = normalizeContentId(item.contentId).toLowerCase()
      if (inlineLoadingRef.current.has(key)) return
      inlineLoadingRef.current.add(key)
      try {
        const image = await mailApi.inlineImage.load({
          ref: current.ref,
          contentId: item.contentId,
        })
        const loadedKey = normalizeContentId(image.contentId).toLowerCase()
        // 只原位替换 iframe 里的占位；正文不重建，滚动位置不丢。
        inlinePatchesRef.current.set(loadedKey, image.dataUrl)
        frameRef.current?.contentWindow?.postMessage(
          {
            type: 'email-inline-image',
            contentId: image.contentId,
            dataUrl: image.dataUrl,
          },
          '*',
        )
        setData((prev) => {
          if (!prev) return prev
          const rest = (prev.inlineImagesPending ?? []).filter(
            (pending) =>
              normalizeContentId(pending.contentId).toLowerCase() !==
              loadedKey,
          )
          return {
            ...prev,
            inlineImagesPending: rest.length > 0 ? rest : undefined,
            inlineImagesOmitted:
              rest.length > 0 || (prev.inlineImagesSkipped?.length ?? 0) > 0,
          }
        })
        // 自动补图不提示缓存写失败；重开邮件会再试一次。
      } catch {
        frameRef.current?.contentWindow?.postMessage(
          {
            type: 'email-inline-load-failed',
            contentId: item.contentId,
            state: 'fetch_failed',
          },
          '*',
        )
        setData((prev) => {
          if (!prev) return prev
          const failedKey = normalizeContentId(item.contentId).toLowerCase()
          const rest = (prev.inlineImagesPending ?? []).filter(
            (pending) =>
              normalizeContentId(pending.contentId).toLowerCase() !==
              failedKey,
          )
          return {
            ...prev,
            inlineImagesPending: rest.length > 0 ? rest : undefined,
            inlineImagesOmitted: true,
          }
        })
      } finally {
        inlineLoadingRef.current.delete(key)
      }
    }

    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        const item = queue[next]
        next += 1
        if (item) await loadOne(item)
      }
    }
    void Promise.all([worker(), worker()])
  }, [data])

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const frame = frameRef.current
      // sandbox 无 allow-same-origin 时 origin 为 null，只能按 source 校验。
      if (!frame || event.source !== frame.contentWindow) return
      const payload = event.data as
        | {
            type?: unknown
            url?: unknown
            height?: unknown
            src?: unknown
            alt?: unknown
            contentId?: unknown
            remoteUrl?: unknown
            width?: unknown
            open?: unknown
          }
        | null
      if (!payload) return
      if (payload.type === 'email-quote-state') {
        // 记住引用块的展开状态：换主题不再重建文档；加载远程图片重建时也能恢复。
        quoteOpenRef.current = Boolean(payload.open)
        return
      }
      if (payload.type === 'email-frame-height') {
        const height = Number(payload.height)
        if (!Number.isFinite(height) || height <= 0) return
        setFrameHeight(Math.min(Math.max(Math.round(height), 120), 30_000))
        return
      }
      if (payload.type === 'email-load-inline-image') {
        const contentId = normalizeContentId(
          String(payload.contentId ?? ''),
        )
        const current = dataRef.current
        if (!contentId || !current) return
        const key = contentId.toLowerCase()
        if (inlineLoadingRef.current.has(key)) return
        inlineLoadingRef.current.add(key)
        setInlineLoading((count) => count + 1)
        void mailApi.inlineImage
          .load({ ref: current.ref, contentId })
          .then((image) => {
            const loadedKey = normalizeContentId(
              image.contentId,
            ).toLowerCase()
            inlinePatchesRef.current.set(loadedKey, image.dataUrl)
            frameRef.current?.contentWindow?.postMessage(
              {
                type: 'email-inline-image',
                contentId: image.contentId,
                dataUrl: image.dataUrl,
              },
              '*',
            )
            setData((prev) => {
              if (!prev) return prev
              const skipped = (prev.inlineImagesSkipped ?? []).filter(
                (item) =>
                  normalizeContentId(item.contentId).toLowerCase() !==
                  loadedKey,
              )
              const pending = (prev.inlineImagesPending ?? []).filter(
                (item) =>
                  normalizeContentId(item.contentId).toLowerCase() !==
                  loadedKey,
              )
              return {
                ...prev,
                inlineImagesSkipped: skipped,
                inlineImagesPending: pending.length > 0 ? pending : undefined,
                inlineImagesOmitted: skipped.length > 0 || pending.length > 0,
              }
            })
            if (!image.cached) {
              toast.warning(
                '图片已显示，但未能写入正文缓存；重开邮件需要重新加载',
              )
            }
          })
          .catch((reason: unknown) => {
            frameRef.current?.contentWindow?.postMessage(
              {
                type: 'email-inline-load-failed',
                contentId,
                state: 'fetch_failed',
              },
              '*',
            )
            toast.error(`加载图片失败：${describeError(reason)}`)
          })
          .finally(() => {
            inlineLoadingRef.current.delete(key)
            setInlineLoading((count) => Math.max(0, count - 1))
          })
        return
      }
      if (payload.type === 'email-load-remote-image') {
        const url = typeof payload.url === 'string' ? payload.url : ''
        const current = dataRef.current
        if (
          !url ||
          !current ||
          !current.remoteImages.some((item) => item.src === url)
        ) {
          return
        }
        if (remoteLoadingRef.current.has(url)) return
        remoteLoadingRef.current.add(url)
        setInlineLoading((count) => count + 1)
        void pluginCall<{ images: RemoteImageResult[] }>(
          'mail.remoteImages.load',
          { ref: current.ref, urls: [url] },
        )
          .then((result) => {
            const image = result.images?.[0]
            if (!image?.dataUrl || !image.dataUrl.startsWith('data:image/')) {
              frameRef.current?.contentWindow?.postMessage(
                { type: 'email-remote-load-failed', url },
                '*',
              )
              toast.error(
                `加载远程图片失败：${image?.error ?? '服务器未返回图片'}`,
              )
              return
            }
            remotePatchesRef.current.set(url, image.dataUrl)
            frameRef.current?.contentWindow?.postMessage(
              { type: 'email-remote-image', url, dataUrl: image.dataUrl },
              '*',
            )
            if (image.cached === false) {
              toast.warning(
                '远程图片已显示，但未能写入缓存；下次打开需要重新加载',
              )
            }
          })
          .catch((reason: unknown) => {
            frameRef.current?.contentWindow?.postMessage(
              { type: 'email-remote-load-failed', url },
              '*',
            )
            toast.error(`加载远程图片失败：${describeError(reason)}`)
          })
          .finally(() => {
            remoteLoadingRef.current.delete(url)
            setInlineLoading((count) => Math.max(0, count - 1))
          })
        return
      }
      if (payload.type === 'email-open-image') {
        const image = viewerImageOf(payload)
        if (image) setViewer(image)
        return
      }
      if (payload.type !== 'email-open-link') return
      const url = String(payload.url ?? '')
      if (!/^https?:\/\//i.test(url)) return
      setPendingLink(url)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [toast])

  const srcDoc = useMemo(() => {
    if (!data?.html) return ''
    const html = prepareRemotePlaceholders(
      applyInlinePatches(
        applyRemoteImages(data.html, remotePatchesRef.current),
        inlinePatchesRef.current,
      ),
    )
    // 主题不在依赖里：切换主题由下面的 effect 发消息改 iframe 内样式表，
    // 避免 srcDoc 变化导致整篇邮件重载、引用块被打回折叠状态。
    return mailDocument(
      wrapQuotedContent(html, quoteOpenRef.current),
      themeRef.current,
    )
  }, [data?.html])

  // iframe 加载完成后同步一次主题；主题切换时只改文档内样式，不重载文档。
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage(
      { type: 'email-theme', theme },
      '*',
    )
  }, [theme])

  // 写信期间把宿主标签改成「邮件 写信」；退出后恢复为邮件主题。
  // 邮件数据未加载时不碰标签，避免把宿主已设好的标题覆盖成占位文案。
  const composeShown = composeOpen && composeSession.compose !== null
  const tabBaseTitle = data ? data.header.subject || '(无主题)' : ''
  useEffect(() => {
    const title = composeShown ? '邮件 写信' : tabBaseTitle
    if (!title) return
    void setTabTitle(title).catch(() => undefined)
  }, [composeShown, tabBaseTitle])

  if (error) return <div className="page-error">{error}</div>
  if (!data) return <div className="page-loading">正在加载邮件…</div>

  const attachments = data.attachments.filter((item) => !item.isInline)
  const largeAttachments = data.largeAttachments ?? []
  const flagged = flags.includes('\\Flagged')
  const skippedImages = data.inlineImagesSkipped ?? []
  // 同一 cid 可能在正文里引用多次，按图片去重后再提示数量。
  const overBudgetIds = new Set<string>()
  const overTotalIds = new Set<string>()
  const unsupportedIds = new Set<string>()
  for (const item of skippedImages) {
    const id = normalizeContentId(item.contentId).toLowerCase()
    if (item.reason === 'over_budget') overBudgetIds.add(id)
    else if (item.reason === 'over_total') overTotalIds.add(id)
    else unsupportedIds.add(id)
  }
  // 单张超大与整封总量超出都可在正文原位点击加载；其余是类型或内容校验未通过。
  const overBudgetImages = overBudgetIds.size
  const overTotalImages = overTotalIds.size
  const clickableImages = overBudgetImages + overTotalImages
  const unsupportedImages = unsupportedIds.size
  const budgetParts: string[] = []
  if (overBudgetImages > 0) {
    budgetParts.push(`${overBudgetImages} 张超大图片`)
  }
  if (overTotalImages > 0) {
    budgetParts.push(`${overTotalImages} 张图片因本封总量超预算`)
  }
  const budgetSummary = budgetParts.join('，')

  /** 操作结果统一走顶部 toast，不再占用正文区的 notice。 */
  function showNotice(kind: Notice['kind'], text: string): void {
    if (kind === 'danger') toast.error(text)
    else if (kind === 'warning') toast.warning(text)
    else toast.success(text)
  }

  const openLink = async (): Promise<void> => {
    if (!pendingLink) return
    const url = pendingLink
    setPendingLink(null)
    try {
      await hostCommand('shell', 'native', 'openExternal', { url })
    } catch {
      // 打不开时静默；URL 已从界面移除，避免误触。
    }
  }

  const toggleFlag = async (): Promise<void> => {
    setBusy('flag')
    try {
      await mailApi.markFlagged([data.ref], !flagged)
      setFlags((prev) =>
        flagged
          ? prev.filter((item) => item !== '\\Flagged')
          : [...prev.filter((item) => item !== '\\Flagged'), '\\Flagged'],
      )
      showNotice('ok', flagged ? '已取消星标' : '已加星标')
    } catch (reason) {
      showNotice('danger', describeError(reason))
    } finally {
      setBusy(null)
    }
  }

  const openMove = async (): Promise<void> => {
    setMoveOpen(true)
    setFolders([])
    setBusy('folders')
    try {
      const state = await pluginCall<{
        folders: Record<string, Array<{ name: string }>>
      }>('mail.state')
      const parsed = parseEmailRef(data.ref)
      let list: Array<{ name: string }> = []
      if (parsed?.type === 'message') {
        list = (state.folders[parsed.accountId] ?? [])
          .filter((item) => item.name !== parsed.folder)
          .map((item) => ({ name: item.name }))
      }
      setFolders(list)
    } catch (reason) {
      showNotice('danger', describeError(reason))
    } finally {
      setBusy(null)
    }
  }

  const moveTo = async (folder: string): Promise<void> => {
    setBusy('move')
    try {
      const result = await pluginCall<{
        moved: number
        warning?: string
      }>('mail.move', { refs: [data.ref], folder })
      setMoveOpen(false)
      setInvalidated(true)
      if (result.warning) {
        showNotice('warning', `已移动，但目标文件夹同步失败：${result.warning}`)
      } else {
        showNotice('ok', `已移动到「${folder}」`)
      }
      // 邮件已不在当前文件夹，旧详情页作废；关闭当前标签。
      void closeCurrentTab().catch(() => undefined)
    } catch (reason) {
      showNotice('danger', describeError(reason))
    } finally {
      setBusy(null)
    }
  }

  const deleteMail = async (permanent: boolean): Promise<void> => {
    setBusy('delete')
    try {
      const result = await mailApi.remove([data.ref], permanent)
      setDeleteOpen(false)
      setInvalidated(true)
      showNotice(
        'ok',
        result.permanent
          ? '邮件已永久删除'
          : result.folder
            ? `邮件已移入「${result.folder}」`
            : '邮件已删除',
      )
      // 邮件已被移动或删除，旧详情页作废；关闭当前标签。
      void closeCurrentTab().catch(() => undefined)
    } catch (reason) {
      showNotice('danger', describeError(reason))
    } finally {
      setBusy(null)
    }
  }

  /**
   * 保存对话框默认目录：用户设置的附件下载目录。未设置或读取失败时
   * 返回空串，由宿主退回系统默认位置。
   */
  const saveDirectory = async (): Promise<string> => {
    try {
      return (await mailApi.attachmentDir.get()).dir.trim()
    } catch {
      return ''
    }
  }

  const saveItem = async (item: AttachmentAction): Promise<void> => {
    setBusy(`save:${item.part}`)
    try {
      // 插件页只拿宿主签发的一次性 save token；目标路径不出主进程。
      // directory 只决定对话框默认位置，用户仍可改选。
      const directory = await saveDirectory()
      const target = await hostCommand<{
        cancelled: boolean
        token?: string
        name?: string
      }>('shell', 'native', 'saveFile', {
        name: item.filename,
        ...(directory ? { directory } : {}),
      })
      if (target.cancelled || !target.token) return
      const saved = await mailApi.attachment.saveTo({
        ref: data.ref,
        part: item.part,
        token: target.token,
      })
      showNotice('ok', `已保存「${saved.name || item.filename}」`)
    } catch (reason) {
      showNotice('danger', describeError(reason))
    } finally {
      setBusy(null)
    }
  }

  /**
   * 保存超大附件：宿主弹保存对话框签一次性 save token，逻辑层优先
   * 复用本地副本、否则从服务商下载后写入用户选择的位置。失败降级为
   * 打开服务商下载页；用户取消对话框时直接返回，不提示也不兜底。
   */
  const saveLargeItem = async (
    item: LargeAttachment,
    index: number,
  ): Promise<void> => {
    setBusy(`large-save:${index}`)
    try {
      const directory = await saveDirectory()
      const target = await hostCommand<{
        cancelled: boolean
        token?: string
        name?: string
      }>('shell', 'native', 'saveFile', {
        name: item.filename,
        ...(directory ? { directory } : {}),
      })
      if (target.cancelled || !target.token) return
      const saved = await mailApi.attachment.saveLargeTo({
        ref: data.ref,
        index,
        token: target.token,
      })
      showNotice('ok', `已保存「${saved.name || item.filename}」`)
    } catch (reason) {
      showNotice(
        'warning',
        `保存失败：${describeError(reason)}，改用网页下载`,
      )
      setPendingLink(item.url)
    } finally {
      setBusy(null)
    }
  }

  const previewItem = async (item: AttachmentAction): Promise<void> => {
    setBusy(`preview:${item.part}`)
    try {
      const result = await pluginCall<{ dataUrl: string }>(
        'mail.attachment.preview',
        { ref: data.ref, part: item.part },
      )
      setPreview({ name: item.filename, dataUrl: result.dataUrl })
    } catch (reason) {
      showNotice('danger', describeError(reason))
    } finally {
      setBusy(null)
    }
  }

  /**
   * 查看器下载：内嵌图读正文缓存里的 base64；远程图直接用页面内存中的
   * data URL。两条路径都不重新联网。
   */
  const saveViewerImage = async (): Promise<void> => {
    if (!viewer) return
    setBusy('image-save')
    try {
      const directory = await saveDirectory()
      const target = await hostCommand<{
        cancelled: boolean
        token?: string
        name?: string
      }>('shell', 'native', 'saveFile', {
        name: imageSaveName(viewer.name, viewer.src),
        ...(directory ? { directory } : {}),
      })
      if (target.cancelled || !target.token) return
      const saved = viewer.contentId
        ? await mailApi.inlineImage.saveTo({
            ref: data.ref,
            contentId: viewer.contentId,
            token: target.token,
          })
        : viewer.remoteUrl
          ? await mailApi.remoteImage.saveTo({
              ref: data.ref,
              url: viewer.remoteUrl,
              dataUrl: viewer.src,
              token: target.token,
            })
          : null
      if (!saved) throw new Error('图片来源不可用，无法保存')
      showNotice('ok', '已保存')
    } catch (reason) {
      showNotice('danger', `保存图片失败：${describeError(reason)}`)
    } finally {
      setBusy(null)
    }
  }

  const actionOf = (item: AttachmentMeta): AttachmentAction => ({
    part: item.part,
    filename: item.filename || '(未命名附件)',
    contentType: item.contentType,
    size: item.size,
  })

  const startReply = async (
    mode: 'reply' | 'replyAll' | 'forward',
    initial?: ReplyInitialContent,
  ): Promise<void> => {
    setBusy('compose')
    try {
      const [meta, body, state] = await Promise.all([
        pluginCall<MailMessageMeta>('mail.message', { ref: data.ref }),
        pluginCall<MailBodyView>('mail.body', {
          ref: data.ref,
          markInlineCids: true,
        }),
        pluginCall<MailState>('mail.state'),
      ])
      const sendable = state.accounts.filter(
        (item) => item.enabled && isSmtpEnabled(item),
      )
      const account =
        sendable.find((item) => item.id === meta.accountId) ?? sendable[0]
      if (!account) {
        throw new Error('请先在设置中添加并启用一个已开启 SMTP 发信的账号')
      }
      setAccounts(state.accounts)
      let compose = composeFromMessage(
        meta,
        mode,
        {
          id: account.id,
          email: account.email,
        },
        body,
      )
      // 助手回复的正文放在引用块之前；收件人、主题与引用仍由与界面
      // 回复相同的 composeFromMessage 生成。
      if (initial && mode !== 'forward') {
        compose = prependReplyContent(compose, initial)
      }
      if (mode === 'forward') {
        const exported = await exportForwardAttachments(meta, {
          export: (input) =>
            pluginCall<{
              token: string
              name: string
              size: number
              contentType: string
            }>('mail.attachment.export', input),
        })
        compose.attachments = exported.attachments
        if (exported.failed > 0) {
          showNotice(
            'warning',
            `有 ${exported.failed} 个附件导出失败，可在写信页手动添加`,
          )
        }
      }
      composeSession.open(compose)
      // 详情页里的回复/转发保持浮窗打开；需要铺满再手动切换。
      setComposeInline(false)
      setComposeOpen(true)
    } catch (reason) {
      showNotice(
        'danger',
        `准备${mode === 'forward' ? '转发' : '回复'}失败：${describeError(reason)}`,
      )
    } finally {
      setBusy(null)
    }
  }
  // 回复请求由 effect 延后触发，渲染期间把最新会话状态绑到 ref 上。
  startReplyRef.current = startReply

  const closeCompose = (): void => {
    if (composeSession.close()) {
      setComposeOpen(false)
      setComposeInline(false)
    }
  }

  const sendCompose = async (
    latestSendHtml: string,
    latestDraftHtml: string,
  ): Promise<void> => {
    // 图片先落盘换成 cid；失败时保留写信页并提示。
    const forwardedTokens =
      composeSession.compose?.attachments
        .filter((item) => item.source)
        .map((item) => item.token) ?? []
    let prepared: PreparedOutgoing | null = null
    let sent = false
    try {
      prepared = await prepareOutgoingHtml(
        latestSendHtml,
        composeSession.compose?.quoteImages ?? {},
      )
      sent = await composeSession.send(
        prepared.html,
        latestDraftHtml,
        prepared.inlineImages,
      )
      if (!sent) setComposeOpen(true)
    } catch (cause) {
      showNotice('danger', `发送失败：${describeError(cause)}`)
      setComposeOpen(true)
    } finally {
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

  function renderCompose(inline: boolean): JSX.Element | null {
    if (!composeSession.compose) return null
    return (
      <ComposePanel
        key={composeSession.compose.sessionKey}
        inline={inline}
        onToggleLayout={() => setComposeInline(!inline)}
        compose={composeSession.compose}
        accounts={accounts}
        busy={composeSession.busy}
        notice={composeSession.notice}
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

  return (
    <div
      className={`detail-shell${
        composeShown && composeInline ? ' detail-shell-inline' : ''
      }`}
    >
      {pendingLink && (
        <div className="link-overlay" role="dialog" aria-modal="true">
          <div className="link-dialog">
            <div className="link-title">
              <ExternalLink size={14} />
              <span>在系统浏览器中打开？</span>
            </div>
            <div className="link-url" title={pendingLink}>
              {pendingLink}
            </div>
            <div className="link-actions">
              <button
                className="btn btn-ghost"
                onClick={() => setPendingLink(null)}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={() => void openLink()}
              >
                打开
              </button>
            </div>
          </div>
        </div>
      )}

      {moveOpen && (
        <div className="link-overlay" role="dialog" aria-modal="true">
          <div className="link-dialog">
            <div className="link-title">
              <FolderInput size={14} />
              <span>移动到文件夹</span>
            </div>
            <div className="move-list">
              {busy === 'folders' && (
                <div className="move-empty">正在读取文件夹…</div>
              )}
              {busy !== 'folders' && folders.length === 0 && (
                <div className="move-empty">没有可用的目标文件夹</div>
              )}
              {folders.map((folder) => (
                <button
                  key={folder.name}
                  className="move-item"
                  disabled={busy !== null}
                  onClick={() => void moveTo(folder.name)}
                >
                  {folder.name}
                </button>
              ))}
            </div>
            <div className="link-actions">
              <button
                className="btn btn-ghost"
                onClick={() => setMoveOpen(false)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteOpen && (
        <div className="link-overlay" role="dialog" aria-modal="true">
          <div className="link-dialog">
            <div className="link-title">
              <Trash2 size={14} />
              <span>
                {inTrash ? '永久删除这封邮件？' : '删除这封邮件？'}
              </span>
            </div>
            <div className="link-url">
              {inTrash
                ? '这封邮件已在回收站中，删除后将永久删除，不可恢复。'
                : '删除后可在回收站中找回；永久删除不可恢复。'}
            </div>
            <div className="link-actions">
              <button
                className="btn btn-ghost"
                onClick={() => setDeleteOpen(false)}
              >
                取消
              </button>
              {inTrash ? (
                <button
                  className="btn btn-danger"
                  disabled={busy !== null}
                  onClick={() => void deleteMail(true)}
                >
                  {busy === 'delete' ? '删除中…' : '永久删除'}
                </button>
              ) : (
                <>
                  <button
                    className="btn btn-danger"
                    disabled={busy !== null}
                    onClick={() => void deleteMail(true)}
                  >
                    永久删除
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={busy !== null}
                    onClick={() => void deleteMail(false)}
                  >
                    {busy === 'delete' ? '删除中…' : '删除'}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div
          className="link-overlay"
          role="dialog"
          aria-modal="true"
          onClick={() => setPreview(null)}
        >
          <div
            className="link-dialog preview-dialog"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="link-title">
              <Eye size={14} />
              <span>{preview.name}</span>
            </div>
            <img
              className="preview-image"
              src={preview.dataUrl}
              alt={preview.name}
            />
            <div className="link-actions">
              <button
                className="btn btn-ghost"
                onClick={() => setPreview(null)}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {viewer && (
        <ImageLightbox
          image={viewer}
          saving={busy === 'image-save'}
          canSave={Boolean(viewer.contentId || viewer.remoteUrl)}
          onClose={() => setViewer(null)}
          onSave={() => void saveViewerImage()}
        />
      )}

      {composeShown && composeInline ? (
        renderCompose(true)
      ) : (
        <article className="detail-card">
        {!invalidated && (
          <div className="detail-toolbar">
            <button
              className="btn btn-ghost"
              disabled={busy !== null}
              onClick={() => void startReply('reply')}
            >
              <Reply size={13} />
              回复
            </button>
            <button
              className="btn btn-ghost"
              disabled={busy !== null}
              onClick={() => void startReply('replyAll')}
            >
              <ReplyAll size={13} />
              全部回复
            </button>
            <button
              className="btn btn-ghost"
              disabled={busy !== null}
              onClick={() => void startReply('forward')}
            >
              <Forward size={13} />
              转发
            </button>
            <button
              className={`btn btn-ghost${flagged ? ' is-active' : ''}`}
              disabled={busy !== null}
              onClick={() => void toggleFlag()}
            >
              <Star size={13} fill={flagged ? 'currentColor' : 'none'} />
              {flagged ? '已加星标' : '星标'}
            </button>
            <button
              className="btn btn-ghost"
              disabled={busy !== null}
              onClick={() => void openMove()}
            >
              <FolderInput size={13} />
              移动
            </button>
            <button
              className="btn btn-ghost"
              disabled={busy !== null}
              onClick={() => setDeleteOpen(true)}
            >
              <Trash2 size={13} />
              删除
            </button>
            {inlineLoading > 0 ? (
              <span className="toolbar-status">正在加载图片…</span>
            ) : (
              busy !== null && <span className="toolbar-status">处理中…</span>
            )}
          </div>
        )}

        <header className="detail-header">
          <h1 className="detail-subject">
            {data.header.subject || '(无主题)'}
          </h1>
          <div className="detail-meta">
            <span className="detail-meta-label">发件人</span>
            <span className="detail-meta-value">
              {formatAddresses(data.header.from)}
            </span>
            <span className="detail-meta-label">收件人</span>
            <span className="detail-meta-value">
              {formatAddresses(data.header.to)}
            </span>
            {data.header.cc.length > 0 && (
              <>
                <span className="detail-meta-label">抄送</span>
                <span className="detail-meta-value">
                  {formatAddresses(data.header.cc)}
                </span>
              </>
            )}
            <span className="detail-meta-label">日期</span>
            <span className="detail-meta-value">
              {formatDate(data.header.date)}
            </span>
          </div>
        </header>

        <div className="detail-body">
          {data.htmlOmitted === 'too_large' && (
            <div className="notice warning">
              <AlertTriangle size={14} />
              HTML 正文过大，已改用纯文本显示。
            </div>
          )}
          {data.htmlOmitted === 'offline' && (
            <div className="notice warning">
              <AlertTriangle size={14} />
              HTML 正文暂时不可用，已改用纯文本显示。
            </div>
          )}
          {(clickableImages > 0 || unsupportedImages > 0) && (
            <div className="notice">
              <ShieldAlert size={14} />
              {clickableImages > 0
                ? `${budgetSummary}，点击正文中的占位图加载。`
                : '部分内嵌图片类型不支持或内容异常，未加载。'}
              {clickableImages > 0 && unsupportedImages > 0
                ? `另有 ${unsupportedImages} 张无法加载。`
                : ''}
            </div>
          )}
          {data.truncated && (
            <div className="notice warning">
              <AlertTriangle size={14} />
              正文过长，已截断显示。
            </div>
          )}

          {data.html ? (
            <iframe
              ref={frameRef}
              className="mail-frame"
              sandbox="allow-scripts"
              title="邮件正文"
              srcDoc={srcDoc}
              style={{ height: `${frameHeight}px` }}
              onLoad={() => {
                const frame = frameRef.current?.contentWindow
                if (!frame) return
                // srcDoc 首次加载或重建后，把当前主题同步给文档内样式表。
                frame.postMessage({ type: 'email-theme', theme }, '*')
                // 自动补图可能快于 iframe 文档就绪，之前的消息会丢失；
                // 文档加载完成后逐条补发已加载的图片补丁，避免占位一直转圈。
                for (const [contentId, dataUrl] of inlinePatchesRef.current) {
                  frame.postMessage(
                    { type: 'email-inline-image', contentId, dataUrl },
                    '*',
                  )
                }
                for (const [url, dataUrl] of remotePatchesRef.current) {
                  frame.postMessage(
                    { type: 'email-remote-image', url, dataUrl },
                    '*',
                  )
                }
              }}
            />
          ) : data.text ? (
            <pre className="text-body">{data.text}</pre>
          ) : (
            <div className="notice">
              <Mail size={14} />
              邮件正文为空。
            </div>
          )}

          {largeAttachments.length > 0 && (
            <section className="attachments">
              <h2 className="attachments-title">
                <Paperclip size={13} />
                超大附件（{largeAttachments.length}）
              </h2>
              <ul className="attachment-list">
                {largeAttachments.map((item, index) => (
                  <li
                    className="attachment-item"
                    key={`${index}:${item.url}`}
                  >
                    <Paperclip size={13} />
                    <span className="attachment-name" title={item.filename}>
                      {item.filename}
                    </span>
                    {item.sizeLabel && (
                      <span className="attachment-size">{item.sizeLabel}</span>
                    )}
                    <span className="attachment-actions">
                      <button
                        className="btn btn-ghost"
                        disabled={busy !== null}
                        onClick={() => void saveLargeItem(item, index)}
                      >
                        <FolderInput size={12} />
                        {busy === `large-save:${index}` ? '保存中…' : '保存'}
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {attachments.length > 0 && (
            <section className="attachments">
              <h2 className="attachments-title">
                <Paperclip size={13} />
                附件（{attachments.length}）
              </h2>
              <ul className="attachment-list">
                {attachments.map((item) => (
                  <li className="attachment-item" key={`${item.part}:${item.filename}`}>
                    <Paperclip size={13} />
                    <span className="attachment-name">
                      {item.filename || '(未命名附件)'}
                    </span>
                    <span className="attachment-size">
                      {formatSize(item.size)}
                    </span>
                    <span className="attachment-actions">
                      {canPreview(item) && (
                        <button
                          className="btn btn-ghost"
                          disabled={busy !== null}
                          onClick={() => void previewItem(actionOf(item))}
                        >
                          <Eye size={12} />
                          预览
                        </button>
                      )}
                      <button
                        className="btn btn-ghost"
                        disabled={busy !== null}
                        onClick={() => void saveItem(actionOf(item))}
                      >
                        <FolderInput size={12} />
                        {busy === `save:${item.part}` ? '保存中…' : '保存'}
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        </article>
      )}

      {composeShown && !composeInline && renderCompose(false)}
    </div>
  )
}

const MIN_ZOOM = 0.25
const MAX_ZOOM = 8
const ZOOM_STEP = 1.25

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
}

/**
 * 图片查看器：整页遮罩展示原始 data URL，支持缩放、旋转、拖动与另存。
 * 遮罩区域点击关闭；图片本体阻止冒泡，避免拖动或双击时误关。
 */
function ImageLightbox({
  image,
  saving,
  canSave,
  onClose,
  onSave,
}: {
  image: ImageViewerState
  saving: boolean
  canSave: boolean
  onClose: () => void
  onSave: () => void
}): JSX.Element {
  const [scale, setScale] = useState(1)
  const [rotation, setRotation] = useState(0)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const stageRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{
    x: number
    y: number
    panX: number
    panY: number
  } | null>(null)

  const zoomBy = useCallback((factor: number): void => {
    setScale((prev) => clampZoom(prev * factor))
  }, [])

  const reset = useCallback((): void => {
    setScale(1)
    setRotation(0)
    setPan({ x: 0, y: 0 })
  }, [])

  // 缩放回到 100% 或更小时，平移没有意义，回到居中。
  useEffect(() => {
    if (scale <= 1) setPan({ x: 0, y: 0 })
  }, [scale])

  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomBy(ZOOM_STEP)
        return
      }
      if (event.key === '-') {
        event.preventDefault()
        zoomBy(1 / ZOOM_STEP)
        return
      }
      if (event.key === '0') {
        event.preventDefault()
        reset()
        return
      }
      if (event.key === 'r' || event.key === 'R') {
        event.preventDefault()
        setRotation((prev) => (prev + 90) % 360)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, reset, zoomBy])

  // React 的 onWheel 在根节点是 passive，缩放必须挂原生非 passive 监听。
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      zoomBy(event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [zoomBy])

  const startDrag = (event: ReactPointerEvent<HTMLImageElement>): void => {
    if (event.button !== 0 || scale <= 1) return
    event.preventDefault()
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      panX: pan.x,
      panY: pan.y,
    }
    setDragging(true)
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveDrag = (event: ReactPointerEvent<HTMLImageElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    setPan({
      x: drag.panX + event.clientX - drag.x,
      y: drag.panY + event.clientY - drag.y,
    })
  }

  const endDrag = (event: ReactPointerEvent<HTMLImageElement>): void => {
    if (!dragRef.current) return
    dragRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const dimensions =
    image.width && image.height ? `${image.width} × ${image.height}` : null

  return (
    <div
      className="image-viewer"
      role="dialog"
      aria-modal="true"
      aria-label="查看图片"
      onClick={onClose}
    >
      <div
        className="image-viewer-bar"
        onClick={(event) => event.stopPropagation()}
      >
        <span className="image-viewer-title" title={image.name}>
          {image.name}
        </span>
        {dimensions && (
          <span className="image-viewer-meta">{dimensions}</span>
        )}
        <span className="image-viewer-meta">{Math.round(scale * 100)}%</span>
        <div className="image-viewer-actions">
          <button
            type="button"
            className="image-viewer-btn"
            title="缩小"
            disabled={scale <= MIN_ZOOM}
            onClick={() => zoomBy(1 / ZOOM_STEP)}
          >
            <ZoomOut size={16} />
          </button>
          <button
            type="button"
            className="image-viewer-btn"
            title="放大"
            disabled={scale >= MAX_ZOOM}
            onClick={() => zoomBy(ZOOM_STEP)}
          >
            <ZoomIn size={16} />
          </button>
          <button
            type="button"
            className="image-viewer-btn"
            title="重置视图"
            onClick={reset}
          >
            <RefreshCw size={16} />
          </button>
          <button
            type="button"
            className="image-viewer-btn"
            title="向左旋转"
            onClick={() =>
              setRotation((prev) => (prev + 270) % 360)
            }
          >
            <RotateCcw size={16} />
          </button>
          <button
            type="button"
            className="image-viewer-btn"
            title="向右旋转"
            onClick={() => setRotation((prev) => (prev + 90) % 360)}
          >
            <RotateCw size={16} />
          </button>
          {canSave && (
            <button
              type="button"
              className="image-viewer-btn image-viewer-btn-primary"
              title="保存图片"
              disabled={saving}
              onClick={onSave}
            >
              <Download size={15} />
              {saving ? '保存中…' : '保存'}
            </button>
          )}
          <button
            type="button"
            className="image-viewer-btn"
            title="关闭"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
      </div>
      <div className="image-viewer-stage" ref={stageRef}>
        <img
          className="image-viewer-image"
          src={image.src}
          alt={image.name}
          draggable={false}
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) rotate(${rotation}deg) scale(${scale})`,
            transition: dragging ? 'none' : 'transform 120ms ease',
            cursor:
              scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in',
          }}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={() =>
            setScale((prev) => (prev === 1 ? 2 : 1))
          }
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
      </div>
      <div
        className="image-viewer-hint"
        onClick={(event) => event.stopPropagation()}
      >
        滚轮缩放 · 双击放大 · 拖动平移 · Esc 关闭
      </div>
    </div>
  )
}

const IFRAME_SCRIPT = `
(function () {
  var lastHeight = 0;
  function report() {
    var body = document.body;
    // 只量 body：documentElement 的 scrollHeight 不小于 iframe 当前视口高度，
    // 用它取最大值会导致引用收起后高度无法回落，留下与展开内容等高的空白。
    var height = body
      ? Math.max(
          body.scrollHeight,
          body.offsetHeight,
          Math.ceil(body.getBoundingClientRect().height)
        )
      : 0;
    if (!height || Math.abs(height - lastHeight) <= 1) return;
    lastHeight = height;
    parent.postMessage({ type: 'email-frame-height', height: height }, '*');
  }
  function onClick(event) {
    var target = event.target;
    // 图片优先于外层链接：点小图应查看原图，而不是弹外链确认。
    if (target && target.tagName === 'IMG') {
      // 超出自动预算或加载失败的内嵌图：点击原位占位，让父页面再试一次。
      var inlineState = target.getAttribute('data-inline-state') || '';
      var inlineCid = target.getAttribute('data-inline-cid') || '';
      if (
        (inlineState === 'over_budget' ||
          inlineState === 'over_total' ||
          inlineState === 'fetch_failed') &&
        inlineCid
      ) {
        event.preventDefault();
        event.stopPropagation();
        // 先原地切成加载态，父页面下载完成或失败后再更新这里。
        target.setAttribute('data-inline-state', 'loading');
        target.setAttribute('alt', '正在加载图片…');
        target.setAttribute('aria-busy', 'true');
        parent.postMessage({
          type: 'email-load-inline-image',
          contentId: inlineCid
        }, '*');
        return;
      }
      var src = target.getAttribute('src') || '';
      // 不用正则：模板字符串会把转义的斜杠吞掉，前缀判断更稳妥。
      if (src.slice(0, 11).toLowerCase() === 'data:image/') {
        event.preventDefault();
        event.stopPropagation();
        parent.postMessage({
          type: 'email-open-image',
          src: src,
          alt: target.getAttribute('alt') || '',
          contentId: target.getAttribute('data-inline-cid') || '',
          remoteUrl: target.getAttribute('data-remote-url') || '',
          width: target.naturalWidth || 0,
          height: target.naturalHeight || 0
        }, '*');
        return;
      }
    }
    var remotePlaceholder = target && target.closest
      ? target.closest('[data-remote-placeholder="true"]')
      : null;
    // 首次点击仍尝试加载图片；加载失败且包在外链里时，再次点击改为打开链接。
    var remotePlaceholderLink = remotePlaceholder && remotePlaceholder.closest
      ? remotePlaceholder.closest('a[data-email-link="true"]')
      : null;
    var remoteFailedLink =
      remotePlaceholderLink &&
      remotePlaceholder.getAttribute('data-remote-state') === 'failed';
    if (remotePlaceholder && !remoteFailedLink) {
      event.preventDefault();
      event.stopPropagation();
      if (remotePlaceholder.getAttribute('data-remote-state') === 'loading') {
        return;
      }
      var remoteUrl = remotePlaceholder.getAttribute('data-remote-url') || '';
      if (remoteUrl.slice(0, 7).toLowerCase() !== 'http://' &&
          remoteUrl.slice(0, 8).toLowerCase() !== 'https://') {
        return;
      }
      remotePlaceholder.setAttribute('data-remote-state', 'loading');
      remotePlaceholder.setAttribute('aria-busy', 'true');
      if (
        remotePlaceholder.getAttribute('data-remote-placeholder-size') !==
        'compact'
      ) {
        remotePlaceholder.textContent = '正在加载图片…';
      }
      parent.postMessage({
        type: 'email-load-remote-image',
        url: remoteUrl
      }, '*');
      return;
    }
    var anchor = target && target.closest
      ? target.closest('a[data-email-link="true"]')
      : null;
    if (!anchor) return;
    event.preventDefault();
    event.stopPropagation();
    var href = anchor.getAttribute('href') || '';
    if (!/^(https?|mailto|tel):/i.test(href)) return;
    parent.postMessage({ type: 'email-open-link', url: href }, '*');
  }
  // 主题热切换：父页面通过 postMessage 切换两套样式表，不重建文档，
  // 因此引用块展开状态、滚动位置都不会丢。
  function setTheme(theme) {
    var light = document.getElementById('mail-theme-light');
    var dark = document.getElementById('mail-theme-dark');
    if (!light || !dark) return;
    var isDark = theme === 'dark';
    light.media = isDark ? 'not all' : 'all';
    dark.media = isDark ? 'all' : 'not all';
    report();
  }
  // 加载成功：把占位原位换成 data URL，不重建整篇正文。
  function applyInlineImage(contentId, dataUrl) {
    var key = String(contentId || '').toLowerCase();
    if (!key) return;
    if (
      typeof dataUrl !== 'string' ||
      dataUrl.slice(0, 11).toLowerCase() !== 'data:image/'
    ) {
      return;
    }
    var images = document.querySelectorAll(
      'img[data-inline-state="pending"], img[data-inline-state="loading"]'
    );
    for (var i = 0; i < images.length; i++) {
      var cid = (images[i].getAttribute('data-inline-cid') || '')
        .toLowerCase();
      if (cid !== key) continue;
      images[i].setAttribute('src', dataUrl);
      images[i].removeAttribute('data-inline-state');
      images[i].removeAttribute('aria-busy');
      var alt = images[i].getAttribute('alt') || '';
      if (alt === '图片加载中…' || alt === '正在加载图片…') {
        images[i].removeAttribute('alt');
      }
    }
    report();
  }
  // 加载失败时把占位从 loading/pending 恢复成可重试状态。
  function restoreInlineImage(contentId, state) {
    var key = String(contentId || '').toLowerCase();
    if (!key) return;
    var nextState = state === 'fetch_failed' ? 'fetch_failed' : 'over_budget';
    var images = document.querySelectorAll(
      'img[data-inline-state="loading"], img[data-inline-state="pending"]'
    );
    for (var i = 0; i < images.length; i++) {
      var cid = (images[i].getAttribute('data-inline-cid') || '')
        .toLowerCase();
      if (cid !== key) continue;
      images[i].setAttribute('data-inline-state', nextState);
      images[i].setAttribute(
        'alt',
        nextState === 'fetch_failed'
          ? '图片加载失败，点击重试'
          : '超大图片，点击加载'
      );
      images[i].removeAttribute('aria-busy');
    }
  }
  // 远程图片加载成功：把占位原位换成真实图片，恢复原图宽高、样式与替代文字。
  function applyRemoteImage(url, dataUrl) {
    var key = String(url || '');
    if (!key) return;
    if (
      typeof dataUrl !== 'string' ||
      dataUrl.slice(0, 11).toLowerCase() !== 'data:image/'
    ) {
      return;
    }
    var placeholders = document.querySelectorAll(
      '.email-remote-placeholder[data-remote-url]'
    );
    for (var i = 0; i < placeholders.length; i++) {
      var placeholder = placeholders[i];
      if (placeholder.getAttribute('data-remote-url') !== key) continue;
      if (!placeholder.parentNode) continue;
      var image = document.createElement('img');
      image.setAttribute('src', dataUrl);
      image.setAttribute('data-remote-url', key);
      var alt = placeholder.getAttribute('data-remote-alt') || '';
      if (alt) image.setAttribute('alt', alt);
      var attributes = ['width', 'height', 'style', 'title'];
      for (var j = 0; j < attributes.length; j++) {
        var name = attributes[j];
        var value = placeholder.getAttribute('data-remote-' + name);
        if (value !== null && value !== '') image.setAttribute(name, value);
      }
      placeholder.parentNode.replaceChild(image, placeholder);
    }
    report();
  }
  // 远程图片加载失败：普通占位再次点击重试；位于外链内的占位改为打开链接。
  function restoreRemoteImage(url) {
    var key = String(url || '');
    if (!key) return;
    var placeholders = document.querySelectorAll(
      '.email-remote-placeholder[data-remote-url]'
    );
    for (var i = 0; i < placeholders.length; i++) {
      var placeholder = placeholders[i];
      if (placeholder.getAttribute('data-remote-url') !== key) continue;
      placeholder.setAttribute('data-remote-state', 'failed');
      placeholder.removeAttribute('aria-busy');
      var linked = placeholder.closest
        ? placeholder.closest('a[data-email-link="true"]')
        : null;
      var failedLabel = linked
        ? '远程图片加载失败，点击打开链接'
        : '远程图片加载失败，点击重试';
      placeholder.setAttribute('aria-label', failedLabel);
      placeholder.setAttribute('title', failedLabel);
      if (
        placeholder.getAttribute('data-remote-placeholder-size') !== 'compact'
      ) {
        placeholder.textContent = failedLabel;
      }
    }
    report();
  }
  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var payload = event.data || {};
    if (payload.type === 'email-theme') {
      setTheme(payload.theme === 'dark' ? 'dark' : 'light');
      return;
    }
    if (payload.type === 'email-inline-image') {
      applyInlineImage(payload.contentId, payload.dataUrl);
      return;
    }
    if (payload.type === 'email-inline-load-failed') {
      restoreInlineImage(payload.contentId, payload.state);
    }
    if (payload.type === 'email-remote-image') {
      applyRemoteImage(payload.url, payload.dataUrl);
      return;
    }
    if (payload.type === 'email-remote-load-failed') {
      restoreRemoteImage(payload.url);
    }
  });
  document.addEventListener('click', onClick, true);
  window.addEventListener('load', report);
  document.addEventListener('DOMContentLoaded', report);
  // 内联图片、字体晚于首帧加载时仍需要更新高度；load 不冒泡，用捕获阶段。
  document.addEventListener('load', report, true);
  // 展开/收起引用块后 body 高度变化，立即重报一次（ResizeObserver 之外的保险）；
  // 同时记下展开状态，父页面重建文档时恢复。
  document.addEventListener('toggle', function (event) {
    var target = event.target;
    if (
      target &&
      target.tagName === 'DETAILS' &&
      target.classList &&
      target.classList.contains('mail-quote')
    ) {
      parent.postMessage(
        { type: 'email-quote-state', open: !!target.open },
        '*'
      );
    }
    report();
  }, true);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(report).catch(function () {});
  }
  if (window.ResizeObserver) {
    var observer = new ResizeObserver(report);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
  }
  setTimeout(report, 60);
  setTimeout(report, 400);
  setTimeout(report, 1200);
})();
`

const IFRAME_STYLE_LIGHT = `
html, body { margin: 0; padding: 0; overflow: hidden; }
body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans',
    Helvetica, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.65;
  color: #18181b;
  background: #ffffff;
  word-break: break-word;
  overflow-wrap: anywhere;
}
.mail-root {
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
  padding: 6px;
}
a { color: #4f6bed; }
/* 邮件常带固定 width/height 内联样式，必须用 !important 才能等比缩放。 */
img { max-width: 100% !important; height: auto !important; }
/* 可点开的位图：悬停给出可点击提示。 */
img[src^="data:image/"] { cursor: zoom-in; }
img[src^="data:image/"]:hover {
  outline: 2px solid #4f6bed;
  outline-offset: 2px;
}
img[data-inline-state], img[data-remote-src] {
  box-sizing: border-box !important;
  display: inline-block !important;
  max-width: 100% !important;
  min-width: min(120px, 100%);
  min-height: 28px;
  padding: 6px 10px;
  border: 1px dashed #d4d4d8;
  border-radius: 6px !important;
  background: #f4f4f5;
  color: #71717a;
  font-size: 12px;
  vertical-align: middle;
  overflow: hidden;
}
.email-remote-placeholder {
  box-sizing: border-box;
  display: inline-block;
  max-width: 100%;
  min-width: min(120px, 100%);
  min-height: 28px;
  padding: 6px 10px;
  border: 1px dashed #d4d4d8;
  border-radius: 6px;
  background-color: #f4f4f5;
  color: #71717a;
  font-size: 12px;
  line-height: 1.4;
  white-space: normal;
  overflow-wrap: anywhere;
  vertical-align: middle;
  overflow: hidden;
}
.email-remote-placeholder[data-remote-placeholder-size="compact"] {
  min-width: 0;
  min-height: 0;
  padding: 0;
  border-radius: 6px;
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='24'%20height='24'%20viewBox='0%200%2024%2024'%20fill='none'%20stroke='%2371717a'%20stroke-width='1.8'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Crect%20x='3'%20y='4'%20width='18'%20height='16'%20rx='2'/%3E%3Ccircle%20cx='8.5'%20cy='9.5'%20r='1.5'/%3E%3Cpath%20d='M21%2016l-5-5L5%2020'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: center;
  background-size: 55% 55%;
}
/* 远程图片占位：点击只加载这一张，悬停高亮提示可交互。 */
.email-remote-placeholder { cursor: pointer; }
.email-remote-placeholder:hover {
  outline: 2px solid #4f6bed;
  outline-offset: 2px;
}
.email-remote-placeholder[data-remote-state="loading"] {
  cursor: progress;
  animation: email-inline-loading-pulse 1.2s ease-in-out infinite;
}
.email-remote-placeholder[data-remote-state="loading"]:not([data-remote-placeholder-size="compact"]) {
  padding-left: 34px;
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='16'%20height='16'%20viewBox='0%200%2024%2024'%3E%3Cg%3E%3CanimateTransform%20attributeName='transform'%20type='rotate'%20from='0%2012%2012'%20to='360%2012%2012'%20dur='0.9s'%20repeatCount='indefinite'/%3E%3Ccircle%20cx='12'%20cy='12'%20r='9'%20fill='none'%20stroke='%2371717a'%20stroke-width='3'%20stroke-dasharray='40%2016'/%3E%3C/g%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: 10px center;
  background-size: 16px 16px;
}
.email-remote-placeholder[data-remote-state="loading"][data-remote-placeholder-size="compact"] {
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='24'%20height='24'%20viewBox='0%200%2024%2024'%3E%3Cg%3E%3CanimateTransform%20attributeName='transform'%20type='rotate'%20from='0%2012%2012'%20to='360%2012%2012'%20dur='0.9s'%20repeatCount='indefinite'/%3E%3Ccircle%20cx='12'%20cy='12'%20r='9'%20fill='none'%20stroke='%2371717a'%20stroke-width='3'%20stroke-dasharray='40%2016'/%3E%3C/g%3E%3C/svg%3E");
  background-position: center;
  background-size: 60% 60%;
}
/* 超预算或失败占位：点击后按需加载这一张，悬停给出与图片查看一致的高亮。 */
img[data-inline-state="over_budget"],
img[data-inline-state="over_total"],
img[data-inline-state="fetch_failed"] { cursor: pointer; }
img[data-inline-state="over_budget"]:hover,
img[data-inline-state="over_total"]:hover,
img[data-inline-state="fetch_failed"]:hover {
  outline: 2px solid #4f6bed;
  outline-offset: 2px;
}
/* 加载中/等待加载的占位：左侧旋转指示 + 呼吸动画，完成后原位替换。 */
img[data-inline-state="loading"],
img[data-inline-state="pending"] {
  padding-left: 34px;
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='16'%20height='16'%20viewBox='0%200%2024%2024'%3E%3Cg%3E%3CanimateTransform%20attributeName='transform'%20type='rotate'%20from='0%2012%2012'%20to='360%2012%2012'%20dur='0.9s'%20repeatCount='indefinite'/%3E%3Ccircle%20cx='12'%20cy='12'%20r='9'%20fill='none'%20stroke='%2371717a'%20stroke-width='3'%20stroke-dasharray='40%2016'/%3E%3C/g%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: 10px center;
  background-size: 16px 16px;
  cursor: progress;
  animation: email-inline-loading-pulse 1.2s ease-in-out infinite;
}
@keyframes email-inline-loading-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.55; }
}
table { max-width: 100% !important; }
pre { white-space: pre-wrap; }
/* 引用块：默认折叠，点击摘要文字展开。暗色主题会随 .mail-root 一起反色。 */
details.mail-quote {
  margin: 12px 0 4px;
  padding-left: 10px;
  border-left: 3px solid #d4d4d8;
}
details.mail-quote > summary.mail-quote-toggle {
  color: #4f6bed;
  font-size: 13px;
  cursor: pointer;
  user-select: none;
}
details.mail-quote > summary.mail-quote-toggle:hover {
  text-decoration: underline;
}
details.mail-quote[open] > summary.mail-quote-toggle {
  margin-bottom: 8px;
}
.mail-quote-hide { display: none; }
details.mail-quote[open] .mail-quote-show { display: none; }
details.mail-quote[open] .mail-quote-hide { display: inline; }
`

const IFRAME_STYLE_DARK = `
html, body { margin: 0; padding: 0; overflow: hidden; background: #1a1c1d; }
body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans',
    Helvetica, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.65;
  /* 该颜色会随 .mail-root 一起反转，最终显示为浅色正文。 */
  color: #18181b;
  word-break: break-word;
  overflow-wrap: anywhere;
}
/*
 * 邮件的 color/background-color 多为内联样式，主题 CSS 覆盖不到。
 * 整体反色再旋转色相：白底黑字变成黑底白字，红/绿/蓝等色相基本保持；
 * 图片再反转一次恢复原色。
 */
.mail-root {
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
  padding: 6px;
  filter: invert(1) hue-rotate(180deg);
}
.mail-root img { filter: invert(1) hue-rotate(180deg); }
a { color: #8ea2ff; }
img { max-width: 100% !important; height: auto !important; }
/* 可点开的位图：悬停给出可点击提示。 */
img[src^="data:image/"] { cursor: zoom-in; }
img[src^="data:image/"]:hover {
  outline: 2px solid #8ea2ff;
  outline-offset: 2px;
}
img[data-inline-state], img[data-remote-src] {
  box-sizing: border-box !important;
  display: inline-block !important;
  max-width: 100% !important;
  min-width: min(120px, 100%);
  min-height: 28px;
  padding: 6px 10px;
  border: 1px dashed #333536;
  border-radius: 6px !important;
  background: #252829;
  color: #71717a;
  font-size: 12px;
  vertical-align: middle;
  overflow: hidden;
}
.email-remote-placeholder {
  box-sizing: border-box;
  display: inline-block;
  max-width: 100%;
  min-width: min(120px, 100%);
  min-height: 28px;
  padding: 6px 10px;
  border: 1px dashed #333536;
  border-radius: 6px;
  background-color: #252829;
  color: #71717a;
  font-size: 12px;
  line-height: 1.4;
  white-space: normal;
  overflow-wrap: anywhere;
  vertical-align: middle;
  overflow: hidden;
}
/* 与 img 一样抵消 .mail-root 的反色滤镜，保留上面为暗色主题定义的颜色。 */
.mail-root .email-remote-placeholder {
  filter: invert(1) hue-rotate(180deg);
}
.email-remote-placeholder[data-remote-placeholder-size="compact"] {
  min-width: 0;
  min-height: 0;
  padding: 0;
  border-radius: 6px;
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='24'%20height='24'%20viewBox='0%200%2024%2024'%20fill='none'%20stroke='%23a1a1aa'%20stroke-width='1.8'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Crect%20x='3'%20y='4'%20width='18'%20height='16'%20rx='2'/%3E%3Ccircle%20cx='8.5'%20cy='9.5'%20r='1.5'/%3E%3Cpath%20d='M21%2016l-5-5L5%2020'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: center;
  background-size: 55% 55%;
}
/* 远程图片占位：点击只加载这一张，悬停高亮提示可交互。 */
.email-remote-placeholder { cursor: pointer; }
.email-remote-placeholder:hover {
  outline: 2px solid #8ea2ff;
  outline-offset: 2px;
}
.email-remote-placeholder[data-remote-state="loading"] {
  cursor: progress;
  animation: email-inline-loading-pulse 1.2s ease-in-out infinite;
}
.email-remote-placeholder[data-remote-state="loading"]:not([data-remote-placeholder-size="compact"]) {
  padding-left: 34px;
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='16'%20height='16'%20viewBox='0%200%2024%2024'%3E%3Cg%3E%3CanimateTransform%20attributeName='transform'%20type='rotate'%20from='0%2012%2012'%20to='360%2012%2012'%20dur='0.9s'%20repeatCount='indefinite'/%3E%3Ccircle%20cx='12'%20cy='12'%20r='9'%20fill='none'%20stroke='%23a1a1aa'%20stroke-width='3'%20stroke-dasharray='40%2016'/%3E%3C/g%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: 10px center;
  background-size: 16px 16px;
}
.email-remote-placeholder[data-remote-state="loading"][data-remote-placeholder-size="compact"] {
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='24'%20height='24'%20viewBox='0%200%2024%2024'%3E%3Cg%3E%3CanimateTransform%20attributeName='transform'%20type='rotate'%20from='0%2012%2012'%20to='360%2012%2012'%20dur='0.9s'%20repeatCount='indefinite'/%3E%3Ccircle%20cx='12'%20cy='12'%20r='9'%20fill='none'%20stroke='%23a1a1aa'%20stroke-width='3'%20stroke-dasharray='40%2016'/%3E%3C/g%3E%3C/svg%3E");
  background-position: center;
  background-size: 60% 60%;
}
/* 超预算或失败占位：点击后按需加载这一张，悬停给出与图片查看一致的高亮。 */
img[data-inline-state="over_budget"],
img[data-inline-state="over_total"],
img[data-inline-state="fetch_failed"] { cursor: pointer; }
img[data-inline-state="over_budget"]:hover,
img[data-inline-state="over_total"]:hover,
img[data-inline-state="fetch_failed"]:hover {
  outline: 2px solid #8ea2ff;
  outline-offset: 2px;
}
/* 加载中/等待加载的占位：左侧旋转指示 + 呼吸动画，完成后原位替换。 */
img[data-inline-state="loading"],
img[data-inline-state="pending"] {
  padding-left: 34px;
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='16'%20height='16'%20viewBox='0%200%2024%2024'%3E%3Cg%3E%3CanimateTransform%20attributeName='transform'%20type='rotate'%20from='0%2012%2012'%20to='360%2012%2012'%20dur='0.9s'%20repeatCount='indefinite'/%3E%3Ccircle%20cx='12'%20cy='12'%20r='9'%20fill='none'%20stroke='%23a1a1aa'%20stroke-width='3'%20stroke-dasharray='40%2016'/%3E%3C/g%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: 10px center;
  background-size: 16px 16px;
  cursor: progress;
  animation: email-inline-loading-pulse 1.2s ease-in-out infinite;
}
@keyframes email-inline-loading-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.55; }
}
table { max-width: 100% !important; }
pre { white-space: pre-wrap; }
/* 引用块：默认折叠，点击摘要文字展开。暗色主题会随 .mail-root 一起反色。 */
details.mail-quote {
  margin: 12px 0 4px;
  padding-left: 10px;
  border-left: 3px solid #d4d4d8;
}
details.mail-quote > summary.mail-quote-toggle {
  color: #4f6bed;
  font-size: 13px;
  cursor: pointer;
  user-select: none;
}
details.mail-quote > summary.mail-quote-toggle:hover {
  text-decoration: underline;
}
details.mail-quote[open] > summary.mail-quote-toggle {
  margin-bottom: 8px;
}
.mail-quote-hide { display: none; }
details.mail-quote[open] .mail-quote-show { display: none; }
details.mail-quote[open] .mail-quote-hide { display: inline; }
`

function mailDocument(html: string, theme: Theme): string {
  // 注入的脚本是本页唯一脚本；邮件 HTML 已在 codec 侧清洗，不含 script。
  const csp =
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; " +
    "script-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; " +
    "form-action 'none'; base-uri 'none'"
  // 两套样式都写进文档，用 media 属性决定哪套生效。主题切换时父页面
  // 只发消息切换 media，不重建 iframe；初始值按生成文档时的主题设置。
  const dark = theme === 'dark'
  const lightMedia = dark ? ' media="not all"' : ''
  const darkMedia = dark ? '' : ' media="not all"'
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<style id="mail-theme-light"${lightMedia}>${IFRAME_STYLE_LIGHT}</style>` +
    `<style id="mail-theme-dark"${darkMedia}>${IFRAME_STYLE_DARK}</style>` +
    '</head><body>' +
    `<div class="mail-root">${html}</div>` +
    `<script>${IFRAME_SCRIPT}</script></body></html>`
  )
}

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <ToastProvider>
      <DetailPage />
    </ToastProvider>,
  )
}
