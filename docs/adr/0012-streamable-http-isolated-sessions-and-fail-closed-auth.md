# 12. Streamable HTTP 传输、独立会话隔离与 Fail-Closed 远程鉴权

## Status
Accepted（取代 [ADR-0011](./0011-multi-session-sse-transport-architecture.md)，扩展 [ADR-0001](./0001-typescript-runtime-and-dual-transports.md)）

## Context & Decision
旧版远程 SSE 实现将全部客户端复用在同一全局 `McpServer` 实例上，导致多会话接入互相覆盖；同时默认监听全网卡、CORS 放行 `*` 且缺乏鉴权，远程部署存在严重邮件暴露风险。此外，MCP 协议已演进至现代 Streamable HTTP 传输规范。

我们决定升级 `@modelcontextprotocol/sdk` 并引入 `Streamable HTTP`（`/mcp`）作为现代远程 `MCP Transport` 首选，在 `http` 模式下同端口兼容挂载旧版 `/sse` + `/messages` 与 `/health`，并为每个远程会话创建独立的 `McpServer` 实例（禁止无 `sessionId` 隐式回退）。同时，远程服务默认绑定 `127.0.0.1`、支持常数时间校验的 Bearer Token 鉴权与显式 CORS 白名单；当绑定非回环地址且未配置 `MCP_AUTH_TOKEN` 时强制拒绝启动（Fail-Closed），仅在显式配置 `MCP_ALLOW_INSECURE_NO_AUTH=true` 时允许无鉴权运行。`/health` 保持免鉴权且仅返回最小状态，所有远程会话强制执行空闲超时回收与最大并发上限。

## Considered Options
- 保留无鉴权 `0.0.0.0` 默认启动仅打印警告：容器开箱略方便，但极易导致公网或内网未授权读写邮箱，安全风险不可接受。
- 彻底删除旧版 SSE 仅保留 Streamable HTTP：会直接破坏存量依赖 `/sse` 的客户端与容器编排，因此采用同端口双路由兼容。

## Consequences
- 依赖无鉴权 `0.0.0.0` 暴露旧版 SSE 的部署在升级至 `v2.0.0` 时需补充 `MCP_AUTH_TOKEN` 或显式确认无鉴权开关。
- 每个会话独立实例化 `McpServer` 会略微增加单会话内存开销，由最大并发会话上限与空闲回收机制兜底。
