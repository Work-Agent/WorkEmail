import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * 页面层双入口：main.html（settings 出口）与 detail.html（page 出口）。
 * 公共 chunk 输出在 dist/page/assets 下，与两个入口同目录，满足宿主
 * containsPage 的目录判定。
 */
export default defineConfig({
  root: 'src/page',
  base: './',
  plugins: [react()],
  esbuild: { jsx: 'automatic' },
  build: {
    outDir: '../../dist/page',
    emptyOutDir: true,
    target: 'chrome140',
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'src/page/main.html'),
        detail: resolve(__dirname, 'src/page/detail.html'),
      },
    },
  },
})
