// ─── WorkStudio 插件入口 ────────────────────────────────────────────
//
// 顶层只描述贡献，不碰磁盘、网络或全局状态；运行时由宿主在激活时
// 通过 lifecycle 注入。命令键是 `<域>.<动作>`，这里统一包一层，
// 具体实现仍归页面 API（入参校验、错误文案都在那一层）。

import {
  definePlugin,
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

const commands: Record<string, PluginCommand> = {}
for (const [action, spec] of Object.entries(EMAIL_COMMANDS)) {
  commands[`email.${action}`] = {
    summary: spec.summary,
    args: {},
    // 插件命令不向助手开放；邮件文本由资源适配器按需读取。
    expose: { agent: false },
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
