// ─── 邮件主界面入口（settings 出口） ────────────────────────────────
//
// 账号配置、邮件列表、写信、联系人与草稿统一在这里；数据全部经
// 页面桥命令读写，页面不直接访问配置、密钥环或文件系统。

import { Component, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { initTheme } from '../shared/theme'
import { ToastProvider } from './shared/toast'
import { App } from './main/App'
import './styles.css'

void initTheme()

/** 渲染异常时保留整页并显示可诊断信息，而不是让根节点被卸载成黑屏。 */
class PageErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null; componentStack: string }
> {
  state: { error: Error | null; componentStack: string } = {
    error: null,
    componentStack: '',
  }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[email] 页面渲染失败', error, info.componentStack)
    this.setState({ componentStack: info.componentStack ?? '' })
  }

  render(): ReactNode {
    const { error, componentStack } = this.state
    if (error) {
      // 开发期把堆栈直接显示出来，方便反馈问题时一次定位。
      const detail = [error.stack ?? error.message, componentStack]
        .filter(Boolean)
        .join('\n')
      return (
        <div className="mail-app mail-boot">
          <div
            className="notice danger"
            style={{ whiteSpace: 'pre-wrap', maxWidth: 960, overflow: 'auto' }}
          >
            邮件界面渲染失败：{error.message}
            {'\n\n'}
            {detail}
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
    return this.props.children
  }
}

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <PageErrorBoundary>
      <ToastProvider>
        <App />
      </ToastProvider>
    </PageErrorBoundary>,
  )
}
