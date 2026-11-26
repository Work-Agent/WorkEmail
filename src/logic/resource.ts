// ─── mail 资源适配器 ────────────────────────────────────────────────
//
// 适配器在插件登记时创建一次，内部实现随激活期运行时更替；停用期间
// 调用会得到「尚未激活」，而不是旧实例的残留数据。

import type {
  Entry,
  Item,
  ListOptions,
  ReadOptions,
  ResourceAdapter,
  ResourceRoot,
} from '@work-studio/sdk'
import type { EmailTransport } from './transport'

export function createEmailAdapter(
  transportOf: () => EmailTransport,
): ResourceAdapter {
  const of = (): EmailTransport => transportOf()
  return {
    describe: (): ResourceRoot => of().describe(),
    ls: (ref: string, options?: ListOptions): Promise<Entry[]> =>
      of().ls(ref, options),
    find: (ref: string, query: string): Promise<Entry[]> =>
      of().find(ref, query),
    read: (ref: string, options?: ReadOptions): Promise<Item[]> =>
      of().read(ref, options),
    grep: (ref: string, query: string): Promise<Item[]> =>
      of().grep(ref, query),
  }
}
