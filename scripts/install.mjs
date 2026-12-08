#!/usr/bin/env node
// 把构建结果安装到 WorkStudio 的插件目录。
//
//   node scripts/install.mjs
//     → <appData>/WorkStudio Dev/data/plugins/installed/email/   （dev profile）
//
//   node scripts/install.mjs --prod
//     → <appData>/WorkStudio/data/plugins/installed/email/       （正式 profile）
//
//   node scripts/install.mjs --data-dir <目录>
//     → <目录>/plugins/installed/email/                          （自定义业务数据根）
//
//   node scripts/install.mjs --target <目录>
//     → <目录>/email/                                            （完全自定义）
//
// 默认安装到 dev profile：`pnpm dev` 的 userData 与业务数据根是
// `WorkStudio Dev`，与安装包分开。用 --data-dir 指定启动宿主时的
// `--data-dir` / `WA_DATA_DIR` 值即可对齐。
//
// 只复制清单、静态命令描述、dist/ 与 skills/；源码、node_modules、测试不进入宿主。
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
/**
 * 宿主 productName；dev 的 profile 名由宿主在 bootstrap 里追加 ` Dev`。
 * 修改时与 WorkStudio 的 package.json `productName` 保持一致。
 */
const APP_NAME = 'WorkStudio'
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

/** 与宿主 StorageLayout 一致：dataRoot = <appData>/<profile>/data。 */
function defaultPluginsRoot(profile) {
  return join(appDataDir(), profile, 'data', 'plugins')
}

function expandHome(value) {
  return resolve(value.replace(/^~(?=$|\/|\\)/, homedir()))
}

const args = process.argv.slice(2)
function valueOf(flag) {
  const index = args.indexOf(flag)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} 缺少目录`)
  }
  return value
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(`用法：node scripts/install.mjs [选项]

  （默认）            安装到 dev profile（WorkStudio Dev）
  --prod              安装到正式 profile（WorkStudio）
  --data-dir <目录>   安装到该业务数据根的 plugins/installed
  --target <目录>     直接指定插件安装目录（优先级最高）`)
  process.exit(0)
}

const targetArg = valueOf('--target')
const dataDirArg = valueOf('--data-dir')
const prod = args.includes('--prod')
if (targetArg && (dataDirArg || prod)) {
  throw new Error('--target 不能与 --data-dir / --prod 同时使用')
}
if (dataDirArg && prod) {
  throw new Error('--data-dir 不能与 --prod 同时使用')
}

const target = targetArg
  ? expandHome(targetArg)
  : dataDirArg
    ? join(expandHome(dataDirArg), 'plugins', 'installed')
    : join(defaultPluginsRoot(prod ? APP_NAME : `${APP_NAME} Dev`), 'installed')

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
for (const dir of pkg.workstudio?.skills ?? []) {
  const source = join(pluginSource, dir)
  if (!existsSync(join(source, 'SKILL.md'))) {
    throw new Error(`${PLUGIN_ID}: 缺少技能说明 ${dir}/SKILL.md`)
  }
  cpSync(source, join(pluginTarget, dir), { recursive: true })
}
console.log(`installed ${PLUGIN_ID}@${pkg.version} → ${pluginTarget}`)
console.log('\n重启 WorkStudio 后生效。')
