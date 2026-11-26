#!/usr/bin/env node
// 把构建结果安装到 WorkStudio 的插件目录。
//
//   node scripts/install.mjs
//     → <appData>/WorkStudio/data/plugins/installed/email/
//
//   node scripts/install.mjs --target <目录>
//     → 自定义安装目录（例如打包前汇总插件的位置）
//
// 只复制清单、静态命令描述与 dist/；源码、node_modules、测试不进入宿主。
// 宿主按目录扫描插件，不需要 npm install；开发时重启宿主重新扫描即可。

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ID = 'email'
const pluginSource = root
/** 构建期生成在插件根的文件；宿主激活时会读取 commands.json。 */
const ROOT_FILES = ['package.json', 'commands.json', 'api.json', 'api.d.ts']

function appDataDir() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support')
  }
  if (process.platform === 'win32') {
    return process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  }
  return process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
}

function defaultPluginsRoot() {
  // 与宿主 StorageLayout 一致：dataRoot = <appData>/<appName>/data。
  return join(appDataDir(), 'WorkStudio', 'data', 'plugins')
}

const args = process.argv.slice(2)
const targetArg = args.includes('--target')
  ? args[args.indexOf('--target') + 1]
  : undefined
const target = targetArg
  ? resolve(targetArg.replace(/^~(?=$|\/|\\)/, homedir()))
  : join(defaultPluginsRoot(), 'installed')

if (/[/\\]node_modules$/.test(target)) {
  console.warn(
    '警告：plugins/node_modules 已不是 WorkStudio 的插件扫描目录；' +
      '请使用 plugins/installed，或通过设置 → 插件添加本地目录。',
  )
}

function checkManifest(id, pkgRoot) {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  const ws = pkg.workstudio ?? {}
  if (ws.id !== id) throw new Error(`${id}: workstudio.id 必须为 "${id}"`)
  if (!pkg.version) throw new Error(`${id}: 缺少 version`)
  const entry = pkg.exports?.['./workstudio']
  if (!entry) throw new Error(`${id}: exports["./workstudio"] 缺失`)
  const content = ws.pages?.content
  const settings = ws.pages?.settings
  for (const file of [entry, content, settings]) {
    if (!file || !existsSync(join(pkgRoot, file))) {
      throw new Error(`${id}: 文件不存在 ${file}`)
    }
  }
  if (!existsSync(join(pkgRoot, 'commands.json'))) {
    throw new Error(`${id}: 缺少 commands.json（请运行 build:manifest）`)
  }
  return pkg
}

if (!existsSync(join(pluginSource, 'dist'))) {
  console.error(`缺少 dist，请先运行 pnpm build`)
  process.exit(1)
}

const pkg = checkManifest(PLUGIN_ID, pluginSource)
const pluginTarget = join(target, PLUGIN_ID)
mkdirSync(target, { recursive: true })
rmSync(pluginTarget, { recursive: true, force: true })
mkdirSync(pluginTarget, { recursive: true })
for (const name of ROOT_FILES) {
  const file = join(pluginSource, name)
  if (!existsSync(file)) continue
  cpSync(file, join(pluginTarget, name))
}
cpSync(join(pluginSource, 'dist'), join(pluginTarget, 'dist'), {
  recursive: true,
})
console.log(`installed ${PLUGIN_ID}@${pkg.version} → ${pluginTarget}`)
console.log('\n重启 WorkStudio 后生效。')
