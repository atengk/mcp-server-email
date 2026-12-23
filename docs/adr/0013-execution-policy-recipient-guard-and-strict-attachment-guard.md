# 13. 执行策略模式、收件人护栏与严格外发附件看门狗

## Status
Accepted（取代 [ADR-0008](./0008-outbound-attachment-path-guard.md)）

## Context & Decision
原有的 `Attachment Guard` 仅做词法路径校验且隐式放行整个 `process.cwd()`，既无法抵御符号链接逃逸，又在宿主从主目录或敏感仓库启动时存在将 `accounts.json`、私钥或证书外泄的风险；同时外发动作缺少服务端级运行策略与收件人防线，难以在不可信 Prompt 注入场景下提供兜底隔离。

我们决定实施三层外发与变更安全加固：
1. **严格 `Attachment Guard`**：对候选本地附件强制执行 `realpath` 真实路径解析彻底阻断符号链接逃逸；取消对 `process.cwd()` 的默认放行，默认仅允许 `Attachment Sandbox` 目录，额外目录须通过 `MCP_ALLOWED_ATTACHMENT_DIRS` 显式授权；同时自动将 `MCP_ACCOUNTS_FILE` 路径及常见密钥/证书/凭据文件纳入黑名单。
2. **`Execution Policy` 运行策略**：支持全局及单 `Email Account Profile` 粒度的 `full` / `read_only` / `draft_only` 三种策略；被全局策略禁用的工具直接从 `tools/list` 隐藏并在执行层二次硬拦截；`draft_only` 显式禁止直发工具并引导走 `Draft` 工作流，避免静默改变调用语义。
3. **`Recipient Guard` 与载荷防护**：支持全局及账户级收件人域名白名单、单封收件人总数上限、外发附件总大小上限，并对所有邮件头强制阻断 `\r`/`\n` 换行注入；`send_draft` 复用完全相同的安全管道。

## Considered Options
- 在 `draft_only` 模式下接收 `send_email` 调用后静默转存草稿箱：虽减少一次工具重试，但会导致工具调用契约不诚实，易让 Agent 误判邮件已发出。
- 继续默认放行 `process.cwd()` 仅靠扩大黑名单防泄密：黑名单天然存在漏网风险，改为白名单默认关闭更符合最小权限原则。

## Consequences
- 习惯直接传入当前工作目录相对路径发附件的用户在升级至 `v2.0.0` 时，需通过 `MCP_ALLOWED_ATTACHMENT_DIRS` 显式授权目标目录。
