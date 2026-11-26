/// <reference types="vite/client" />

// 宿主插件页 preload 暴露的契约由 SDK 定义；页面不读取 secrets，
// 也不直接访问文件系统。

import type { WorkStudioBridge } from '@work-studio/sdk'

declare global {
  interface Window {
    /** 宿主注入的页面桥；开发环境未注入时为 undefined。 */
    workStudio?: WorkStudioBridge
  }
}

export {}
