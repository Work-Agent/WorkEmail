---
name: email
description: 读取和搜索工作区邮件与附件（正文、内嵌图、远程图、超大附件），写邮件/发邮件/新建邮件时保存为本地草稿，写邮件前可按姓名/邮箱查询联系人邮箱地址，回复邮件时打开带引用的回复浮窗，给邮件加星标/取消星标，读取/删除本地草稿，按保存路径反查来源邮件，删除邮件。任何时候都不能直接发送、移动邮件或修改账号。
---

# 邮件插件操作指南

命令格式：`ws email/email <动作> <ref> [--参数 值]`。

- **每次调用第一个参数必须是 `ws`**（例如 `["ws", "email/email", "contacts.search", "email://", "--text", "张三"]`）；漏掉开头的 `ws` 会被引擎以「命令格式」拒绝。遇到「命令格式」报错先检查首项是否为 `ws`，不必查 `ws --help`。
- `<ref>` 位置参数每次都必须有；不需要具体资源时传 `email://`（联系人搜索可直接把搜索词放在这里）。

助手只开放以下 10 条插件命令：

- **写邮件与回复**：用户说「写邮件 / 新建邮件 / 起草一封邮件」时用 `email.drafts.compose` 保存为本地草稿（可正常写邮件，只是不直接发送）；用户明确回复某封已有邮件时用 `email.drafts.reply`（打开原邮件详情页，弹出带引用的回复浮窗并预填内容）。两者都由用户确认后自行发送，不要回答没有写邮件能力。
- **联系人**：`email.contacts.search` 按姓名或邮箱查询联系人邮箱地址，只读、免授权；写邮件前只有姓名/称呼时可用。
- **星标**：`email.mail.markFlagged` 给邮件加星标或取消星标，不改动其他内容，免授权。
- **附件**：`email.attachment.locate`、`email.saved.locate` 只读、免授权；`email.attachment.fetch`、`email.attachment.fetchLarge` 下载附件，首次弹授权卡（可选仅本次 / 本会话 / 始终允许）。
- **删除**：`email.mail.delete`、`email.drafts.delete` 每次执行都弹授权卡，用户批准后才执行，不会留下常驻授权。

其余命令（直接发送、标记已读/未读、移动、联系人管理、账号设置等）对助手不可见，不要猜测调用。

## 读取与搜索邮件

邮件引用格式为 `email://<account>/<folder>/<uid>`。先用 `ls email://` 查账号（「本地草稿」不是账号），用 `ls email://<account>/<folder>` 列邮件；`grep email://<account>/<folder> <关键词>` 搜索该范围，根 `email://` 搜索全部账号。`email://drafts` 不支持 `grep`。

`read email://<account>/<folder>/<uid>` 返回单封邮件：

- **分页**：正文在 `items[0].text`，每页最多 4000 字。有 `nextOffset` 时再次 `read` 同一 `ref`，把 `offset` 设为 `nextOffset`，直到读完。用户要求读完整封邮件时必须读到末尾；只问具体问题时读第一页即可。
- **图片**：正文中的 `[[图片 N]]` 是占位，对应随结果返回的图片条目（`title` 为 `图片 N`，图像随结果返回）；`items[0].images` 列出本页所有占位：`status: "attached"` 表示已返回；`"unavailable"` 带 `reason`（超过 5 MB、单封 20 MB 总量、类型不支持、服务器缺失或加载失败等），要如实告诉用户哪张图没读到，不要臆测画面。
- **内嵌图**：默认随正文返回，无需 `attachment.fetch`；只有用户明确要求保存某张内嵌图到本地时才下载。
- **远程图**：助手 `read` 时会自动经安全代理加载可见的 `http/https` 远程图，并写入本地缓存（与详情页共用）；1×1 或隐藏追踪像素会过滤掉，不占位也不发起请求。每页最多 6 张、单张 ≤5 MB、单封合计 ≤20 MB。加载远程图会访问发件人指定的外链，用户询问隐私影响时可如实说明。
- **打开详情页**：用户让读 1–2 封或明显想查看内容时，可以顺手 `open <邮件ref>` 对照；批量读取（3 封以上）、搜索或总结时不要逐封打开。一次最多打开 5 封，需要更多时先说明会拖慢界面，请用户缩小范围或分批确认。

## 给邮件加星标或取消星标

用户说「给这封邮件加星标 / 标星 / 标记一下 / 取消星标」时，用 `mail.markFlagged`；先用 `ls` / `read` 确认目标邮件引用。列表和读取结果里的 `flagged`（或 `flags` 里的 `\Flagged`）表示当前是否已加星标。

```text
ws email/email mail.markFlagged <邮件ref>

ws email/email mail.markFlagged <邮件ref> --flagged false

ws email/email mail.markFlagged email:// --refs "email://acc/INBOX/12,email://acc/INBOX/18" --flagged false
```

| 参数 | 说明 |
| --- | --- |
| `<邮件ref>` | 第 4 个位置参数，单封邮件引用 `email://<account>/<folder>/<uid>`；批量时传 `email://` |
| `--refs` | 批量目标，逗号或换行分隔，一次最多 20 封；传入时以它为准 |
| `--flagged` | 缺省 `true` 加星标；`false` 取消星标 |

只改邮件的星标（IMAP `\Flagged`），不移动、删除或发送邮件，不弹授权卡；成功返回 `{ updated }`。取消星标传 `--flagged false`，不要用删除邮件代替。

## 处理附件

`read` 邮件会返回 `attachments`（普通附件与 `inline: true` 内嵌图的元数据）；有未保存的普通附件时还会带 `pendingAttachments`（尚无本地可读副本的普通附件数）；有超大附件时还会返回 `largeAttachments` 与 `pendingLargeAttachments`。

**处理原则**：用户要求整理、总结或回答邮件内容且邮件有附件时，必须逐个处理所有非 `inline` 的普通附件与超大附件，不能只读正文；只问主题、发件人、时间等元数据时可以跳过。批量任务先逐封扫一遍 `attachments` / `largeAttachments` 列出待办清单，再逐封下载并立刻 `read`，避免遗漏。回答前自检：每个普通附件和超大附件是否都已读取？下载失败、超限或用户拒绝授权的，必须写明是哪封邮件的哪个附件及原因，不能默默跳过。

### 普通附件与内嵌图

```text
ws email/email attachment.locate <邮件ref>
ws email/email attachment.fetch <邮件ref> --part <part>
```

1. 查看 `attachments[]`：
   - `inline: true` 是正文内嵌图，默认已随正文图片条目返回；只有用户明确要求把某张内嵌图保存到本地时，才用 `attachment.fetch --part <part>` 下载。
   - 有 `ref`：本地已有可读副本，直接 `read`。
   - 无 `ref`，或上下文可能过期（会话恢复、文件可能被移动或删除）时：先调用 `attachment.locate`。它只查本地索引、正文缓存与已保存文件，不下载、不联网、免授权；`attachments[]` 每项带 `saved`，`saved: true` 时有 `ref` 可直接 `read`；`pendingAttachments` 是没有可读副本的普通附件数。先 `locate` 可以避免为已有副本的附件重复弹授权卡。
2. 仍无 `ref` 才下载：不传 `--part` 时处理该邮件全部普通附件（最多 20 个）；传 `--part` 时只处理该附件（也支持 `inline: true` 的内嵌图）。推荐指定 `--part` 逐个处理；超过 20 个附件时必须逐个指定。
3. 返回 `attachments[]`，每条包含 `name`、`part`、`size`、`contentType`，以及 `ref` 或 `error`。有 `error` 的条目要明确告诉用户哪个附件没有读到及原因；成功的条目继续读取。
4. **下载不等于读取**：`attachment.fetch` 成功后还要 `read` 返回的 `ref` 才算处理完。`docx` / `pptx` 的 `read` 直接返回内容；`pdf` / `xlsx` 的 `read` 只返回元数据，需要再调用 `pdf.read` / `xlsx.read`。
5. 限制：单附件 ≤25 MB，单次合计 ≤40 MB，单次最多 20 个；已有本地副本直接复用，不重复下载。下载位置由用户在邮箱设置中指定，未指定时写入当前工作区 `emailAttachment`；不要自行拼接或猜测路径，只用返回的 `ref`。回复用户时只提文件名，不要复述完整本地路径。授权卡被拒绝时告知附件未读取，不要猜测或编造附件内容。

### 超大附件

超大附件（目前来自阿里企业邮）不在 `attachments` 里，而由 `read` 返回在 `largeAttachments` 中：

```text
ws email/email attachment.locate <邮件ref>
ws email/email attachment.fetchLarge <邮件ref> --index <序号>
```

- 每项有 `index`（从 0 开始）、`name`、`sizeLabel`（正文展示大小）；已保存且文件可读时还有 `size` 与 `ref`，直接用 `ref` `read`。`pendingLargeAttachments` 是还没有可读本地副本的条目数。
- 不确定是否下载过时，先调用 `attachment.locate` 看 `largeAttachments[]` 每项的 `saved`：`saved: true` 直接用 `ref` `read`；`saved: false` 才调用 `attachment.fetchLarge --index <序号>`。返回 `attachments[]`，每条包含 `index`、`name`、`size`、`contentType` 与 `ref`，再按普通附件规则 `read`。
- 下载位置与普通附件相同；下载由助手授权触发，不自动预取。下载地址是临时凭证，不要向用户转述或自行拼接。
- 链接会过期，但已保存的本地副本不受影响；`fetchLarge` 会先查保存记录，命中时不访问网络。链接真正过期且没有本地副本时，如实告诉用户「链接可能已过期，需要在邮件页面用系统浏览器下载」，不要反复重试。
- 单个超大附件上限 100 MB；超过时不下载，让用户自行在网页端下载。

## 回复邮件

用户明确要求回复某封邮件时，**使用 `drafts.reply`，不要用 `drafts.compose` 另写一封没有引用和回复头的邮件**。先按读取规则读原邮件确认上下文；用户没有说明回复内容时先问清楚，再传入生成的回复正文：

```text
ws email/email drafts.reply <邮件ref> --body "收到，我下午处理。"

ws email/email drafts.reply <邮件ref> --mode replyAll --body "谢谢，已同步。"

ws email/email drafts.reply <邮件ref> --html '<p>已确认，<strong>按计划进行</strong>。</p>'
```

| 参数 | 说明 |
| --- | --- |
| `<邮件ref>` | 第 4 个位置参数，原邮件引用 `email://<account>/<folder>/<uid>`；不能传 `email://` 或草稿引用 |
| `--mode` | `reply`（默认，单封回复）或 `replyAll`（全部回复）；不支持转发 |
| `--body` | 纯文本回复正文；`--text` 同义 |
| `--html` | 富文本回复正文，支持格式同新建草稿；与 `--body` 同时传时按 HTML 显示 |

命令复用详情页「回复 / 全部回复」的流程：自动选择可发信账号，生成收件人、主题、`In-Reply-To`、`References` 和原邮件引用块，并把回复正文填在引用块上方。它会打开原邮件详情页（已打开则激活标签），弹出与界面一致的回复浮窗；用户确认、修改后可手动保存草稿或发送。命令本身不发送，也不提前生成本地草稿；成功返回 `{ ref, mode, opened: true }`。没有可用窗口或没有启用的 SMTP 发信账号时会直接报错，不要声称已打开。该命令不支持附带附件，需要附件时让用户在回复浮窗里手动添加。需要转发时请让用户在详情页点击「转发」。

## 查询联系人邮箱

用户只说了一个人的姓名、称呼，没有给出完整邮箱地址时，先用联系人搜索查邮箱；用户已经给了完整邮箱就不用查，不要猜测或编造地址。

```text
ws email/email contacts.search email:// --text "张三"

ws email/email contacts.search email:// --text "zhang@example.com"

ws email/email contacts.search email:// --text "张三" --account <account> --limit 5
```

| 参数 | 说明 |
| --- | --- |
| `<ref>` | 第 4 个位置参数固定传 `email://`；搜索词不能放在这里（宿主会把非协议值当工作区路径） |
| `--text` | 必填，搜索词，匹配姓名或邮箱（不匹配公司、备注）；不能为空，最多 500 字 |
| `--account` | 可选，只查该账号私有的联系人（同时包含全局联系人）；账号 id 或 `email://<account>`；不传则搜索全局和所有账号的联系人 |
| `--limit` | 可选，返回数量上限，缺省 20，最大 50 |

返回联系人数组，按最近使用时间、使用次数、更新时间排序；每项包含 `name`、`email`、`org`，账号私有联系人还带 `accountId`。选定后把 `email` 或 `称呼 <email>` 传给 `drafts.compose` 的 `--to` / `--cc` / `--bcc`；多个收件人用换行分隔，称呼里的逗号原样保留，不要拆开。

- 结果唯一且匹配时直接使用；有多条匹配（例如同名或相似邮箱）时把候选的称呼、邮箱、公司列给用户确认，不要擅选。
- 返回 `[]` 表示联系人库没有匹配。先换更短的关键字（例如只留姓氏）或邮箱片段再搜一次，不要连续尝试多种拼音拼法；仍无结果时可按下面用历史邮件兜底，同时如实告诉用户联系人库未查到。
- **历史邮件兜底**：用 `grep email:// <姓名>` 搜历史邮件（需要时再 `read` 相关邮件），从发件人、收件人、抄送或正文引用中确认邮箱地址。只有同一地址在相关往来邮件中反复出现且无其他候选时才能采用；采用时必须在回复里注明「该地址来自往来邮件，联系人库未查到，如需更换请告知」。出现多个候选或无法确认时列给用户选择，不要擅选；完全查不到时请用户提供完整邮箱地址，不要猜测或拼接地址。
- 不要为了找联系人地址去搜工作区文件；联系人库和历史邮件之外没有可信来源。
- 该命令只读本地联系人库，不新增/修改/删除联系人，不访问网络，不弹授权卡；不要尝试调用联系人管理命令。

## 写邮件（新建本地草稿）

用户说写邮件、新建邮件、起草一封邮件，或写一封与原邮件无关的邮件时，用 `drafts.compose` 保存为本地草稿；只有回复已有邮件才用上一节的 `drafts.reply`。助手可以正常写邮件，草稿写完后会自动打开邮箱界面供用户检查并手动发送。先用 `ls email://` 获取账号；收件人只有姓名/称呼、没有完整邮箱时先按上一节用 `contacts.search` 查地址。第 4 个位置参数固定传 `email://`：

```text
ws email/email drafts.compose email:// --account <account> --to "a@example.com\nb@example.com" --subject "标题" --body "正文"

ws email/email drafts.compose email:// --account <account> --to "Doe, John <john@example.com>" --subject "标题" --body "正文"

ws email/email drafts.compose email:// --account <account> --to "a@example.com" --subject "周报" --body "见附件" --attachments "file:///workspace/report.pdf,file:///workspace/data.csv"

ws email/email drafts.compose email:// --account <account> --to "a@example.com" --subject "结果" \
  --html '<p>结果如下：</p><p><img src="inline:1" alt="趋势图"></p>' \
  --inlineImages "file:///workspace/chart.png"
```

| 参数 | 说明 |
| --- | --- |
| `--account` | 必填；账号 id、`email://<account>` 或邮箱地址 |
| `--to` / `--cc` / `--bcc` | 多个地址用换行分隔（argv 字符串里可写实际换行或 `\n`），不要用逗号/分号分隔；支持 `称呼 <地址>`，称呼里的逗号原样保留 |
| `--subject` | 主题 |
| `--body` | 纯文本正文；`--text` 同义；富文本用 `--html` |
| `--html` | 完整 HTML 正文，支持格式见下表；与 `--body` 同时传时页面按 HTML 显示 |
| `--inlineImages` | 正文内嵌图片，工作区文件地址，逗号或换行分隔；单张 ≤5 MB、合计 ≤20 MB，仅 PNG/JPEG/GIF/WebP |
| `--attachments` | 普通附件，工作区文件地址，逗号或换行分隔；最多 20 个，单文件 ≤25 MB，合计 ≤40 MB |

附件和正文图片只接受工作区内已存在的文件（`file://` 地址）；不确定路径时先用工作区 `ls` 查看。文件会复制进插件临时目录，原文件不会被修改。命令返回草稿记录，`id` 对应 `email://drafts/<id>`。草稿只保存在本机草稿箱，不会发送；命令会自动打开邮箱主界面并载入这封草稿供检查，如果窗口没有弹出（或用户没看到草稿），告知用户在邮箱页面的草稿箱里打开检查。助手不能修改已有草稿；需要调整内容时新建一封，让用户自行取舍。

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
| 正文内嵌图片 | `<img src="inline:N" alt="说明">`，N 从 1 开始对应 `inlineImages` 的顺序 |

邮件客户端对外部 CSS 和 `class` 支持很差，格式一律用语义标签或内联 `style`，不要写 `<style>`、`class` 或依赖外部样式表。图片分两种：要让收件人直接在正文里看到，用 `--inlineImages` + 占位符；只是随邮件附带文件，用 `--attachments`。不要用远程图片 URL 作为正文图片（收件端常拦截，也有隐私问题）。

## 本地草稿列表、读取与删除

本地草稿箱汇总全部账号，没有账号层级，路径固定为 `email://drafts`：

```text
ls email://                     # 账号目录 + 「本地草稿」
ls email://drafts               # 全部账号的草稿列表（主题、引用、更新时间）
read email://drafts/<id>        # 主题、收/抄/密送、正文纯文本、内嵌图、附件
ws email/email drafts.delete email:// --refs "email://drafts/<id1>,email://drafts/<id2>"
```

- `read` 草稿与邮件一样分页：有 `nextOffset` 时把 `offset` 传回去继续读，直到没有 `nextOffset`；用户要求看完整草稿时必须读到末尾。
- `attachments` 里的 `ref` 是本地文件的 `file://` 引用，可直接 `read`；没有 `ref` 表示原文件已不存在，要如实告知用户。
- 正文内嵌图随结果作为图片条目返回；`images` 里的 `status` 说明每张图是否可用，`unavailable` 时带 `reason`。
- 草稿列表一次最多 100 条；`email://drafts` 不支持 `grep`。
- 本地草稿没有详情页，不要 `open` 草稿；查看内容一律用 `read`。只能读取草稿，不能修改原草稿。
- `drafts.delete` 只接受 `email://drafts/<id>`，逗号或换行分隔，一次最多 20 条；不能传账号或邮件引用。删除前先用 `ls` / `read` 确认目标；每次执行都会弹授权卡，用户拒绝时不会删除。不要用 `mail.delete` 删除本地草稿，也不要把本地草稿和草稿文件夹（如 `草稿` / `Drafts`）里已同步的服务器草稿邮件混淆。

## 按保存路径反查来源邮件

用户在邮件详情页另存内嵌图、远程图、普通附件或超大附件时，插件会把保存路径、保存时间与文件内容 SHA-256 记入本地资源台账；用户发送邮件时，外发附件与内嵌图的 SHA-256 也会记录到已发送副本（没有本地保存路径）。用户问「这张图片/文件出自哪封邮件」并给出本地路径（绝对路径或 `file://` 地址；路径含中文或空格时加引号）时，调用：

```text
ws email/email saved.locate email:// --path "/Users/me/Downloads/图片.png"
```

返回 `{ path, contentHash, matches[] }`：

- `contentHash`：查询时读取本地文件实际内容计算出的 SHA-256；文件不存在、不是普通文件或不可读时为 `null`。
- `matches[]` 按 `path+hash`、`hash`、`path` 优先级排序，同级按 `savedAt` 倒序。每项包含 `kind`（`inline` 正文内嵌图 / `remote` 正文远程图 / `attachment` 普通附件 / `large` 超大附件）、`name`、`contentType`、`size`、`savedAt`、`match`（`path+hash` 路径与哈希都命中 / `hash` 仅哈希命中 / `path` 文件不可读时按路径兜底）、`verified`（哈希已校验为 `true`，仅路径兜底为 `false`）、`savedPath`（保存时记录的路径，已发送副本可能缺省）、`contentSha256`（旧数据可能缺省）、`email`（来源邮件的 `ref`、`subject`、`from`、`date`；来源在回收站时带 `deleted: true`）。
- 匹配规则：文件可读时按路径和实际内容哈希联合匹配——两者都命中为 `path+hash`，仅哈希命中为 `hash`（文件被移动/重命名、多封邮件保存了相同内容，或匹配到已发送副本）；路径命中但哈希不一致或旧记录缺少哈希会被丢弃；同一路径记录与另一条哈希命中冲突时，以后者为准。文件不可读时无法计算哈希，允许按保存路径兜底（`match: "path"`、`verified: false`），要如实告诉用户内容未校验。
- 同一路径被先后覆盖或同内容出现在多封邮件时可能有多条：先说明最匹配（已校验优先）的一条，再补充其他来源；用户没问历史来源时简短带过。
- 找到来源后，用一句话告诉用户来源邮件的主题、发件人与时间（必要时说明文件类型/名称、是否已校验内容），并按少量阅读规则 `open <email.ref>` 打开详情页；`deleted: true` 时提醒来源邮件在回收站、可能无法直接打开，不要假装已打开。`matches` 为空时如实说明本地没有与该路径/内容匹配的保存记录（可能不是通过邮件插件保存、旧版本保存或路径与内容不一致），请用户确认准确路径，不要猜测来源。

本地草稿不参与内容哈希记录与反查；服务器上已发送、已同步的邮件副本可以按内容哈希命中。该命令只读本地文件与台账，会读取文件内容计算哈希但不会修改文件，不访问网络、不弹授权卡；返回也不包含数据库、缓存或远程图片地址。

## 删除邮件

删除是破坏性操作：先 `ls` / `read` 确认目标，再把准确的 `email://<account>/<folder>/<uid>` 传给 `--refs`。`<folder>` 可以是任意已同步文件夹，不限于 `INBOX`；一次批量只能属于同一账号，多个引用用逗号或换行分隔，最多 20 封：

```text
ws email/email mail.delete email:// --refs "email://acc/INBOX/12,email://acc/INBOX/18"

ws email/email mail.delete email:// --refs "email://acc/Archive/42" --permanent true
```

| 参数 | 说明 |
| --- | --- |
| `--refs` | 邮件引用，逗号或换行分隔；一次最多 20 封，同账号 |
| `--permanent` | 仅当用户明确要求永久删除时传 `true`；缺省软删（移入回收站） |

- 无论参数如何，宿主都会先弹授权卡；每次执行都需要用户确认，用户拒绝时不执行。不要在用户未明确要求时调用删除；即使授权卡已批准，也不要扩大删除范围。
- 已在回收站中的邮件执行删除即永久删除（传不传 `--permanent` 都一样）；其他文件夹默认软删移入回收站，只有用户明确要求永久删除时才传 `--permanent true`。
- 草稿文件夹（如 `草稿` / `Drafts`）里已同步的邮件属于普通邮件资源，可用 `mail.delete`，默认软删，只有用户明确要求永久删除时才传 `--permanent true`。`drafts.compose` 创建的本地草稿不在账号的邮件树中，不能用 `mail.delete`，改用 `drafts.delete`。

## 边界

- 读邮件与本地草稿只返回本页正文、图片（内嵌图与可见远程图片条目）、附件元数据（名称/大小/类型）与可读附件的 `file://` 引用；不要索取 HTML、原始 `.eml`、数据库或数据库路径。
- 不能添加工作区以外的文件；不能直接发送或移动邮件（写邮件请用 `drafts.compose` 保存本地草稿并打开界面供用户确认发送）。
- 详情页里的远程图片默认显示占位、点击才加载；附件与超大附件不会自动下载，只有显式调用 `email.attachment.fetch` / `email.attachment.fetchLarge` 并经用户授权后才下载。
- 密码、授权码与令牌不会暴露，也不要尝试读取。
