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
  MAX_SEND_ATTACHMENT_BYTES,
  MAX_SEND_ATTACHMENTS,
  MAX_SEND_TOTAL_ATTACHMENT_BYTES,
} from './logic/send'
import { createEmailResourceGroup } from './logic/list'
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

/** 一次删除的助手上限：与宿主授权卡的目标上限一致。 */
const MAX_AGENT_DELETE_REFS = 20

// 助手只开放「写本地草稿」与「删除邮件」：发送、移动、账号修改等继续关闭。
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
  if (typeof value !== 'string') {
    throw new Error('attachments 参数格式不正确')
  }
  const refs = value
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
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

/** 从 file:// 地址取附件显示名；解析失败时退回占位名。 */
function attachmentNameOf(url: string): string {
  try {
    return basename(fileURLToPath(url)).slice(0, 200) || '附件'
  } catch {
    return '附件'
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

const commands: Record<string, PluginCommand> = {}
for (const [action, spec] of Object.entries(EMAIL_COMMANDS)) {
  const policy = AGENT_COMMAND_POLICY[action]
  commands[`email.${action}`] = {
    summary: spec.summary,
    args: policy?.args ?? {},
    // 插件命令默认不向助手开放；邮件文本由资源适配器按需读取。
    expose: policy?.expose ?? { agent: false },
    run: async (input, ctx) => {
      const raw =
        action === 'drafts.compose'
          ? await composeWithAttachments(input, ctx)
          : action === 'mail.delete'
            ? deleteInputOf(input)
            : input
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
