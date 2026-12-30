// ─── 侧栏邮件资源树 ─────────────────────────────────────────────────
//
// 每个启用账号是一个树根（账号 · 收件箱），子节点是最近邮件。
// 宿主一次取完整棵树，不做懒加载；新邮件、账号变更与手动同步都会
// 触发侧栏重算，正文同步进度与状态事件不影响列表内容。

import type {
  PluginResourceGroup,
  ResourceGroupDefinition,
  ResourceNode,
} from '@work-studio/sdk'
import { MAX_QUERY_LIMIT } from './store/store'
import type { MailEngine } from './engine'
import { messageRef } from './ref'

export const emailResourceDefinition: ResourceGroupDefinition = {
  id: 'email',
  label: '邮件',
  icon: 'messages',
  order: 20,
  sourceScope: 'workspace',
  section: 'resources',
  itemType: 'document',
  unit: '封',
  fields: [
    { key: 'title', type: 'text' },
    { key: 'subtitle', type: 'text' },
    { key: 'time', type: 'time' },
  ],
  actions: [
    {
      id: 'open',
      label: '打开',
      scope: 'workspace',
      action: 'open',
    },
  ],
  empty: { icon: 'messages', text: '暂无邮件' },
  // 新邮件、账号增删与同步结果都可能改变列表内容或计数。
  deps: [
    { domain: 'email', resource: 'events', event: 'mail:new' },
    { domain: 'email', resource: 'events', event: 'mail:changed' },
  ],
}

/**
 * 资源组 Provider：引擎由闭包按需取当前激活实例，插件停用期间不会
 * 被调用（宿主在 runtime 就绪后才 touch）。
 */
export function createEmailResourceGroup(
  engineOf: () => MailEngine,
): PluginResourceGroup {
  return {
    definition: emailResourceDefinition,
    source: {
      type: 'custom',
      provider: async (): Promise<ResourceNode[]> => {
        const engine = engineOf()
        // 只等账号与存储就绪；首次同步还在后台跑时先返回空树。
        await engine.ready()
        const roots: ResourceNode[] = []
        for (const account of engine.enabledAccounts()) {
          try {
            const [page, folder] = await Promise.all([
              engine.store.listFolder(
                account.id,
                'INBOX',
                undefined,
                MAX_QUERY_LIMIT,
              ),
              engine.store.getFolder(account.id, 'INBOX'),
            ])
            const messages = page.items
            const unread =
              folder?.unreadCount ??
              messages.filter((summary) => summary.unread).length
            // 总数取服务器 STATUS；尚未校准时回退到本地已加载数量。
            const total = Math.max(folder?.totalCount ?? 0, messages.length)
            const children: ResourceNode[] = messages.map((summary) => {
              const badge = summary.unread
                ? '未读'
                : summary.hasAttachment
                  ? '附件'
                  : ''
              const subtitle = summary.from.name || summary.from.addr || ''
              return {
                key: messageRef(account.id, 'INBOX', summary.uid),
                type: 'item',
                title: summary.subject || '(无主题)',
                ...(subtitle ? { subtitle } : {}),
                ...(badge ? { badge } : {}),
                meta: {
                  ref: messageRef(account.id, 'INBOX', summary.uid),
                  account: account.id,
                  folder: 'INBOX',
                  uid: summary.uid,
                  updatedAt: summary.date,
                  unread: summary.unread,
                  hasAttachment: summary.hasAttachment,
                  type: 'email',
                },
                actions: ['open'],
              }
            })
            roots.push({
              key: `account:${account.id}`,
              type: 'dir',
              title: `${account.label || account.email} · 收件箱`,
              subtitle: account.email,
              badge: unread > 0 ? `${unread}/${total}` : `${total} 封`,
              meta: {
                accountId: account.id,
                folder: 'INBOX',
                type: 'email-account',
                // 宿主按 pluginId 把「打开」路由到邮件插件设置页（与插件列表一致）。
                pluginId: 'email',
              },
              // 空收件箱保留账号节点，但不可展开、不可点击打开。
              ...(children.length
                ? { children }
                : { state: { disabled: true } }),
            })
          } catch (error) {
            engine.log(
              `侧栏读取失败（${account.label}）：${
                error instanceof Error ? error.message : String(error)
              }`,
            )
          }
        }
        return roots
      },
    },
  }
}
