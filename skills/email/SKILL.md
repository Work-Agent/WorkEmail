---
name: email
description: 读取工作区邮箱、新建/读取/删除本地草稿、读取附件、删除邮件。读邮件与本地草稿用 ls / read 的 email:// 资源（邮件也支持 grep）；正文按页返回，内嵌图随正文直接作为图片返回，附件元数据也随邮件返回；读附件前先用 email.attachment.locate 查本地可读副本（只读、免授权、不下载），没有副本再用 email.attachment.fetch 下载；正文里的超大附件用 email.attachment.fetchLarge 按序号下载后再 read（fetch 与 fetchLarge 首次执行都需要用户授权）；写草稿用 email.drafts.compose；删除邮件用 email.mail.delete、删除本地草稿用 email.drafts.delete（每次执行都需要用户确认）。不能发送、移动或修改账号。
---

## 能做什么

| 能力 | 入口 |
| --- | --- |
| 列出账号、文件夹、邮件 | `ls email://`、`ls email://<account>`、`ls email://<account>/<folder>` |
| 搜索邮件 | `grep email://<account>/<folder> <关键词>`；范围由 ref 决定，根为全部账号 |
| 读取单封邮件 | `read email://<account>/<folder>/<uid>`，返回本页正文、内嵌图与附件元数据；正文超过一页时用 `nextOffset` 继续 |
| 读取附件 | 先 `read` 邮件；有 `ref` 直接 `read`。不确定是否下载过时先 `ws email/email attachment.locate <邮件ref>` 查本地副本（只读、免授权、不下载）；仍无 `ref` 再用 `ws email/email attachment.fetch <邮件ref> --part <part>` 下载，再 `read` 返回的 `ref` |
| 读取超大附件 | 先 `read` 邮件拿到 `largeAttachments[].index`；有 `ref` 直接 `read`，或先 `attachment.locate` 看 `saved`；无 `ref` 才用 `ws email/email attachment.fetchLarge <邮件ref> --index <序号>` 下载 |
| 新建本地草稿 | `ws email/email drafts.compose email:// ...`；附件用 `--attachments` |
| 列出/读取本地草稿 | `ls email://` 里的「本地草稿」目录；`ls email://drafts`、`read email://drafts/<id>` |
| 删除本地草稿 | `ws email/email drafts.delete email:// --refs "<草稿引用>"`；每次都要用户确认 |
| 删除邮件 | `ws email/email mail.delete email:// --refs "<邮件引用>"`；每次都要用户确认 |

邮件插件只有 `email.drafts.compose`、`email.drafts.delete`、`email.attachment.locate`、`email.attachment.fetch`、`email.attachment.fetchLarge` 与 `email.mail.delete` 六条命令向助手开放。发送、标记、移动、账号设置等命令对助手不可见，也不要猜测地址去调用。`email.attachment.locate` 只读本地状态，不下载、不访问网络，不需要授权卡；`email.attachment.fetch` 与 `email.attachment.fetchLarge` 首次执行会弹授权卡，用户可选仅本次、本会话或始终允许；两个删除命令每次执行都会弹卡，批准后才真正执行，并且不会留下常驻授权。

## 新建草稿

先用 `ls email://` 拿到账号 id（列表里的「本地草稿」不是账号，不能传给 `--account`），再调用：

```text
ws email/email drafts.compose email:// --account <account> --to "a@example.com, b@example.com" --subject "标题" --body "正文"

ws email/email drafts.compose email:// --account <account> --to "a@example.com" --subject "周报" --body "见附件" --attachments "file:///workspace/report.pdf,file:///workspace/data.csv"

ws email/email drafts.compose email:// --account <account> --to "a@example.com" --subject "结果" \
  --html '<p>结果如下：</p><p><img src="inline:1" alt="趋势图"></p>' \
  --inlineImages "file:///workspace/chart.png"
```

| 参数 | 说明 |
| --- | --- |
| `--account` | 账号 id、`email://<account>` 或邮箱地址 |
| `--to` / `--cc` / `--bcc` | 逗号分隔，支持 `称呼 <地址>` |
| `--subject` | 主题 |
| `--body` | 纯文本正文；`--text` 同义；富文本用 `--html` |
| `--html` | 完整 HTML 正文，支持格式见下表；与 `--body` 同时传时页面按 HTML 显示 |
| `--inlineImages` | 正文内嵌图片，工作区文件地址，逗号或换行分隔；最多 10 张，单张 ≤1 MB、合计 ≤3 MB，仅 PNG/JPEG/GIF/WebP |
| `--attachments` | 普通附件，工作区文件地址，逗号或换行分隔；最多 20 个，单文件 ≤25 MB，合计 ≤40 MB |

第 4 个位置参数（ref）固定为 `email://`。命令返回的草稿 `id` 对应 `email://drafts/<id>`，需要核对或删除时用这个引用。附件和正文图片只接受工作区内已存在的文件（`file://` 地址）；不确定路径时先用工作区 ls 查看。文件会复制进插件临时目录，原文件不会被修改。草稿只保存在本机草稿箱，不会发送。写完会自动打开邮箱主界面并载入这封草稿供检查；用户确认内容后手动发送。如果窗口没有弹出（或用户没看到草稿），告知用户在邮箱页面的草稿箱里打开检查。助手不能修改已有草稿。本地草稿箱是全部账号汇总，可在 `ls email://drafts` 中看到并用 `read email://drafts/<id>` 读取；需要删除时用 `drafts.delete`（每次都要用户确认）。服务器上的草稿文件夹（如 `草稿` / `Drafts`）里已同步的邮件属于普通邮件资源，可以用 `mail.delete` 删除。

### 正文格式

需要排版时用 `--html`，编辑器会保留下列格式：

| 格式 | 写法 |
| --- | --- |
| 加粗 / 斜体 / 下划线 / 删除线 | `<strong>` / `<em>` / `<u>` / `<s>` |
| 标题 | `<h1>`、`<h2>`、`<h3>` |
| 有序 / 无序列表 | `<ol><li>…</li></ol>` / `<ul><li>…</li></ul>` |
| 链接 | `<a href="https://…">…</a>`；仅支持 http/https/mailto/tel |
| 表格 | `<table><tbody><tr><th>…</th></tr><tr><td>…</td></tr></tbody></table>` |
| 字号 / 颜色 / 背景色 | `<span style="font-size:16px;color:#b91c1c;background-color:#fef3c7">…</span>` |
| 对齐 | `<p style="text-align:center">…</p>` |
| 正文内嵌图片 | `<img src="inline:N" alt="说明">`，N 从 1 开始对应 `--inlineImages` 的顺序 |

邮件客户端对外部 CSS 和 `class` 支持很差，格式一律用语义标签或内联 `style`，不要写 `<style>`、`class` 或依赖外部样式表。图片分两种：要让收件人直接在正文里看到，用 `--inlineImages` + 占位符；只是随邮件附带文件，用 `--attachments`。不要用远程图片 URL 作为正文图片（收件端常拦截，也有隐私问题）。

## 读邮件正文与内嵌图

`read` 单封邮件返回正文条目 `items[0]`，其后可能跟着图片条目（`type: "image"`）。

- 正文 `text` 是当前页，最多 4000 字。还有后续时 `nextOffset` 给出下一页的 `offset`；再次调用 `read`，`ref` 不变，`offset` 传 `nextOffset`，直到没有 `nextOffset`。用户要求读完整封邮件时必须读到末尾；只回答具体问题时可先读第一页。
- 正文里的 `[[图片 N]]` 是内嵌图占位，对应的图片条目 `title` 为 `图片 N`，图像会随结果直接返回。`items[0].images` 列出本页所有占位：`status: "attached"` 表示已随结果返回；`status: "unavailable"` 带 `reason`（超过 5 MB、类型不支持、服务器缺失或加载失败），要如实告诉用户哪张图没读到，不要臆测画面。
- 内嵌图默认不需要 `email.attachment.fetch`；不要因为正文里看不到图就忽略随后的图片条目。只有用户要求把某张内嵌图保存到本地时才下载。
- `[[远程图片未加载]]` 是外链图片，按隐私策略不自动加载；需要时让用户在邮件页面确认后查看。
- 是否打开详情页看场景：用户让你读 1–2 封、或明显想看看某封的内容时，可以顺手 `open email://<account>/<folder>/<uid>`，让人在旁边对照；批量读取（3 封以上）、搜索或总结时不要逐封打开。一次最多打开 5 封，用户要求更多时告知批量打开会明显拖慢界面，请其缩小范围或分批确认。每封详情都是一个独立标签页，打开 10 封以上会开始卡顿。

## 读附件

用户要求整理、总结或回答邮件内容且邮件有附件时，必须逐个处理附件，不要只读正文。只有用户明确只要主题、发件人、时间等元数据时，才可以跳过附件内容。

- **批量任务（多封邮件）**：先逐封扫一遍 `attachments`，列出需要下载的清单，再逐封处理；每封下载完立刻读取，不要全部下载完再回头读，避免遗漏。
- **下载不等于读取**：`attachment.fetch` 成功后还要用 `read`（`pdf` / `xlsx` 再调 `pdf.read` / `xlsx.read`）读出内容，才算处理完这个附件。
- **回答前自检**：目标邮件里的每个非 `inline` 附件是否都已下载并读取？下载失败、超过大小限制或用户拒绝授权的，必须在回答里写明是哪封邮件的哪个附件及原因，不能默默跳过。

`read` 邮件返回 `attachments` 数组；存在未保存的普通附件时还会带 `pendingAttachments`（数量），表示这些附件还没下载。`attachments` 里：

- `inline: true` 是正文内嵌图，默认已随正文的图片条目返回，不需要下载；只有用户明确要求把某张内嵌图保存到本地时，才用 `attachment.fetch --part <part>` 下载（写入附件下载目录或工作区 `emailAttachment`）。
- 有 `ref`：本地已有可读副本，直接 `read` 这个 `ref`。
- 没有 `ref`，或上下文可能过期（会话恢复、文件可能被移动或删除）时：先调用 `email.attachment.locate`。它只查本地索引、正文缓存与已保存文件，不触发下载，也不需要授权：
  - `attachments[]` 每项有 `saved`；`saved: true` 时带 `ref`，直接 `read`。
  - `pendingAttachments` 是没有可读副本的普通附件数；`0` 表示无需下载。
- `locate` 后仍无 `ref` 的附件才下载，再读取返回的 `ref`。

```text
# 不确定是否已下载：先定位（只读，不弹授权卡）
ws email/email attachment.locate email://<account>/<folder>/<uid>

# 本地没有可读副本时才下载
ws email/email attachment.fetch email://<account>/<folder>/<uid> --part 3

# 保存正文里的内嵌图：part 取 attachments 中 inline: true 的条目
ws email/email attachment.fetch email://<account>/<folder>/<uid> --part 4
```

| 参数 | 说明 |
| --- | --- |
| 第 4 个位置参数 | 邮件引用，与 `read` 邮件时相同 |
| `--part` | 附件的 `part`；普通附件与 `inline: true` 的内嵌图都可指定。不传时只处理普通附件 |

返回 `attachments` 数组，每条包含 `name`、`part`、`size`、`contentType`，以及 `ref` 或 `error`。有 `error` 的条目表示下载失败，明确告诉用户哪个附件没有读到及原因；其他成功的条目继续读取。

- `docx` / `pptx` 的 `read` 直接返回内容；`pdf` / `xlsx` 的 `read` 只返回元数据，需要再调用 `pdf.read` / `xlsx.read`。
- 下载位置由用户在邮箱设置里指定，未指定时是当前工作区的 `emailAttachment` 目录。不要自行拼接或猜测路径，只用返回的 `ref`。
- 回复用户时只提文件名，不要复述完整本地路径。
- 授权卡被拒绝时，告知附件未读取，不要猜测或编造附件内容。
- 单附件 ≤25 MB，单次合计 ≤40 MB，单次最多 20 个；附件多时按 `part` 逐个下载。

## 读超大附件

正文里的超大附件（目前来自阿里企业邮）存在服务商网盘，不在 `attachments` 里。`read` 邮件时如果存在，会返回 `largeAttachments`，每条有 `index`、`name` 和 `sizeLabel`（正文展示大小）；已保存且文件可读时还有 `size` 与 `ref`，直接用 `ref` `read`。`pendingLargeAttachments` 是还没有可读本地副本的条目数，`0` 表示无需下载。下载地址是临时凭证，不要向用户转述或自行拼接。

不确定是否下载过时，先用 `email.attachment.locate` 看每个超大附件的 `saved`；`saved: false` 的才下载：

```text
ws email/email attachment.locate email://<account>/<folder>/<uid>
ws email/email attachment.fetchLarge email://<account>/<folder>/<uid> --index 0
```

| 参数 | 说明 |
| --- | --- |
| 第 4 个位置参数 | 邮件引用，与 `read` 邮件时相同 |
| `--index` | `largeAttachments[].index`，从 0 开始；不要自行猜测 |

返回 `attachments` 数组，每条包含 `index`、`name`、`size`、`contentType` 与 `ref`。拿到 `ref` 后用 `read` 读取内容，规则与普通附件相同（`pdf` / `xlsx` 再调对应读取命令）。

- 下载位置与普通附件相同：用户设置的附件下载目录，未设置时是当前工作区 `emailAttachment`。不要拼接或猜测路径。
- 超大附件链接会过期，但已保存的本地副本不受影响；`fetchLarge` 会先查保存记录，命中时不访问网络。链接真正过期且没有本地副本时，如实告诉用户「链接可能已过期，需要在邮件页面用系统浏览器下载」，不要反复重试。
- 单个超大附件读取上限 100 MB；超过时不下载，让用户自行在网页端下载。
- 用户只问主题、发件人等元数据时不需要下载；要求总结或读取内容时必须处理。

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

无论参数如何，宿主都会先弹授权卡，用户拒绝时命令不会执行。不要在用户未明确要求时调用删除。草稿文件夹（如 `草稿` / `Drafts`）里已同步的邮件可以用同一命令删除：默认软删（移到已删除邮件），只有用户明确要求永久删除时才传 `--permanent true`。`drafts.compose` 创建的本地草稿不在账号的邮件树里，不能用 `mail.delete`，要改用下面的 `drafts.delete`。

## 本地草稿

本地草稿箱是全部账号汇总，没有账号层级，路径固定为 `email://drafts`：

```text
ls email://                     # 账号目录 + 「本地草稿」
ls email://drafts               # 全部账号的草稿（主题、引用、更新时间）
read email://drafts/<id>        # 主题、收/抄/密送、正文纯文本、内嵌图、附件
```

- 正文与邮件一样按页返回：有 `nextOffset` 时把 `offset` 传回去继续读，直到没有 `nextOffset`。用户要求看完整草稿时必须读到末尾。
- `attachments` 里的 `ref` 是本地文件的 `file://` 引用，可直接 `read`；没有 `ref` 表示原文件已不存在，要如实告诉用户。
- 正文内嵌图随结果作为图片条目返回；`images` 里的 `status` 说明每张图是否可用，`unavailable` 时带 `reason`。
- `email://drafts` 不支持 `grep`；草稿列表一次最多 100 条。
- 本地草稿没有详情页，不要用 `open` 打开草稿；查看内容一律用 `read`。
- 只能读取草稿内容，不能修改原草稿；需要改内容时新建一封草稿，让用户自行取舍。

删除本地草稿：

```text
ws email/email drafts.delete email:// --refs "email://drafts/<id>"

ws email/email drafts.delete email:// --refs "email://drafts/<id1>,email://drafts/<id2>"
```

| 参数 | 说明 |
| --- | --- |
| `--refs` | 草稿引用，逗号或换行分隔；一次最多 20 条。只能传 `email://drafts/<id>`，不能传账号或邮件引用 |

删除是破坏性操作：先用 `ls` / `read` 确认目标，每次执行都会弹授权卡，用户拒绝时不会删除。不要用 `mail.delete` 删除本地草稿，也不要把本地草稿和已同步的服务器草稿邮件混为一谈。

## 边界

- 读邮件与本地草稿只返回本页正文、内嵌图（图片条目）、附件元数据（名称/大小/类型）与可读附件的 `file://` 引用；不要索取 HTML、原始 `.eml`、数据库或数据库路径。
- 批量读取不等于批量展示：少量（1–2 封）阅读可以跟随打开详情页；一次最多打开 5 封，用户要求更多时先说明会拖慢界面并请其缩小范围或分批确认。
- 密码、授权码与令牌不会暴露，也不要尝试读取。
- 远程图片不会自动加载；附件与超大附件都不会自动下载，只有显式调用 `email.attachment.fetch` / `email.attachment.fetchLarge` 并经用户授权后才下载。已保存且可读的附件直接给引用，不重复下载；不确定时先用免授权的 `email.attachment.locate` 确认，避免为纯本地复用弹授权卡。
- 不能添加工作区以外的文件，也不能发送或移动邮件。
- 删除前必须让用户确认目标；即使授权卡已批准，也不要扩大删除范围。
