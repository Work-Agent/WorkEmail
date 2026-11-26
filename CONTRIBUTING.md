# 贡献指南

感谢参与改进 WorkStudio 邮件插件。本文说明开发环境、提交前检查和代码约定。

## 开发环境

- Node.js 22 或更高
- pnpm 10.18 或更高
- WorkStudio 宿主（联调插件页面与宿主命令时需要）

```bash
pnpm install
pnpm verify
```

## 工作流

1. 创建分支，不要在默认分支上直接提交
2. 修改代码并补充测试
3. 提交前运行 `pnpm verify`，必须通过
4. 提交 PR，说明动机、实现方式与验证过程

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm build` | 构建插件入口、`sqlite-worker` 与页面 |
| `pnpm typecheck` | TypeScript 类型检查 |
| `pnpm test` | 运行单元测试 |
| `pnpm verify` | typecheck + test + build + 契约校验 |
| `pnpm verify:contract` | 仅校验插件注册契约 |
| `pnpm install:plugins` | 安装到用户插件目录 |
| `pnpm pack:plugins` | 生成插件 zip 与校验和 |

## 代码约定

- TypeScript + ESM，目标运行时为 Node 22
- 插件只能通过 WorkStudio SDK 访问宿主能力，不直接依赖宿主内部模块
- 注释使用简体中文
- 安全相关路径（HTML 清洗、远程图片、附件、发送）的改动必须在 PR 中显式说明
- 新增运行时依赖前请先讨论，避免引入 copyleft 许可证或体积过大的库

## 测试

- 测试位于 `test/`，使用 Node 内置 test runner
- MIME 解析、编码、清洗等改动应补充对应 fixture 测试
- `pnpm verify:contract` 不连接 IMAP，只校验插件注册契约

## 提交信息

建议使用 `type(scope): 描述` 形式，例如：

```
fix(mime): 修正 GBK 编码附件名解码
feat(compose): 支持插入内联图片
```

## 许可证

提交贡献即表示同意以项目的 [MIT](LICENSE) 许可证授权你的贡献。
