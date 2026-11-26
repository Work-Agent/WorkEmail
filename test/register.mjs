// 注册测试期模块解析钩子。
//
// 插件源码按打包器习惯使用无扩展名相对导入；Node 的 ESM 解析要求
// 显式扩展名。钩子只对相对路径补 .ts/.tsx，不改变生产构建行为。

import { register } from 'node:module'

register('./resolve-ts.mjs', import.meta.url)
