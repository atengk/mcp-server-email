# Agent 行为准则与技能规范

## 1. 项目概览与架构原则 (Project Architecture)
本项目为生产级 Model Context Protocol (MCP) 邮件服务端（`v2.0.0`），基于 TypeScript / Node.js 构建，支持 `Stdio`、`Streamable HTTP`（`/mcp`）与兼容 `SSE`（`/sse` + `/messages`）多模传输，对外提供包含邮件外发、会话回复、邮件转发、草稿全闭环、跨目录线程重构、多维检索、正文提纯、三维附件沙箱与状态流转在内的 **17 大核心工具矩阵**（全面配备 MCP Tool Annotations）。

---

## 2. 研发红线与安全约束 (Engineering Red Lines)

- **MCP Stdio 通道纯净红线 (Stdio Purity)**：
  - 在标准输入输出（Stdio）模式下，`stdout` 是 MCP 协议 JSON-RPC 消息报文的专有通信信道；
  - **正式业务源码中绝对严禁使用裸 `console.log`**；所有运行日志、状态输出与排查堆栈必须 100% 经结构化脱敏 `logger` 通过 `console.error` 输出至标准错误流（stderr），避免报文解析崩溃。

- **凭据隔离与全域脱敏不变量 (Zero-Secret Isolation)**：
  - 邮箱密码、授权码与远程 `MCP_AUTH_TOKEN` 统一由环境变量（`MCP_SMTP_*` / `MCP_IMAP_*` / `MCP_ACCOUNTS` / `MCP_ACCOUNTS_FILE`）在启动时受控加载；
  - **Tool 调用入参、正常返回与异常错误信息中绝对禁止传递或暴露明文凭据**（全部经 `formatSafeError` / `redactSecrets` 过滤）；
  - `list_accounts` 等元数据发现工具仅暴露脱敏后的账户标识、邮箱地址与生效策略。

- **执行策略与外发护栏 (Execution Policy & Recipient Guard)**：
  - 支持全局与单账户粒度的 `Execution Policy`（`full` / `read_only` / `draft_only`），全局禁用工具从 `tools/list` 隐藏并在执行层二次硬拦截；
  - `send_email`、`reply_email`、`forward_email`、`send_draft` 统一强制执行收件人护栏（域名白名单、总数上限）、外发附件总大小上限与邮件头 `\r`/`\n` 防注入。

- **Token 经济性与上下文防御 (Token Guardrails)**：
  - `get_email_detail` 默认仅返回清洗提纯后的 30KB 截断 `bodyMarkdown`，严禁默认附带未截断的原始 `html` / `text`（仅在显式开启 `includeRaw: true` 时返回受 100KB 上限保护的原文）；
  - 检索邮件列表强制返回 150 字符解码后的纯文本 `Preview Snippet`，严格贯彻 **UID-First**（严禁暴露瞬态 `seq`）；
  - 邮件详情中仅返回附件元数据清单，**严禁将大体积 Base64 编码直接嵌入响应**；
  - `get_thread` 强制施加单线程 20 封与 60KB 总提纯正文预算保护。

- **三维附件沙箱与严格外发看门狗 (Sandbox & Attachment Guard)**：
  - 下载附件落盘严格限制在三维隔离沙箱（`sandboxDir/<accountId>/<mailboxSlug>/<uid>/<safeFileName>`），配备单文件大小上限、Windows 保留名/路径穿越净化与 TTL 惰性自动清理；
  - 外发本地附件路径强制 `realpath` 解析防符号链接逃逸，默认仅放行沙箱目录与 `MCP_ALLOWED_ATTACHMENT_DIRS` 显式授权目录（严禁隐式放行 `process.cwd()`），并自动封禁 `MCP_ACCOUNTS_FILE` 与敏感凭据文件。

- **远程传输 Fail-Closed 与会话隔离 (Remote Transport Security)**：
  - 远程 HTTP 服务每个会话必须独立实例化 `McpServer`（严禁多客户端共享单实例，严禁缺失 `sessionId` 隐式回退）；
  - 默认监听 `127.0.0.1`，绑定非回环地址缺少 `MCP_AUTH_TOKEN` 且未设 `MCP_ALLOW_INSECURE_NO_AUTH=true` 时必须拒绝启动；`/health` 免鉴权但严禁泄露内部活跃会话数。

- **防灾软删除准则 (Soft-Delete Only)**：
  - 坚决杜绝提供或调用物理硬删除（IMAP `EXPUNGE`）指令，防止智能体幻觉导致用户邮件永久损毁；
  - 任何删除、草稿更新替换与草稿发送后清理统一通过移动至回收站（`Trash`）实现安全软删除。

- **多账户与会话线程约定 (Multi-Account & Threading)**：
  - 所有工具统一接受可选的 `account?: string` 参数，未指定时平滑回退至 `MCP_DEFAULT_ACCOUNT` 或默认账户；
  - 邮件回复优先使用 `reply_email`（或 `create_draft` + `replyToUid`），优先遵循 `Reply-To` 并自动注入 RFC 规范的 `In-Reply-To` 与 `References` 邮件头。

---

## 3. Agent 技能配置 (Agent skills)

### 问题追踪 (Issue tracker)
本项目使用 GitHub Issues 管理需求任务与缺陷反馈，通过 `gh` CLI 工具执行。详见 `./docs/agents/issue-tracker.md`。

### 分诊标签 (Triage labels)
采用 5 个标准分诊角色标签（`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`）。详见 `./docs/agents/triage-labels.md`。

### 领域文档 (Domain docs)
采用单上下文模式（根目录 `./CONTEXT.md` 与 `./docs/adr/`）。详见 `./docs/agents/domain.md`。
