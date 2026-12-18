#!/usr/bin/env node
// 校验构建产物是否符合 WorkStudio 的插件契约。
//
//   node scripts/verify-contract.mjs
//
// 只检查静态注册面（清单 / 命令 / 资源适配器 / 列表 / 生命周期），
// 不连 IMAP、不打开邮件、不触发任何数据访问。需要先运行 `pnpm build`。

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pluginRoot = root
const PLUGIN_ID = 'email'

/**
 * 允许对助手开放的命令白名单。默认全部关闭；发送、移动、账号修改等
 * 命令不得加入。删除只允许「每次确认」（maxGrant: once），不能常驻授权。
 */
const AGENT_COMMANDS = new Map([
  ['email.drafts.compose', { maxGrant: undefined }],
  // 只打开带引用的回复浮窗并预填内容；不发送、不落草稿。
  ['email.drafts.reply', { maxGrant: undefined }],
  ['email.drafts.delete', { maxGrant: 'once' }],
  ['email.mail.delete', { maxGrant: 'once' }],
  // 只改邮件星标（\Flagged），不发送、不移动，因此不需要授权卡。
  ['email.mail.markFlagged', { maxGrant: undefined }],
  // 只读本地联系人，不新增/修改/删除，也不访问网络，因此不需要授权卡。
  ['email.contacts.search', { maxGrant: undefined }],
  // 只读、纯本地：不下载、不访问网络，因此不需要授权卡。
  ['email.attachment.locate', { maxGrant: undefined }],
  ['email.saved.locate', { maxGrant: undefined }],
])

let failed = 0

function check(condition, message) {
  if (condition) return
  failed++
  console.error(`  ✗ ${message}`)
}

const pkg = JSON.parse(
  readFileSync(join(pluginRoot, 'package.json'), 'utf8'),
)
const ws = pkg.workstudio ?? {}

console.log(`\n${PLUGIN_ID}@${pkg.version ?? '?'}`)

check(ws.id === PLUGIN_ID, `workstudio.id 应为 "${PLUGIN_ID}"`)
check(
  Array.isArray(ws.claims) &&
    ws.claims.some((claim) => claim?.prefixes?.includes('email://')),
  'claims 应包含 email:// 前缀',
)
const entry = pkg.exports?.['./workstudio']
check(Boolean(entry), 'exports["./workstudio"] 缺失')
const content = ws.pages?.content
const settings = ws.pages?.settings
check(Boolean(content), 'pages.content 缺失')
check(Boolean(settings), 'pages.settings 缺失')
for (const file of [entry, content, settings]) {
  if (!file) continue
  check(existsSync(join(pluginRoot, file)), `文件不存在：${file}`)
}

const commandsFile = join(pluginRoot, 'commands.json')
check(existsSync(commandsFile), '缺少 commands.json（请运行 build:manifest）')

let contribution = null
try {
  const module = await import(
    `${pathToFileURL(join(pluginRoot, entry ?? 'dist/plugin.js')).href}?verify=${Date.now()}`
  )
  contribution = module.workstudio ?? module.default ?? null
} catch (error) {
  failed++
  console.error(
    `  ✗ 插件入口求值失败 · ${
      error instanceof Error ? (error.stack ?? error.message) : String(error)
    }`,
  )
}

if (contribution) {
  check(typeof contribution === 'object', '入口未导出 workstudio')
  const commandNames = Object.keys(contribution.commands ?? {})
  check(commandNames.length > 0, 'commands 为空')
  for (const name of commandNames) {
    check(
      name.startsWith(`${PLUGIN_ID}.`),
      `命令名必须以 ${PLUGIN_ID}. 开头：${name}`,
    )
  }

  const raw = JSON.parse(readFileSync(commandsFile, 'utf8'))
  const declared = new Map(
    (Array.isArray(raw) ? raw : (raw.commands ?? [])).map((command) => [
      command.name,
      command,
    ]),
  )
  check(
    declared.size === commandNames.length,
    `静态命令数 ${declared.size} 与动态命令数 ${commandNames.length} 不一致`,
  )
  for (const [name, command] of Object.entries(contribution.commands ?? {})) {
    const item = declared.get(name)
    check(Boolean(item), `缺少静态描述：${name}`)
    if (!item) continue
    check(item.summary === command.summary, `summary 不一致：${name}`)
    check(
      JSON.stringify(item.args ?? {}) === JSON.stringify(command.args ?? {}),
      `args 不一致：${name}`,
    )
    const expected = AGENT_COMMANDS.get(name)
    check(
      (command.expose?.agent === true) === Boolean(expected),
      expected
        ? `白名单命令应显式对助手开放：${name}`
        : `插件命令应默认对助手关闭：${name}`,
    )
    if (expected) {
      check(
        command.expose?.maxGrant === expected.maxGrant,
        expected.maxGrant
          ? `命令授权上限应为 ${expected.maxGrant}：${name}`
          : `命令不应收紧授权上限：${name}`,
      )
    }
  }

  const adapter = contribution.resources?.mail
  check(Boolean(adapter), '缺少资源适配器 resources.mail')
  if (adapter) {
    check(typeof adapter.read === 'function', '适配器缺少 read')
    check(typeof adapter.grep === 'function', '适配器缺少 grep')
    check(
      adapter.ls === undefined || typeof adapter.ls === 'function',
      'ls 必须是函数',
    )
    check(
      adapter.find === undefined || typeof adapter.find === 'function',
      'find 必须是函数',
    )
  }

  const groups = contribution.resourceGroups ?? []
  check(Array.isArray(groups) && groups.length > 0, 'resourceGroups 为空')
  for (const group of Array.isArray(groups) ? groups : []) {
    check(group.definition?.id === 'email', '资源组定义 id 应为 email')
    check(group.source?.type === 'custom', '资源组应使用 custom source')
    check(
      typeof group.source?.provider === 'function',
      '资源组缺少 provider',
    )
    const deps = group.definition?.deps ?? []
    check(
      deps.some(
        (dep) =>
          dep.domain === PLUGIN_ID &&
          dep.resource === 'events' &&
          dep.event === 'mail:new',
      ),
      '资源组 deps 应订阅 email/events 的 mail:new',
    )
  }

  check(
    typeof contribution.lifecycle?.activate === 'function',
    '缺少 lifecycle.activate',
  )
  check(
    typeof contribution.lifecycle?.deactivate === 'function',
    '缺少 lifecycle.deactivate',
  )
  check(contribution.events === true, '应声明 events 资源')
}

if (failed > 0) {
  console.error(`\n契约校验失败：${failed} 项`)
  process.exit(1)
}
console.log('  ✓ 契约校验通过')
