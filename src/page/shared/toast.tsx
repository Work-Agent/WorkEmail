// ─── 操作结果轻提示 ─────────────────────────────────────────────────
//
// 主界面与详情页共用：操作完成后在页面顶部弹出结果，2.5 秒后自动消失。
// 只承载“一次性操作反馈”；需要用户处理的状态（正文截断、远程图片未加载
// 等）仍用页面内的 notice，不要把常驻状态塞进 toast。

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react'
import { AlertTriangle, Check, Info, X } from 'lucide-react'

export type ToastKind = 'success' | 'error' | 'warning' | 'info'

interface ToastItem {
  id: number
  kind: ToastKind
  text: string
  /** 退出动画播放中，结束后从列表移除。 */
  leaving: boolean
}

export interface ToastApi {
  show(text: string, kind?: ToastKind): void
  success(text: string): void
  error(text: string): void
  warning(text: string): void
  info(text: string): void
}

/** 停留时长与淡出时长；退出动画结束后才真正移除节点。 */
const TOAST_DURATION_MS = 2500
const TOAST_EXIT_MS = 180
/** 同时最多保留的条数，超出的丢弃最旧一条，避免堆满页面。 */
const TOAST_LIMIT = 3

const ToastContext = createContext<ToastApi | null>(null)

export function ToastProvider({
  children,
}: {
  children: ReactNode
}): JSX.Element {
  const [items, setItems] = useState<ToastItem[]>([])
  const seq = useRef(0)
  const timers = useRef(new Map<number, number>())

  // 卸载页面时清掉所有计时器，避免对已卸载组件 setState。
  useEffect(
    () => () => {
      for (const timer of timers.current.values()) {
        window.clearTimeout(timer)
      }
      timers.current.clear()
    },
    [],
  )

  const clearTimer = useCallback((id: number) => {
    const timer = timers.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timers.current.delete(id)
    }
  }, [])

  const remove = useCallback((id: number) => {
    setItems((current) => current.filter((item) => item.id !== id))
    timers.current.delete(id)
  }, [])

  const dismiss = useCallback(
    (id: number) => {
      clearTimer(id)
      setItems((current) =>
        current.map((item) =>
          item.id === id && !item.leaving ? { ...item, leaving: true } : item,
        ),
      )
      const timer = window.setTimeout(() => remove(id), TOAST_EXIT_MS)
      timers.current.set(id, timer)
    },
    [clearTimer, remove],
  )

  const show = useCallback(
    (text: string, kind: ToastKind = 'info') => {
      seq.current += 1
      const id = seq.current
      setItems((current) =>
        [...current, { id, kind, text, leaving: false }].slice(-TOAST_LIMIT),
      )
      // 停留结束后先播放淡出，再从列表移除。
      const exitTimer = window.setTimeout(() => {
        setItems((current) =>
          current.map((item) =>
            item.id === id ? { ...item, leaving: true } : item,
          ),
        )
        const removeTimer = window.setTimeout(() => remove(id), TOAST_EXIT_MS)
        timers.current.set(id, removeTimer)
      }, TOAST_DURATION_MS)
      timers.current.set(id, exitTimer)
    },
    [remove],
  )

  const api = useMemo<ToastApi>(
    () => ({
      show,
      success: (text) => show(text, 'success'),
      error: (text) => show(text, 'error'),
      warning: (text) => show(text, 'warning'),
      info: (text) => show(text, 'info'),
    }),
    [show],
  )

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toast-viewport" aria-live="polite" aria-atomic="false">
        {items.map((item) => (
          <div
            key={item.id}
            className={`toast toast-${item.kind}${
              item.leaving ? ' toast-leaving' : ''
            }`}
            role="status"
            title="点击关闭"
            onClick={() => dismiss(item.id)}
          >
            <span className="toast-icon" aria-hidden="true">
              {item.kind === 'success' ? (
                <Check size={11} strokeWidth={3} />
              ) : item.kind === 'error' ? (
                <X size={11} strokeWidth={3} />
              ) : item.kind === 'warning' ? (
                <AlertTriangle size={11} strokeWidth={2.6} />
              ) : (
                <Info size={11} strokeWidth={3} />
              )}
            </span>
            <span className="toast-text">{item.text}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext)
  if (!api) throw new Error('useToast 必须在 ToastProvider 内使用')
  return api
}
