# 15. 按账户串行复用的 IMAP 会话与三维隔离附件沙箱

## Status
Accepted（取代 [ADR-0009](./0009-attachment-sandbox-uid-isolation.md)）

## Context & Decision
原有 IMAP 服务每次工具调用都会完整执行「TCP/TLS 握手 → LOGIN → `LIST` → 操作 → LOGOUT」且缺少超时控制，在连续多步 Agent 调度时延迟极高并易触发服务商连接限频；同时，原有 `Attachment Sandbox` 仅按 `sandboxDir/${uid}/${safeFileName}` 分层，在多账户或同账户跨 `Mailbox` 存在相同 `Message UID` 时仍会发生覆盖，且无单文件上限与过期清理机制。

我们决定：
1. **单账户串行复用 IMAP 会话**：为每个 `Email Account Profile` 维护单一长生命周期可复用连接，内部通过串行互斥队列调度操作（规避 `ImapFlow` 并发 `getMailboxLock` 抢锁与国内邮局并发连接数限制），配合连接/Socket 显式超时（默认 15s/30s）、空闲自动回收 TTL（默认 60s）、断线自动重建以及 `Mailbox` 目录列表短缓存（默认 5 分钟，异常即时失效）。
2. **三维隔离 `Attachment Sandbox` 与保留策略**：将沙箱路径升级为 `sandboxDir/<accountId>/<mailboxSlug>/<uid>/<safeFileName>`，新增单下载附件大小上限（默认 25MB）、Windows 保留设备名与超长文件名净化，以及基于 TTL（默认 24 小时）的惰性自动过期清理机制。

## Considered Options
- 为每个账户维护多条并发 IMAP Socket 连接池：虽可提升同账户并发吞吐，但 QQ、163、Gmail 等服务商对同账号并发 IMAP 会话限制极为严格，极易触发 `Too many simultaneous connections` 拒绝服务。
- 维持每次请求新建短连接仅补超时：实现最简单，但无法消除高频 Agent 读信/检索/标记连调时的反复 TLS 握手与 `LIST` 往返开销。

## Consequences
- 同一 `Email Account Profile` 上的并发 IMAP 工具调用会按 FIFO 顺序排队执行，不同账户之间保持完全并行互不阻塞。
- 沙箱目录层级由一层（`uid`）变为三层（`accountId/mailboxSlug/uid`），依赖旧固定路径的外部脚本在升级 `v2.0.0` 时需改用工具返回的 `filePath` / `fileUrl`。
