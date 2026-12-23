# 14. 软删除草稿闭环与跨目录会话线程重构

## Status
Accepted（扩展 [ADR-0003](./0003-read-write-safety-and-soft-deletion.md) 与 [ADR-0007](./0007-email-threading-and-dedicated-reply-workflow.md)）

## Context & Decision
补齐 AI Agent 草稿闭环（`create_draft` 回复草稿、`update_draft`、`send_draft`）与会话上下文拉取（`get_thread`）面临两处关键架构权衡：其一，草稿发送或更新后如何清理旧草稿而不违背 ADR-0003 禁止物理 `EXPUNGE` 的红线；其二，主流邮件服务商（如 QQ、163 等）普遍不支持 RFC 5256 IMAP `THREAD` 扩展且往来邮件分散在 `INBOX` 与 `Sent` 目录中。

我们决定：
1. **零 `EXPUNGE` 草稿闭环**：`create_draft`（支持 `replyToUid` 生成 `Reply Draft`）与 `update_draft` 均通过 `UIDPLUS` 或 `Message-ID` 反查稳定返回新草稿的 `Message UID`；`update_draft`（写入新版本后）与 `send_draft`（SMTP 投递成功后）统一将旧草稿经 `messageMove` 软移至 `Trash`，严守全仓零 `EXPUNGE` 原则；若移动失败则告警返回，绝不回滚已完成的投递或创建。
2. **跨目录 `Thread Reconstruction`**：`get_thread` 以锚点邮件的 `Message-ID`、`In-Reply-To` 与 `References` 为关联键，默认跨「当前 `Mailbox` + `Sent`」联合检索并按时间正序重组 `Message Thread`（仅当缺失 RFC 线程头时降级按归一化 `Subject` 匹配），并施加单线程邮件数量上限（默认 20）与总提纯正文 Token 预算（默认 60KB，超限优先保留最新往来并附省略索引）。

## Considered Options
- 为已发草稿在 ADR-0003 中开辟 `EXPUNGE` 特例：虽可保持 `Trash` 更清爽，但会打破“代码库中彻底不存在硬删除路径”这一可审计安全不变量。
- 依赖服务端 IMAP `THREAD` 扩展实现 `get_thread`：在多数国内与常见商用邮局上会直接失败或漏掉 `Sent` 中的己方回复。

## Consequences
- 频繁编辑或发送草稿会在 `Trash` 中留下历史草稿副本，换取 100% 可回溯的防误删安全保障。
- `get_thread` 需要对最多两个 `Mailbox` 执行头部关联搜索，由按账户复用的 IMAP 会话与 Token 预算控制延迟和上下文体积。
