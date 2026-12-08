#!/usr/bin/env node
// 生成 WorkStudio 可安装的邮件插件 zip。
//
//   pnpm pack:plugins
//
// 输出：
//   release/email-<version>.zip
//   release/email-<version>.zip.sha256
//
// zip 根目录直接放 package.json + commands.json + dist/ + skills/ + 许可证声明。
// 不包含源码、node_modules、测试或构建脚本。
//
// LICENSE 与 THIRD-PARTY-NOTICES.md 随包分发：MIT、BSD、ISC 等许可证
// 要求在分发副本时保留版权声明与许可证文本。

import { createHash } from 'node:crypto'
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const release = join(root, 'release')
const PLUGIN_ID = 'email'
const pkgRoot = root
/** 插件根上需要随包分发的构建产物。 */
const ROOT_FILES = ['commands.json', 'api.json', 'api.d.ts']

async function walk(dir, base = dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(file, base)))
    else if (entry.isFile()) {
      out.push(relative(base, file).replaceAll('\\', '/'))
    }
  }
  return out
}

function minimalManifest(pkg) {
  return {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: pkg.author,
    license: pkg.license,
    type: 'module',
    exports: pkg.exports,
    workstudio: pkg.workstudio,
  }
}

const pkg = JSON.parse(
  await readFile(join(pkgRoot, 'package.json'), 'utf8'),
)
const ws = pkg.workstudio ?? {}
if (ws.id !== PLUGIN_ID) {
  throw new Error(`${PLUGIN_ID}: workstudio.id 必须为 "${PLUGIN_ID}"`)
}
if (!pkg.version) throw new Error(`${PLUGIN_ID}: 缺少 version`)
const entry = pkg.exports?.['./workstudio']
if (!entry) throw new Error(`${PLUGIN_ID}: exports["./workstudio"] 缺失`)
for (const file of [entry, ws.pages?.content, ws.pages?.settings]) {
  if (!file) throw new Error(`${PLUGIN_ID}: 清单缺少入口或页面`)
  const info = await stat(join(pkgRoot, file)).catch(() => null)
  if (!info?.isFile()) throw new Error(`${PLUGIN_ID}: 文件不存在 ${file}`)
}
for (const file of ROOT_FILES) {
  const info = await stat(join(pkgRoot, file)).catch(() => null)
  if (!info?.isFile()) {
    throw new Error(`${PLUGIN_ID}: 缺少构建产物 ${file}`)
  }
}
for (const dir of ws.skills ?? []) {
  const info = await stat(join(pkgRoot, dir, 'SKILL.md')).catch(() => null)
  if (!info?.isFile()) {
    throw new Error(`${PLUGIN_ID}: 缺少技能说明 ${dir}/SKILL.md`)
  }
}

await rm(release, { recursive: true, force: true })
await mkdir(release, { recursive: true })

const entries = {}
entries['package.json'] = new TextEncoder().encode(
  JSON.stringify(minimalManifest(pkg), null, 2) + '\n',
)
for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) {
  const info = await stat(join(root, name)).catch(() => null)
  if (!info?.isFile()) throw new Error(`缺少分发文件 ${name}`)
  entries[name] = new Uint8Array(await readFile(join(root, name)))
}
for (const name of ROOT_FILES) {
  entries[name] = new Uint8Array(await readFile(join(pkgRoot, name)))
}
const distFiles = await walk(join(pkgRoot, 'dist'))
for (const file of distFiles) {
  entries[`dist/${file}`] = new Uint8Array(
    await readFile(join(pkgRoot, 'dist', file)),
  )
}
// 技能随包分发：宿主按 workstudio.skills 相对插件根扫描。
for (const dir of ws.skills ?? []) {
  const files = await walk(join(pkgRoot, dir))
  for (const file of files) {
    entries[`${dir}/${file}`] = new Uint8Array(
      await readFile(join(pkgRoot, dir, file)),
    )
  }
}

const zip = zipSync(entries, { level: 6 })
const base = `${PLUGIN_ID}-${pkg.version}`
const zipPath = join(release, `${base}.zip`)
await writeFile(zipPath, zip)
const sha256 = createHash('sha256').update(zip).digest('hex')
await writeFile(`${zipPath}.sha256`, sha256 + '\n')
console.log(
  `packed ${base}.zip (${(zip.length / 1024 / 1024).toFixed(1)} MB)`,
)
console.log(`  sha256 ${sha256}`)
