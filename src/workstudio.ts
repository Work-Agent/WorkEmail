// ─── WorkStudio 插件入口 ────────────────────────────────────────────
//
// 顶层只描述贡献，不碰磁盘、网络或全局状态；运行时由宿主在激活时
// 通过 lifecycle 注入。命令键是 `<域>.<动作>`，这里统一包一层，
// 具体实现仍归页面 API（入参校验、错误文案都在那一层）。

import {
  definePlugin,
  type ArgSpec,
  type PluginCommand,
  type PluginCommandExposure,
  type PluginCommandInput,
  type PluginContext,
} from '@work-studio/sdk'
import { basename, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EMAIL_COMMANDS, type EmailAction } from './logic/page-api'
import {
  hasInlinePlaceholder,
  prepareInlineImages,
  type InlineImageInput,
} from './logic/inline-image'
import {
  MAX_SEND_ATTACHMENT_BYTES,
  MAX_SEND_ATTACHMENTS,
  MAX_SEND_TOTAL_ATTACHMENT_BYTES,
} from './logic/send'
import { createEmailResourceGroup } from './logic/list'
import {
  draftRef,
  isDraftsRef,
  parseDraftsRef,
} from './logic/ref'
import { createEmailAdapter } from './logic/resource'
import {
  activateEmailRuntime,
  deactivateEmailRuntime,
  requireRuntime,
} from './runtime'

interface AgentCommandPolicy {
  args: Record<string, ArgSpec>
  expose: PluginCommandExposure
}

/** 一次删除的助手上限：邮件与本地草稿共用，与宿主授权卡的目标上限一致。 */
const MAX_AGENT_DELETE_REFS = 20
/** 一次星标操作的助手上限：限制单次改动数量与命令行长度。 */
const MAX_AGENT_FLAG_REFS = 20
/** 联系人搜索词长度上限，与页面 API 保持一致。 */
const MAX_AGENT_CONTACT_SEARCH_TEXT = 500
/** 单次联系人搜索返回上限，与页面 API 保持一致。 */
const MAX_AGENT_CONTACT_LIMIT = 50

// 助手只开放「写本地草稿与回复」「搜索联系人」「星标」「读附件」「删除邮件与本地草稿」：
// 发送、移动、账号修改等继续关闭。
// 命令行只能传字符串，因此地址用逗号分隔、正文走 text/html 字段。
// 删除是破坏性操作：每次执行都要用户确认（maxGrant: once），不会留下常驻授权。
const AGENT_COMMAND_POLICY: Record<string, AgentCommandPolicy> = {
  'drafts.compose': {
    args: {
      account: { type: 'string', required: true },
      to: { type: 'string' },
      cc: { type: 'string' },
      bcc: { type: 'string' },
      subject: { type: 'string' },
      // body 是正文主参数；text 保留为同义别名。
      body: { type: 'string' },
      text: { type: 'string' },
      html: { type: 'string' },
      // 工作区内文件的 file:// 地址，逗号或换行分隔。
      attachments: { type: 'string' },
      // 正文内嵌图片：工作区图片地址，正文用 <img src="inline:N"> 占位。
      inlineImages: { type: 'string' },
    },
    expose: { agent: true },
  },
  // 助手回复：只在详情页弹出与界面一致的回复浮窗并预填内容，
  // 不发送、不提前落草稿，因此不需要授权卡。
  'drafts.reply': {
    args: {
      // 缺省单封回复；replyAll 为全部回复。
      mode: {
        type: 'string',
        enum: ['reply', 'replyAll'],
        default: 'reply',
      },
      // body 是回复正文主参数；text 同义；富文本用 html。
      body: { type: 'string' },
      text: { type: 'string' },
      html: { type: 'string' },
    },
    expose: { agent: true },
  },
  // 联系人只读搜索：供写邮件前按姓名或邮箱查收件人地址。
  // 不开放新增、修改、删除联系人；只读本地库，不需要授权卡。
  'contacts.search': {
    args: {
      // 搜索词（匹配姓名或邮箱）；也可直接放在第 4 个位置参数。
      text: { type: 'string' },
      // 可选：只搜索该账号的联系人（同时包含全局联系人）；账号 id 或 email://<account>。
      account: { type: 'string' },
      // 可选：返回数量上限，缺省 20，最大 50。
      limit: { type: 'number' },
    },
    expose: { agent: true },
  },
  // 星标只改邮件的 \Flagged 标记，不发送、不移动，因此不需要授权卡。
  // 单封可把邮件引用放在第 4 个位置参数；多封用 --refs 传入。
  'mail.markFlagged': {
    args: {
      // 邮件引用，逗号或换行分隔；一次最多 MAX_AGENT_FLAG_REFS 封。
      refs: { type: 'string', display: 'ref' },
      // 缺省加星标；false 取消星标。
      flagged: { type: 'boolean', default: true },
    },
    expose: { agent: true },
  },
  'mail.delete': {
    args: {
      // 邮件引用，逗号或换行分隔；一次最多 MAX_AGENT_DELETE_REFS 封。
      refs: { type: 'string', required: true, display: 'ref' },
      // 缺省软删（移入回收站）；true 为永久删除。
      permanent: { type: 'boolean' },
    },
    expose: { agent: true, maxGrant: 'once' },
  },
  'drafts.delete': {
    args: {
      // 草稿引用（email://drafts/<id>），逗号或换行分隔。
      refs: { type: 'string', required: true, display: 'ref' },
    },
    expose: { agent: true, maxGrant: 'once' },
  },
}

/**
 * 助手附件 → 草稿附件：`file://`（或裸绝对路径）由宿主读取，
 * 复制进插件临时区换成 tmp: token，后续仍走 drafts.save 的校验。
 *
 * 读取经 ctx.fs，宿主会校验工作区 roots；插件不直接碰任意路径。
 */
async function composeWithAttachments(
  input: PluginCommandInput,
  ctx: PluginContext,
): Promise<PluginCommandInput> {
  const value = input['attachments']
  if (value === undefined || value === null || value === '') return input
  const refs = fileRefsOf(value, 'attachments')
  if (refs.length === 0) return input
  if (refs.length > MAX_SEND_ATTACHMENTS) {
    throw new Error(`附件最多 ${MAX_SEND_ATTACHMENTS} 个`)
  }

  const files = requireRuntime().files
  const staged: Array<{ token: string; name: string; size: number }> = []
  let total = 0
  for (const ref of refs) {
    // 裸绝对路径转 file://；其余地址原样交给宿主判断是否在工作区内。
    const url = isAbsolute(ref) ? pathToFileURL(ref).toString() : ref
    if (!url.startsWith('file://')) {
      throw new Error(`附件必须是工作区文件（file:// 地址）：${ref}`)
    }
    const name = attachmentNameOf(url)
    const bytes = await ctx.fs.read(url)
    if (bytes.byteLength > MAX_SEND_ATTACHMENT_BYTES) {
      throw new Error(
        `附件「${name}」超过 ${MAX_SEND_ATTACHMENT_BYTES / 1024 / 1024} MB`,
      )
    }
    total += bytes.byteLength
    if (total > MAX_SEND_TOTAL_ATTACHMENT_BYTES) {
      throw new Error(
        `附件总大小超过 ${MAX_SEND_TOTAL_ATTACHMENT_BYTES / 1024 / 1024} MB`,
      )
    }
    staged.push({
      token: await files.stageBytes(name, bytes),
      name,
      size: bytes.byteLength,
    })
  }
  return { ...input, attachments: staged }
}

/**
 * 助手正文内嵌图：工作区图片读成 data URL，替换正文占位符。
 * 与附件一样经 ctx.fs 读取，工作区边界由宿主校验。
 */
async function composeWithInlineImages(
  input: PluginCommandInput,
  ctx: PluginContext,
): Promise<PluginCommandInput> {
  const value = input['inlineImages']
  const html = input['html']
  if (value === undefined || value === null || value === '') {
    // 占位符没配图片时直接报错，避免保存出带坏图的草稿。
    if (typeof html === 'string' && hasInlinePlaceholder(html)) {
      throw new Error(
        '正文包含 inline: 占位符，缺少 inlineImages 参数（用 --inlineImages 传工作区图片）',
      )
    }
    return input
  }
  if (typeof html !== 'string' || html.trim() === '') {
    throw new Error('内嵌图片需要同时用 --html 提供正文')
  }
  const refs = fileRefsOf(value, 'inlineImages')
  if (refs.length === 0) throw new Error('inlineImages 没有图片地址')

  const files: InlineImageInput[] = []
  for (const ref of refs) {
    // 裸绝对路径转 file://；其余地址原样交给宿主判断是否在工作区内。
    const url = isAbsolute(ref) ? pathToFileURL(ref).toString() : ref
    if (!url.startsWith('file://')) {
      throw new Error(`正文图片必须是工作区文件（file:// 地址）：${ref}`)
    }
    files.push({
      name: attachmentNameOf(url),
      bytes: await ctx.fs.read(url),
    })
  }
  const prepared = prepareInlineImages(html, files)
  const next: PluginCommandInput = { ...input, html: prepared.html }
  // 已消费：页面 API 只接收 html，不再带图片地址列表。
  delete next['inlineImages']
  return next
}

/** 逗号、中文逗号或换行分隔的文件地址列表。 */
function fileRefsOf(value: unknown, field: string): string[] {
  if (typeof value !== 'string') {
    throw new Error(`${field} 参数格式不正确`)
  }
  return value
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 从 file:// 地址取附件显示名；解析失败时退回占位名。 */
function attachmentNameOf(url: string): string {
  try {
    return basename(fileURLToPath(url)).slice(0, 200) || '附件'
  } catch {
    return '附件'
  }
}

/**
 * 助手联系人搜索入参：搜索词用 --text 指定，第 4 个位置参数固定传 email://；
 * 页面调用携带 accountId/text/limit，这里统一为页面 API 字段并校验边界，
 * 避免空查询或超长关键词落到存储层。
 */
export function contactsSearchInputOf(
  input: PluginCommandInput,
): PluginCommandInput {
  const textValue = input['text']
  let text: string
  if (
    textValue === undefined ||
    textValue === null ||
    (typeof textValue === 'string' && textValue.trim() === '')
  ) {
    let ref = typeof input.ref === 'string' ? input.ref.trim() : ''
    if (!ref || /^email:\/\/?$/i.test(ref)) throw new Error('缺少搜索关键词')
    // 宿主会把非协议的位置参数当工作区路径归一成 file://，这里取文件名
    // 兼容仍把搜索词写在位置参数里的调用。
    if (/^file:/i.test(ref)) {
      try {
        ref = basename(fileURLToPath(ref)).trim()
      } catch {
        // 畸形 file:// 保留原值，下面按普通搜索词处理。
      }
    }
    if (!ref) throw new Error('缺少搜索关键词')
    text = ref
  } else if (typeof textValue === 'string') {
    text = textValue.trim()
  } else {
    throw new Error('搜索关键词格式不正确')
  }
  if (text.length > MAX_AGENT_CONTACT_SEARCH_TEXT) {
    throw new Error(`搜索内容最多 ${MAX_AGENT_CONTACT_SEARCH_TEXT} 个字符`)
  }

  const accountValue = input['account'] ?? input['accountId']
  let accountId: string | undefined
  if (accountValue !== undefined && accountValue !== null) {
    if (typeof accountValue !== 'string') {
      throw new Error('账号参数格式不正确')
    }
    let value = accountValue.trim()
    if (value) {
      // 助手常把 ls email:// 返回的 email://<account> 原样传回。
      if (value.startsWith('email://')) {
        value = value.slice('email://'.length).replace(/\/+$/, '')
      }
      if (!value) throw new Error('缺少账号 id')
      accountId = value
    }
  }

  const limitValue = input['limit']
  let limit: number | undefined
  if (limitValue !== undefined && limitValue !== null) {
    if (typeof limitValue !== 'number' || !Number.isFinite(limitValue)) {
      throw new Error('返回数量上限格式不正确')
    }
    const whole = Math.trunc(limitValue)
    if (whole < 1) throw new Error('返回数量上限必须大于 0')
    limit = Math.min(whole, MAX_AGENT_CONTACT_LIMIT)
  }

  const normalized: PluginCommandInput = { ...input, text }
  if (accountId) normalized['accountId'] = accountId
  if (limit !== undefined) normalized['limit'] = limit
  return normalized
}

/**
 * 助手星标入参：支持单封用第 4 个位置参数传邮件引用，或多封用 --refs
 * （逗号/换行分隔）。页面 API 需要 refs 数组与布尔 flagged，这里统一归一。
 */
export function markFlaggedInputOf(
  input: PluginCommandInput,
): PluginCommandInput {
  const value = input['refs']
  let refs: string[]
  if (typeof value === 'string' && value.trim() !== '') {
    refs = value
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean)
  } else if (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    const ref = typeof input.ref === 'string' ? input.ref.trim() : ''
    if (!ref || /^email:\/\/?$/i.test(ref)) throw new Error('缺少邮件引用')
    refs = [ref]
  } else {
    throw new Error('邮件引用格式不正确')
  }
  if (refs.length === 0) throw new Error('缺少邮件引用')
  if (refs.length > MAX_AGENT_FLAG_REFS) {
    throw new Error(`一次最多操作 ${MAX_AGENT_FLAG_REFS} 封邮件`)
  }
  return {
    ...input,
    refs,
    flagged: input['flagged'] !== false,
  }
}

/**
 * 助手删除入参：命令行只能传字符串，这里拆成页面 API 需要的 refs 数组。
 * 数量上限与宿主授权卡一致，避免批准后才因目标过多失败。
 */
function deleteInputOf(input: PluginCommandInput): PluginCommandInput {
  const value = input['refs']
  if (typeof value !== 'string') throw new Error('缺少邮件引用')
  const refs = value
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (refs.length === 0) throw new Error('缺少邮件引用')
  if (refs.length > MAX_AGENT_DELETE_REFS) {
    throw new Error(`一次最多删除 ${MAX_AGENT_DELETE_REFS} 封邮件`)
  }
  return { ...input, refs }
}

/**
 * 助手删除本地草稿：只接受 email://drafts/<id>。
 * 先确认所有目标都存在再逐条删除，避免批量执行到一半才发现坏引用；
 * 每次删除都会通知页面刷新草稿列表。
 */
async function deleteLocalDrafts(
  input: PluginCommandInput,
): Promise<{ ids: string[] }> {
  const value = input['refs']
  if (typeof value !== 'string') throw new Error('缺少草稿引用')
  const refs = value
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (refs.length === 0) throw new Error('缺少草稿引用')
  const ids: string[] = []
  for (const ref of refs) {
    const id = (isDraftsRef(ref) ? parseDraftsRef(ref) : null)?.id
    if (!id) {
      throw new Error(
        `只能删除本地草稿：${ref}（格式 email://drafts/<id>）`,
      )
    }
    if (!ids.includes(id)) ids.push(id)
  }
  if (ids.length > MAX_AGENT_DELETE_REFS) {
    throw new Error(`一次最多删除 ${MAX_AGENT_DELETE_REFS} 条草稿`)
  }
  const runtime = requireRuntime()
  for (const id of ids) {
    if (!(await runtime.local.getDraft(id))) {
      throw new Error(`本地草稿不存在：${draftRef(id)}`)
    }
  }
  for (const id of ids) {
    await runtime.api['drafts.delete']({ id })
  }
  return { ids }
}

const commands: Record<string, PluginCommand> = {}
for (const [action, spec] of Object.entries(EMAIL_COMMANDS)) {
  const policy = AGENT_COMMAND_POLICY[action]
  commands[`email.${action}`] = {
    summary: spec.summary,
    args: policy?.args ?? {},
    // 插件命令默认不向助手开放；邮件文本由资源适配器按需读取。
    expose: policy?.expose ?? { agent: false },
    run: async (input, ctx) => {
      let raw = input
      if (action === 'drafts.compose') {
        raw = await composeWithAttachments(input, ctx)
        raw = await composeWithInlineImages(raw, ctx)
      } else if (action === 'contacts.search') {
        raw = contactsSearchInputOf(input)
      } else if (action === 'mail.markFlagged') {
        raw = markFlaggedInputOf(input)
      } else if (action === 'mail.delete') {
        raw = deleteInputOf(input)
      } else if (action === 'drafts.delete') {
        // 页面动作只删单条；助手批量删除在命令层拆开并统一校验。
        return deleteLocalDrafts(input)
      }
      return requireRuntime().api[action as EmailAction](raw)
    },
  }
}

// 助手读附件：不写 expose.agent，走 default——首次执行弹授权卡，
// 用户可选仅本次、本会话或始终允许。不能并入页面动作循环，否则会
// 落进 `{ agent: false }`。
commands['email.attachment.fetch'] = {
  summary: '下载邮件附件到附件下载目录并返回可读取的文件引用',
  args: { part: { type: 'string' } },
  expose: {},
  run: async (input, ctx) => {
    const ref = String(input.ref ?? '').trim()
    if (!ref) throw new Error('缺少邮件引用')
    const part =
      input['part'] === undefined || input['part'] === null
        ? undefined
        : String(input['part']).trim()
    return requireRuntime().transport.fetchAttachments(
      ref,
      part || undefined,
      ctx,
    )
  },
}

// 助手定位附件：只读本地索引、正文缓存与已保存文件，不触发 IMAP 或
// 服务商请求，因此不需要授权卡。助手先 locate 再决定是否 fetch，可以
// 避免为已经下载过的附件再弹一次授权。
commands['email.attachment.locate'] = {
  summary: '检查邮件附件的本地可读副本并返回文件引用（只读，不下载）',
  args: {},
  expose: { agent: true },
  run: async (input) => {
    const ref = String(input.ref ?? '').trim()
    if (!ref) throw new Error('缺少邮件引用')
    return requireRuntime().transport.locateAttachments(ref)
  },
}

// 助手按保存路径反查来源邮件：读取本地文件计算实际内容 SHA-256，与本地
// 资源台账和已发送副本记录联合匹配；只读文件与台账、不联网、不写盘，
// 因此不需要授权卡。返回来源邮件 ref 后由助手按需用 open 打开详情页。
commands['email.saved.locate'] = {
  summary: '按本地保存路径与内容哈希反查来源邮件（只读，不访问网络）',
  args: { path: { type: 'string', required: true } },
  expose: { agent: true },
  run: async (input) => {
    const path = String(input['path'] ?? '').trim()
    if (!path) throw new Error('缺少本地文件路径')
    return requireRuntime().transport.locateSavedFile(path)
  },
}

// 页面「下载」普通附件：落点与助手 fetch 一致，但不套用助手的单次
// 大小预算。只服务插件页面，不对助手开放。
commands['email.attachment.download'] = {
  summary: '下载单个邮件附件到附件下载目录并返回文件引用',
  args: { part: { type: 'string' } },
  expose: { agent: false },
  run: async (input, ctx) => {
    const ref = String(input.ref ?? '').trim()
    if (!ref) throw new Error('缺少邮件引用')
    const part = String(input['part'] ?? '').trim()
    if (!part) throw new Error('缺少附件标识')
    return requireRuntime().transport.downloadAttachmentTo(ref, part, ctx)
  },
}

// 超大附件同样走 default 授权：助手首次调用弹卡；插件页面点击下载
// 由用户操作直接触发，不额外弹卡。
commands['email.attachment.fetchLarge'] = {
  summary: '下载邮件正文中的超大附件并返回可读取的文件引用',
  args: { index: { type: 'string' } },
  expose: {},
  run: async (input, ctx) => {
    const ref = String(input.ref ?? '').trim()
    if (!ref) throw new Error('缺少邮件引用')
    const index = Number(input['index'])
    if (!Number.isInteger(index) || index < 0) {
      throw new Error('超大附件序号不正确')
    }
    return requireRuntime().transport.fetchLargeAttachment(ref, index, ctx)
  },
}

export const workstudio = definePlugin({
  resources: {
    mail: createEmailAdapter(() => requireRuntime().transport),
  },
  commands,
  resourceGroups: [createEmailResourceGroup(() => requireRuntime().engine)],
  events: true,
  lifecycle: {
    activate: (scope) => activateEmailRuntime(scope),
    deactivate: () => deactivateEmailRuntime(),
  },
})
