# WorkStudio 邮件插件

WorkStudio 的邮件插件：通过 IMAP 同步邮箱、SMTP 发送邮件，并以宿主插件形式提供资源树、邮件详情、撰写、联系人、草稿与搜索。

## 功能

- IMAP 账号同步，支持 IDLE 增量收信与手动同步
- 邮件列表与只读详情，处理 MIME 结构、字符集与传输编码
- 撰写、回复、转发；TipTap 富文本编辑，支持图片、表格、高亮与对齐
- 附件与内联图片；附件按需下载、预览或另存
- 联系人、草稿（本地草稿箱汇总全部账号）与跨文件夹搜索
- 助手集成：随插件分发助手技能，支持通过 `email://` 读取邮件与本地草稿、按需下载附件，以及新建草稿和删除草稿/邮件（删除每次需用户确认）
- 本地 SQLite 存储（独立 worker 线程），正文按需缓存
- 邮件 HTML 白名单清洗，粘贴内容经 DOMPurify 处理
- 远程图片防护：拦截私网、回环与链路本地地址，点击占位或助手读信时由逻辑层代理加载并缓存（过滤隐藏追踪像素）

## 目录结构

```
src/
  workstudio.ts       插件入口（静态贡献）
  runtime.ts          激活期装配
  logic/              IMAP/SMTP、同步、MIME、存储、发送、页面 API
  logic/mime/         MIME 解析与 HTML 清洗
  logic/store/        SQLite 存储与 worker
  page/               主界面、设置页与邮件详情页（React + Vite）
skills/email/         助手技能说明（随插件分发）
test/                 单元测试与契约测试
scripts/
  install.mjs         安装到 WorkStudio 插件目录
  pack.mjs            生成插件 zip
  verify-contract.mjs 校验插件注册契约
commands.json         命令定义的静态描述（构建生成）
api.json / api.d.ts   插件 API 描述（构建生成）
```

## 环境要求

- Node.js 22 或更高
- pnpm 10.18 或更高
- WorkStudio 宿主（联调插件页面与宿主命令时需要）

## 开发

```bash
pnpm install
pnpm build        # 构建插件入口、sqlite-worker 与页面
pnpm typecheck
pnpm test
pnpm verify       # typecheck + test + build + 契约校验
```

## 安装到 WorkStudio

```bash
pnpm install:plugins        # dev profile（<appData>/WorkStudio Dev/data/plugins/installed/email）
pnpm install:plugins:prod   # 正式 profile（<appData>/WorkStudio/data/plugins/installed/email）
```

WorkStudio 的 `pnpm dev` 使用独立的 `WorkStudio Dev` profile，与安装包分开；本地开发默认装到 dev profile。若启动宿主时用 `--data-dir` 或 `WA_DATA_DIR` 指定了业务数据根，安装时用同样的值：

```bash
node scripts/install.mjs --data-dir <业务数据根>
```

插件以目录形式加载，宿主只读取 `package.json`、`commands.json`、`dist/` 与 `skills/`；源码、测试和 `node_modules` 不进入宿主。安装会覆盖同 id 的已有副本，完成后需重启 WorkStudio 使插件生效。

## 打包

```bash
pnpm pack:plugins      # 生成 release/email-<version>.zip 与 .sha256
```

插件包包含 `package.json`、`commands.json`、`api.json`、`api.d.ts`、`LICENSE`、`THIRD-PARTY-NOTICES.md`、`dist/` 与 `skills/`。分发时请保留这些文件。

## 发布

插件独立发布，不随 WorkStudio 宿主内置。推送与 `package.json` 版本一致的 tag（如 `v0.3.0`）会触发 [release.yml](.github/workflows/release.yml)：

1. 预检 `@work-studio/sdk` 使用 npm 版本（不能是本地 `file:` 依赖）
2. 校验 tag 与 `package.json` 版本一致
3. `pnpm verify` → `pnpm pack:plugins` → 校验 zip 内容
4. 发布 GitHub Release，上传 `email-<version>.zip` 与 `.sha256`
5. 生成 PluginRegistry 条目并作为 artifact `plugin-registry-entry` 上传

首次上架：把 artifact 中的 `plugins/email.json` 提交到 [Work-Agent/PluginRegistry](https://github.com/Work-Agent/PluginRegistry)，首次需要人工 review；后续版本更新同一文件，条目校验通过后可自动合并。条目里的 `source` 指向 GitHub Release 资产，`sha256` 与 zip 对应。

发布前置条件：公开可审计的仓库、`@work-studio/sdk` 已发布到 npm（当前依赖 0.3.7，包含插件契约类型）。

## 安全

- 邮件 HTML 经白名单清洗后渲染，移除脚本、事件属性与危险协议
- 远程图片拦截私网、回环与链路本地地址，防止请求被引向内部网络；单张 5 MB、单封 20 MB，缓存全局配额 500 MB
- 发送附件时拒绝插件数据目录内的文件与符号链接
- 密码与令牌只以宿主 safeStorage 密文保存；Linux `basic_text` 后端视为不可用
- 漏洞报告方式见 [SECURITY.md](SECURITY.md)

## 贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。参与项目即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 许可证

本项目以 [MIT](LICENSE) 许可证发布，版权归 SimbaLink 所有。分发包需保留 [LICENSE](LICENSE) 与 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；第三方组件及其许可证见后者。

MIT 许可证不授予 "WorkStudio"、SimbaLink 名称与标识的使用权。
