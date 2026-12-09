---
name: email
description: 读取工作区邮箱、新建本地草稿、读取附件、删除邮件。读邮件用 ls / read / grep 的 email:// 资源；附件元数据随邮件返回，未保存的附件用 email.attachment.fetch 下载后再 read（首次执行需要用户授权）；写草稿用 email.drafts.compose；删除用 email.mail.delete（每次执行都需要用户确认）。不能发送、移动或修改账号。
---

## 能做什么

| 能力 | 入口 |
| --- | --- |
| 列出账号、文件夹、邮件 | `ls email://`、`ls email://<account>`、`ls email://<account>/<folder>` |
| 搜索邮件 | `grep email://<account>/<folder> <关键词>`；范围由 ref 决定，根为全部账号 |
| 读取单封邮件 | `read email://<account>/<folder>/<uid>`，返回纯文本、附件元数据与已保存附件的 `file://` 引用 |
| 读取附件 | 先 `read` 邮件；无 `ref` 的附件用 `ws email/email attachment.fetch <邮件ref> --part <part>` 下载，再 `read` 返回的 `ref` |
| 新建本地草稿 | `ws email/email drafts.compose email:// ...`；附件用 `--attachments` |
| 删除邮件 | `ws email/email mail.delete email:// --refs "<邮件引用>"`；每次都要用户确认 |

邮件插件只有 `email.drafts.compose`、`email.attachment.fetch` 与 `email.mail.delete` 三条命令向助手开放。发送、标记、移动、账号设置等命令对助手不可见，也不要猜测地址去调用。`email.attachment.fetch` 首次执行会弹授权卡，用户可选仅本次、本会话或始终允许；删除命令每次执行都会弹卡，批准后才真正执行，并且不会留下常驻授权。

## 新建草稿

先用 `ls email://` 拿到账号 id，再调用：

```text
ws email/email drafts.compose email:// --account <account> --to "a@example.com, b@example.com" --subject "标题" --body "正文"

ws email/email drafts.compose email:// --account <account> --to "a@example.com" --subject "周报" --body "见附件" --attachments "file:///workspace/report.pdf,file:///workspace/data.csv"
```

| 参数 | 说明 |
| --- | --- |
| `--account` | 账号 id、`email://<account>` 或邮箱地址 |
| `--to` / `--cc` / `--bcc` | 逗号分隔，支持 `称呼 <地址>` |
| `--subject` | 主题 |
| `--body` | 纯文本正文；`--text` 同义；富文本用 `--html` |
| `--attachments` | 工作区文件地址，逗号或换行分隔；最多 20 个，单文件 ≤25 MB，合计 ≤40 MB |

第 4 个位置参数（ref）固定为 `email://`。附件只接受工作区内已存在的文件（`file://` 地址）；不确定路径时先用工作区 ls 查看。附件会复制进插件临时目录，原文件不会被修改。草稿只保存在本机草稿箱，不会发送；用户要在邮件页面打开检查后手动发送。助手不能修改已有草稿；这里创建的本地草稿不出现在 `email://` 资源中，助手也无法删除，需要用户在邮件页处理。服务器上的草稿文件夹（如 `草稿` / `Drafts`）里已同步的邮件属于普通邮件资源，可以用 `mail.delete` 删除。

## 读附件

用户要求读邮件内容且邮件有附件时，逐个处理附件，不要只读正文。`read` 邮件的 `attachments` 里：

- `inline: true` 是正文内嵌图，已随正文展示，不单独读取或下载。
- 有 `ref`：本地已有可读副本，直接 `read` 这个 `ref`。
- 没有 `ref`：先下载，再读取返回的 `ref`。

```text
ws email/email attachment.fetch email://<account>/<folder>/<uid> --part 3
```

| 参数 | 说明 |
| --- | --- |
| 第 4 个位置参数 | 邮件引用，与 `read` 邮件时相同 |
| `--part` | 附件的 `part`；不传时处理该邮件所有未保存的附件 |

返回 `attachments` 数组，每条包含 `name`、`part`、`size`、`contentType`，以及 `ref` 或 `error`。有 `error` 的条目表示下载失败，明确告诉用户哪个附件没有读到及原因；其他成功的条目继续读取。

- `docx` / `pptx` 的 `read` 直接返回内容；`pdf` / `xlsx` 的 `read` 只返回元数据，需要再调用 `pdf.read` / `xlsx.read`。
- 下载位置由用户在邮箱设置里指定，未指定时是当前工作区的 `emailAttachment` 目录。不要自行拼接或猜测路径，只用返回的 `ref`。
- 回复用户时只提文件名，不要复述完整本地路径。
- 授权卡被拒绝时，告知附件未读取，不要猜测或编造附件内容。
- 单附件 ≤25 MB，单次合计 ≤40 MB，单次最多 20 个；附件多时按 `part` 逐个下载。

## 删除邮件

删除是破坏性操作：先 `ls` / `read` 确认目标邮件，把准确的 `email://<account>/<folder>/<uid>` 传给 `--refs`。`<folder>` 可以是任意已同步文件夹，不限于 `INBOX`；一次批量只能属于同一账号。一次最多 20 封，多个引用用逗号分隔：

```text
ws email/email mail.delete email:// --refs "email://acc/INBOX/12,email://acc/INBOX/18"

ws email/email mail.delete email:// --refs "email://acc/Archive/42" --permanent true
```

| 参数 | 说明 |
| --- | --- |
| `--refs` | 邮件引用，逗号或换行分隔；一次最多 20 封 |
| `--permanent` | 缺省为软删（移入回收站）；仅当用户明确要求永久删除时传 `true` |

无论参数如何，宿主都会先弹授权卡，用户拒绝时命令不会执行。不要在用户未明确要求时调用删除。草稿文件夹（如 `草稿` / `Drafts`）里已同步的邮件可以用同一命令删除：默认软删（移到已删除邮件），只有用户明确要求永久删除时才传 `--permanent true`；`drafts.compose` 创建的本地草稿不在 `email://` 资源里，助手无法删除。

## 边界

- 读邮件返回纯文本、附件元数据（名称/大小/类型）与已保存附件的 `file://` 引用；不要索取 HTML、原始 `.eml`、数据库或数据库路径。
- 密码、授权码与令牌不会暴露，也不要尝试读取。
- 远程图片不会自动加载；附件不会自动下载，只有显式调用 `email.attachment.fetch` 并经用户授权后才下载（已保存且可读的附件直接给引用，不重复下载）。
- 不能添加工作区以外的文件，也不能发送或移动邮件。
- 删除前必须让用户确认目标；即使授权卡已批准，也不要扩大删除范围。
