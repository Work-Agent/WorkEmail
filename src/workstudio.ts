// ─── WorkStudio 插件入口 ────────────────────────────────────────────
//
// 顶层只描述贡献，不碰磁盘、网络或全局状态；运行时由宿主在激活时
// 通过 lifecycle 注入。命令键是 `<域>.<动作>`，这里统一包一层，
// 具体实现仍归页面 API（入参校验、错误文案都在那一层）。

import {
  definePlugin,
  type ArgSpec,
  type PluginCommand,
} from '@work-studio/sdk'
import { EMAIL_COMMANDS, type EmailAction } from './logic/page-api'
import { createEmailResourceGroup } from './logic/list'
import { createEmailAdapter } from './logic/resource'
import {
  activateEmailRuntime,
  deactivateEmailRuntime,
  requireRuntime,
} from './runtime'

// 助手只开放「写本地草稿」：发送、删除、移动等命令继续关闭。
// 命令行只能传字符串，因此地址用逗号分隔、正文走 text/html 字段。
const AGENT_COMMAND_ARGS: Record<string, Record<string, ArgSpec>> = {
  'drafts.compose': {
    account: { type: 'string', required: true },
    to: { type: 'string' },
    cc: { type: 'string' },
    bcc: { type: 'string' },
    subject: { type: 'string' },
    // body 是正文主参数；text 保留为同义别名。
    body: { type: 'string' },
    text: { type: 'string' },
    html: { type: 'string' },
  },
}

const commands: Record<string, PluginCommand> = {}
for (const [action, spec] of Object.entries(EMAIL_COMMANDS)) {
  const agentExposed = action in AGENT_COMMAND_ARGS
  commands[`email.${action}`] = {
    summary: spec.summary,
    args: AGENT_COMMAND_ARGS[action] ?? {},
    // 插件命令默认不向助手开放；邮件文本由资源适配器按需读取。
    expose: { agent: agentExposed },
    run: async (input) =>
      requireRuntime().api[action as EmailAction](input),
  }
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
