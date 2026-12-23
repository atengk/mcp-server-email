# MCP Server Email

<p align="center">
  <strong>生产级 Email Model Context Protocol (MCP) 服务端 v2.0（17 大核心工具矩阵、Streamable HTTP / 独立会话 SSE / Stdio 多模传输、执行策略护栏、三维附件沙箱与单账户 IMAP 会话复用）</strong>
</p>

<p align="center">
  <a href="https://github.com/atengk/mcp-server-email/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/atengk/mcp-server-email/ci.yml?branch=main&label=CI&style=flat-square" alt="CI Status" />
  </a>
  <a href="https://github.com/atengk/mcp-server-email/releases">
    <img src="https://img.shields.io/github/v/release/atengk/mcp-server-email?style=flat-square" alt="Release" />
  </a>
  <a href="https://www.npmjs.com/package/@atengk/mcp-server-email">
    <img src="https://img.shields.io/npm/v/@atengk/mcp-server-email?style=flat-square&color=cb3837" alt="npm version" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg?style=flat-square" alt="License" />
  </a>
  <a href="./CONTRIBUTING.md">
    <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square" alt="PRs Welcome" />
  </a>
</p>

---

## 📖 项目简介

`mcp-server-email` 是专为大语言模型（LLM）与 AI 智能体（Agent）打造的生产级邮件能力底座。遵循标准 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) 规范，提供完整的电子邮件外发、会话回复、邮件转发、草稿人机审阅闭环、跨目录线程重构、多维检索、正文提纯、三维附件沙箱落盘与状态流转能力。

---

## ✨ 核心特性

- 🎯 **17 大核心工具矩阵 + MCP Tool Annotations**：覆盖账户体检、外发、会话回复、邮件转发、草稿创建/更新/发送闭环、跨目录会话线程重构、多维检索、状态看板、正文提纯、附件沙箱与状态流转；全部工具内置 `readOnlyHint` / `destructiveHint` / `openWorldHint` 语义标注，协助 MCP 客户端精准执行人机确认；
- 🛡️ **纵深安全加固体系**：
  - **执行策略 (`Execution Policy`)**：支持全局与单账户粒度的 `full` / `read_only` / `draft_only` 策略，禁用工具自动从 `tools/list` 隐藏并叠加执行层二次硬拦截；
  - **收件人护栏 (`Recipient Guard`)**：支持域名白名单、单封收件人总数上限、外发附件总大小上限与 SMTP Header `\r`/`\n` 防注入；
  - **严格附件看门狗 (`Attachment Guard`)**：强制 `realpath` 解析彻底防御符号链接逃逸，默认仅放行受管沙箱与显式授权目录（`MCP_ALLOWED_ATTACHMENT_DIRS`），自动封禁 `MCP_ACCOUNTS_FILE` 与敏感凭据文件；
  - **三维附件沙箱 (`Attachment Sandbox`)**：按 `accountId/mailbox/uid` 三维分层隔离杜绝覆盖，叠加单文件上限、Windows 保留名防护与 TTL 惰性自动清理；
  - **全域凭据脱敏与防灾软删除**：错误与结构化 stderr 日志自动屏蔽所有密钥与 Token；全仓彻底禁用 `EXPUNGE` 物理硬删除，删除与草稿替换统一软移至 `Trash`；
- ⚡ **Token 经济性与高性能引擎**：
  - `get_email_detail` 默认仅返回 30KB UTF-8 安全截断的提纯 Markdown（原始 `html`/`text` 仅在显式开启 `includeRaw: true` 时返回且受 100KB 上限约束）；
  - 检索列表严格贯彻 **UID-First**（不暴露瞬态 `seq`），精准解析 MIME 树判断真实附件，原生解码 Base64/QP/中文字符集生成 150 字符 `Preview Snippet`；
  - 单账户串行复用的 IMAP 会话引擎（空闲自动回收、5 分钟目录缓存、断线自动重建与 15s/30s 超时控制）；
- 🔄 **多模安全传输 (`Stdio` / `Streamable HTTP` / 兼容 `SSE`)**：默认本地 `Stdio`；远程 `--transport http` 同端口提供现代 `/mcp`（Streamable HTTP）与修复后的每会话独立 `McpServer` `/sse` + `/messages` 兼容层，默认绑定 `127.0.0.1`、强制支持 Bearer Token 鉴权（非本机无 Token 默认 Fail-Closed 拒启）、CORS 白名单与会话防 DoS 治理；
- 📦 **免安装秒开 (npx)**：一条命令直接通过 `npx -y @atengk/mcp-server-email` 极速加载。

---

## 🛠️ 通用 MCP 客户端配置

支持 Claude Desktop、Cursor、Cline、Windsurf、Cherry Studio 等所有兼容 MCP 规范的客户端宿主。

### 场景一：极简仅发送邮件（纯 SMTP，零 IMAP 负担）

```json
{
  "mcpServers": {
    "email": {
      "command": "npx",
      "args": ["-y", "@atengk/mcp-server-email"],
      "env": {
        "MCP_SMTP_HOST": "smtp.qq.com",
        "MCP_SMTP_PORT": "465",
        "MCP_SMTP_SECURE": "true",
        "MCP_SMTP_USER": "your_email@qq.com",
        "MCP_SMTP_PASS": "YOUR_AUTHORIZATION_CODE",
        "MCP_SMTP_FROM": "AI 助理 <your_email@qq.com>"
      }
    }
  }
}
```

### 场景二：全功能收发一体（SMTP + IMAP + 可选策略护栏）

```json
{
  "mcpServers": {
    "email": {
      "command": "npx",
      "args": ["-y", "@atengk/mcp-server-email"],
      "env": {
        "MCP_SMTP_HOST": "smtp.qq.com",
        "MCP_SMTP_PORT": "465",
        "MCP_SMTP_SECURE": "true",
        "MCP_SMTP_USER": "your_email@qq.com",
        "MCP_SMTP_PASS": "YOUR_AUTHORIZATION_CODE",
        "MCP_SMTP_FROM": "AI 助理 <your_email@qq.com>",
        "MCP_IMAP_HOST": "imap.qq.com",
        "MCP_IMAP_PORT": "993",
        "MCP_IMAP_SECURE": "true",
        "MCP_IMAP_USER": "your_email@qq.com",
        "MCP_IMAP_PASS": "YOUR_AUTHORIZATION_CODE",
        "MCP_POLICY_MODE": "full"
      }
    }
  }
}
```

### 场景三：多邮箱配置（推荐客户端多实例，或单实例 `MCP_ACCOUNTS_FILE`）

普通场景推荐在客户端 `mcpServers` 中直接声明多个独立实例（如 `email-personal`、`email-work`）；若需单进程聚合纳管多账户并按账户差异化设置 `policyMode` / `allowedRecipientDomains`，可配置 `MCP_ACCOUNTS` 或 `MCP_ACCOUNTS_FILE`（参考 [`examples/accounts.example.json`](./examples/accounts.example.json)）。

---

## 🧰 17 大核心 MCP 工具详尽手册

所有工具均支持可选的 `account?: string` 参数，未传时自动回退至默认账户。

### 1. 账户发现与连通性自检（只读）

- **`list_accounts`**：列出所有已配置账户的脱敏画像（含 `mode`、生效 `policyMode`、`allowedRecipientDomains`、`saveToSent` 与收发能力，严禁暴露密码）。
- **`verify_connection`**：对指定或默认账户执行真实 SMTP / IMAP 握手与认证体检。

### 2. 外发通信与转发（外部投递，标注 `destructiveHint: true`）

- **`send_email`**：外发全新邮件。强制经受 `Execution Policy`、`Recipient Guard`、邮件头防注入与严格 `Attachment Guard` 校验。
  - *入参*：`to`, `subject`, `text?`, `html?`, `cc?`, `bcc?`, `attachments?`, `account?`
- **`reply_email`**：会话回复专属工作流。优先回复 `Reply-To`、自动注入 `In-Reply-To`/`References`、兼容中英文 `Re:`/`回复：` 主题去重，支持 `replyAll` 与可选原邮件引用块（`includeQuote` 默认 `false`）。
  - *入参*：`originalUid`, `mailbox?`, `text?`, `html?`, `replyAll?`, `includeQuote?`, `attachments?`, `account?`
- **`forward_email`**：转发指定邮件。默认自动附带原邮件正文引用块与全部原附件（内存流直传，支持 `includeAttachments: false` 关闭或 `attachmentIds` 精选子集），支持额外追加本地附件。
  - *入参*：`originalUid`, `to`, `mailbox?`, `cc?`, `bcc?`, `text?`, `html?`, `includeAttachments?`, `attachmentIds?`, `attachments?`, `account?`
- **`send_draft`**：发送草稿箱中审阅完毕的草稿（复用全套外发安全护栏），投递成功后自动将原草稿软移至 `Trash`（零 `EXPUNGE`）。
  - *入参*：`uid`, `mailbox?` (默认 `drafts`), `account?`

### 3. 草稿箱人机协同闭环（可逆写入）

- **`create_draft`**：将拟定邮件存入草稿箱并稳定返回新草稿 `uid`；支持传入 `replyToUid`（及 `replyAll`）自动构造带 RFC 线程头的回复草稿（`Reply Draft`）。
  - *入参*：`to?`, `subject?`, `text?`, `html?`, `cc?`, `bcc?`, `attachments?`, `replyToUid?`, `mailbox?`, `replyAll?`, `account?`
- **`update_draft`**：按需增量修改已有草稿（自动保留未改字段与原线程头），底层写入新版草稿并将旧草稿软移至 `Trash`，返回新版草稿 `uid`。
  - *入参*：`uid`, `mailbox?` (默认 `drafts`), `to?`, `cc?`, `bcc?`, `subject?`, `text?`, `html?`, `attachments?`, `account?`

### 4. 多维检索、正文提纯与会话线程重构（只读）

- **`search_emails`**：多维复合分页检索（支持 `query` 全文三路 `OR` 匹配发件人/主题/正文、`from`/`to`/`subject`/`unseenOnly`/`flaggedOnly`/`hasAttachment`/`probeLimit`/`since`/`before`），返回 UID-First 摘要与 150 字符解码预览；启用 `hasAttachment` 时诚实披露 `probeTruncated` 与 `scannedCount`。
- **`get_email_detail`**：获取邮件提纯 Markdown 正文（30KB UTF-8 安全截断）与脱敏附件元数据清单；默认不返回冗余原始 `html`/`text`，如需原文可显式传入 `includeRaw: true`（单字段受 100KB 上限保护）。
- **`get_thread`**：根据锚点邮件 UID 跨当前文件夹与 `Sent` 目录重构完整会话线程（RFC 线程头关联，缺头降级归一化主题匹配），按时间正序返回并受默认 `20` 封与 `60KB` 总正文预算保护（超限优先保留最新往来并附省略索引）。
- **`get_mailbox_status`**：极速管道化获取指定或全部文件夹的总数、未读数与最近邮件数，支持 `inbox`/`drafts`/`trash`/`sent`/`archive`/`junk` 别名。
- **`list_mailboxes`**：列出当前账户所有可用的物理邮箱文件夹路径。

### 5. 三维附件沙箱与状态流转

- **`download_attachment`**：将附件提取至三维隔离沙箱（`sandboxDir/<accountId>/<mailboxSlug>/<uid>/<safeFileName>`），校验单文件上限与 Windows 保留名并触发惰性 TTL 清理，返回物理路径与 `file:///` URI。
- **`mark_email_read`**：单封或批量设置已读/未读标记（`\Seen`）。
- **`flag_email`**：单封或批量设置/取消重要星标标记（`\Flagged`）。
- **`move_email`**：跨文件夹迁移或归档（如 `archive`、`junk`）；彻底禁用 `EXPUNGE`，软删除请指定 `targetMailbox: "trash"`。

---

## ⚙️ 环境变量全景表

| 环境变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MCP_SMTP_HOST` / `PORT` / `SECURE` / `USER` / `PASS` / `FROM` | `465` / `true` | 单账户模式 SMTP 外发参数 |
| `MCP_IMAP_HOST` / `PORT` / `SECURE` / `USER` / `PASS` | `993` / `true` | 单账户模式 IMAP 收信参数 |
| `MCP_ACCOUNTS` / `MCP_ACCOUNTS_FILE` / `MCP_DEFAULT_ACCOUNT` | — | 多账户 JSON 字符串/文件路径及默认账户 ID |
| `MCP_POLICY_MODE` | `full` | 全局执行策略：`full` \| `read_only` \| `draft_only` |
| `MCP_ALLOWED_RECIPIENT_DOMAINS` | 空（不限） | 收件人域名白名单（逗号分隔，`.example.com` 含子域名） |
| `MCP_ALLOWED_ATTACHMENT_DIRS` | 空（仅沙箱） | 显式授权可作为外发附件读取的本地目录白名单 |
| `MCP_ATTACHMENT_DIR` | 系统临时沙箱 | 下载附件三维隔离沙箱根目录 |
| `MCP_MAX_ATTACHMENT_MB` | `25` | 单下载附件最大体积（MB） |
| `MCP_MAX_OUTBOUND_ATTACHMENTS_MB` | `20` | 单封外发附件总大小上限（MB） |
| `MCP_MAX_RECIPIENTS` | `50` | 单封外发收件人总数上限（to+cc+bcc） |
| `MCP_ATTACHMENT_TTL_HOURS` | `24` | 沙箱文件过期自动清理时长（小时，0 为关闭） |
| `MCP_SAVE_TO_SENT` | `false` | 发信后是否自动 `IMAP APPEND` 至 `Sent`（QQ/Gmail 勿开） |
| `MCP_ALLOW_INSECURE_TLS` | `false` | 是否允许自签名 TLS 证书（仅限受信任企业内网） |
| `MCP_LOG_LEVEL` | `info` | 结构化 stderr 日志级别：`debug` \| `info` \| `warn` \| `error` \| `silent` |
| `MCP_TRANSPORT` | `stdio` | 传输模式：`stdio` \| `http`（同端口挂 `/mcp` + `/sse`）\| `sse` |
| `MCP_HOST` / `MCP_PORT` | `127.0.0.1` / `3000` | 远程模式监听主机与端口 |
| `MCP_AUTH_TOKEN` | — | 远程 HTTP/SSE Bearer 鉴权令牌 |
| `MCP_ALLOW_INSECURE_NO_AUTH` | `false` | 非回环地址无鉴权启动确认开关（默认 Fail-Closed 拒启） |
| `MCP_CORS_ORIGINS` | 空 | 允许跨域的 Origin 白名单（逗号分隔，默认不发 `*`） |

---

## 🐳 Docker 容器运行（Streamable HTTP + 兼容 SSE）

> ⚠️ **v2.0 安全约束**：容器内监听 `0.0.0.0` 时，必须同时配置 `MCP_AUTH_TOKEN` 进行 Bearer 鉴权（否则服务默认 Fail-Closed 拒绝启动）。

```bash
docker run -d \
  --name mcp-server-email \
  -p 3000:3000 \
  -e MCP_TRANSPORT=http \
  -e MCP_HOST=0.0.0.0 \
  -e MCP_PORT=3000 \
  -e MCP_AUTH_TOKEN=YOUR_STRONG_RANDOM_BEARER_TOKEN \
  -e MCP_SMTP_HOST=smtp.example.com \
  -e MCP_SMTP_PORT=465 \
  -e MCP_SMTP_USER=user@example.com \
  -e MCP_SMTP_PASS=YOUR_SMTP_PASSWORD \
  -e MCP_IMAP_HOST=imap.example.com \
  -e MCP_IMAP_PORT=993 \
  -e MCP_IMAP_USER=user@example.com \
  -e MCP_IMAP_PASS=YOUR_IMAP_PASSWORD \
  ghcr.io/atengk/mcp-server-email:latest
```

启动后同端口同时暴露：
- `POST/GET/DELETE /mcp`：标准 MCP **Streamable HTTP** 端点（推荐）
- `GET /sse` & `POST /messages?sessionId=...`：独立会话隔离的旧版 **SSE** 兼容端点
- `GET /health`：免鉴权最小健康检查探针（仅返回 `{"status":"ok"}`）

---

## 🔄 从 v1.x 升级至 v2.0.0 迁移指南

`v2.0.0` 包含四项有意识的安全与契约收紧：

1. **外发本地附件不再隐式放行 `process.cwd()`**：若需外发沙箱外的本地文件，请配置 `MCP_ALLOWED_ATTACHMENT_DIRS=/your/allowed/dir`；
2. **远程 HTTP/SSE 默认绑定 `127.0.0.1` 且非本机无 Token 拒启**：Docker 或远程主机部署请添加 `MCP_HOST=0.0.0.0` 与 `MCP_AUTH_TOKEN=<strong-token>`（如需内网裸奔须显式设置 `MCP_ALLOW_INSECURE_NO_AUTH=true`）；
3. **响应契约收敛**：`get_email_detail` 默认仅返回 30KB 提纯 `bodyMarkdown`（不再附带未截断 `html`/`text`，按需可传 `includeRaw: true`）；`search_emails` 的返回条目移除了瞬态 `seq` 字段，全面贯彻 UID-First；
4. **下载附件沙箱升级为三维目录**：路径由 `sandbox/<uid>/<file>` 变为 `sandbox/<accountId>/<mailboxSlug>/<uid>/<file>`，请始终使用工具返回的 `filePath`/`fileUrl`。

---

## 📮 常见邮箱服务商配置指引

> ⚠️ 主流邮箱均需在网页设置中开启 IMAP/SMTP 并使用**专属授权码 / 应用专用密码**，而非日常网页登录密码。

| 邮箱服务商 | SMTP 服务器 & 端口 | IMAP 服务器 & 端口 | 开启路径 |
| :--- | :--- | :--- | :--- |
| **QQ 邮箱** | `smtp.qq.com:465` (SSL) | `imap.qq.com:993` (SSL) | 网页设置 -> 账户 -> POP3/IMAP 服务生成 16 位授权码 |
| **163 网易邮箱** | `smtp.163.com:465` (SSL) | `imap.163.com:993` (SSL) | 网页设置 -> POP3/SMTP/IMAP 获取客户端授权密码 |
| **Gmail** | `smtp.gmail.com:465` (SSL) | `imap.gmail.com:993` (SSL) | 开启两步验证 -> 安全性 -> 应用专用密码 |
| **Outlook / Office 365** | `smtp.office365.com:587` | `outlook.office365.com:993` | 管理员开启 IMAP/SMTP 权限或应用密码 |

---

## 💻 本地研发与质量保障

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

---

## 🤝 参与贡献 & 📄 开源许可证

欢迎贡献，请先阅读 [贡献指南](./CONTRIBUTING.md)。本项目基于 [Apache License 2.0](./LICENSE) 协议开源。
