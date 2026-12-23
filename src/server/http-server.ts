/**
 * 远程 MCP HTTP 服务端（Streamable HTTP + 独立会话 SSE 兼容层 + Fail-Closed 鉴权）
 *
 * 严格落实 ADR-0012：
 * - 每会话独立实例化 McpServer，彻底根除多客户端传输串线；
 * - 默认绑定 127.0.0.1，非本机地址未配 Bearer Token 默认 Fail-Closed 拒启；
 * - 常数时间 Token 校验、显式 CORS 白名单、脱敏 /health 探针、会话空闲超时与并发上限防 DoS。
 *
 * @author Ateng
 * @since 2026-12-23
 */
import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { formatSafeError, logger } from "../services/logger.js";

/** 单次 HTTP JSON 请求体上限 (4 MiB) */
const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;

/**
 * 远程 HTTP 服务端启动选项
 */
export interface McpHttpServerOptions {
  /** 监听地址（默认 127.0.0.1） */
  host: string;
  /** 监听端口（支持 0 由操作系统分配随机端口供测试使用） */
  port: number;
  /** 可选 Bearer 鉴权令牌 */
  authToken?: string;
  /** 是否显式允许在非本机地址无鉴权启动（默认 false，Fail-Closed） */
  allowInsecureNoAuth?: boolean;
  /** 允许跨域的 Origin 白名单（缺省不放行任意来源） */
  corsOrigins?: string[];
  /** 会话空闲超时回收时间（毫秒，默认 30 分钟） */
  sessionTtlMs?: number;
  /** 允许同时活跃的最大会话数（默认 100） */
  maxSessions?: number;
  /** 为每个新会话创建独立 McpServer 实例的工厂函数 */
  createServer: () => McpServer;
}

/**
 * 已启动的远程 HTTP 服务端控制句柄
 */
export interface McpHttpServerHandle {
  server: http.Server;
  host: string;
  port: number;
  getActiveSessionCount: () => number;
  close: () => Promise<void>;
}

interface ManagedStreamableSession {
  id: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActiveAt: number;
}

interface ManagedSseSession {
  id: string;
  server: McpServer;
  transport: SSEServerTransport;
  lastActiveAt: number;
}

/**
 * 判断主机地址是否属于本机回环地址
 *
 * @param host 监听主机地址
 * @returns 是否为回环地址
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = (host || "").trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized === "::ffff:127.0.0.1"
  );
}

/**
 * Fail-Closed 远程监听安全校验：非回环地址缺少 Token 且未显式放行时拒绝启动
 *
 * @param options 绑定地址与鉴权选项
 * @throws Error 当存在公网/内网无鉴权裸奔风险时
 */
export function assertSafeRemoteBindConfig(options: {
  host: string;
  authToken?: string;
  allowInsecureNoAuth?: boolean;
}): void {
  const hasToken = Boolean(options.authToken && options.authToken.trim().length > 0);
  if (!isLoopbackHost(options.host) && !hasToken && !options.allowInsecureNoAuth) {
    throw new Error(
      `安全拒绝启动 (Fail-Closed)：监听非回环地址 "${options.host}" 时必须配置 MCP_AUTH_TOKEN 进行 Bearer 鉴权；若确需在受信任隔离网络无鉴权运行，请显式设置 MCP_ALLOW_INSECURE_NO_AUTH=true`
    );
  }
}

/**
 * 使用常数时间摘要比对校验 Authorization: Bearer <token> 请求头，防范时序侧信道攻击
 *
 * @param authHeader 请求头 Authorization 原始值
 * @param expectedToken 服务端配置的令牌
 * @returns 是否认证通过
 */
export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string
): boolean {
  if (!authHeader) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) return false;

  const provided = match[1].trim();
  const providedDigest = crypto.createHash("sha256").update(provided).digest();
  const expectedDigest = crypto.createHash("sha256").update(expectedToken).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * 按白名单按需写入 CORS 响应头（绝不默认发送 Access-Control-Allow-Origin: *）
 */
function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  corsOrigins: string[]
): void {
  const origin = req.headers.origin;
  if (!origin || corsOrigins.length === 0) {
    return;
  }

  if (corsOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id"
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  }
}

/**
 * 安全读取并解析 HTTP JSON 请求体（带最大体积防爆保护）
 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        reject(Object.assign(new Error("请求体超过 4 MiB 最大限制"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString("utf-8");
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("无效的 JSON 请求体"), { statusCode: 400 }));
      }
    });

    req.on("error", (err) => {
      reject(err);
    });
  });
}

/**
 * 发送标准 JSON-RPC 错误响应
 */
function sendJsonRpcError(
  res: ServerResponse,
  statusCode: number,
  code: number,
  message: string
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    })
  );
}

/**
 * 启动支持 Streamable HTTP (/mcp) 与独立会话 SSE (/sse + /messages) 的远程 MCP HTTP 服务
 *
 * @param options 服务端安全与会话治理配置
 * @returns 已就绪的服务端控制句柄
 */
export async function startMcpHttpServer(
  options: McpHttpServerOptions
): Promise<McpHttpServerHandle> {
  assertSafeRemoteBindConfig({
    host: options.host,
    authToken: options.authToken,
    allowInsecureNoAuth: options.allowInsecureNoAuth,
  });

  const authToken = options.authToken?.trim() || "";
  const corsOrigins = options.corsOrigins || [];
  const sessionTtlMs = options.sessionTtlMs ?? 30 * 60 * 1000;
  const maxSessions = options.maxSessions ?? 100;

  if (!authToken && !isLoopbackHost(options.host)) {
    logger.warn(
      "远程 HTTP 服务已按 MCP_ALLOW_INSECURE_NO_AUTH=true 在非回环地址无鉴权启动，请确保外层有网关或私网隔离",
      { host: options.host, port: options.port }
    );
  }

  const streamableSessions = new Map<string, ManagedStreamableSession>();
  const sseSessions = new Map<string, ManagedSseSession>();

  const getActiveSessionCount = () => streamableSessions.size + sseSessions.size;

  // 定期清理空闲超时会话（防长连接内存泄漏与 DoS）
  const reapIntervalMs = Math.max(Math.min(Math.floor(sessionTtlMs / 2), 60_000), 1000);
  const reaperTimer = setInterval(() => {
    const now = Date.now();

    for (const [id, session] of streamableSessions.entries()) {
      if (now - session.lastActiveAt > sessionTtlMs) {
        streamableSessions.delete(id);
        void session.transport.close().catch(() => {});
        void session.server.close().catch(() => {});
        logger.info("Streamable HTTP 空闲会话已超时回收", { sessionId: id });
      }
    }

    for (const [id, session] of sseSessions.entries()) {
      if (now - session.lastActiveAt > sessionTtlMs) {
        sseSessions.delete(id);
        void session.transport.close().catch(() => {});
        void session.server.close().catch(() => {});
        logger.info("SSE 空闲会话已超时回收", { sessionId: id });
      }
    }
  }, reapIntervalMs);
  reaperTimer.unref?.();

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      applyCorsHeaders(req, res, corsOrigins);

      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }

      // 1. 免鉴权脱敏健康检查探针（不暴露活跃会话数等内部遥测）
      if (url.pathname === "/health" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }

      // 2. 其余所有 MCP 路由强制执行 Bearer Token 鉴权（如已配置 MCP_AUTH_TOKEN）
      if (authToken) {
        const authHeader =
          typeof req.headers.authorization === "string"
            ? req.headers.authorization
            : undefined;
        if (!verifyBearerToken(authHeader, authToken)) {
          res.writeHead(401, {
            "Content-Type": "application/json; charset=utf-8",
            "WWW-Authenticate": 'Bearer realm="mcp-server-email"',
          });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
      }

      // 3. 现代 MCP Streamable HTTP 端点 (/mcp)
      if (url.pathname === "/mcp") {
        const rawSessionHeader = req.headers["mcp-session-id"];
        const sessionId =
          typeof rawSessionHeader === "string" ? rawSessionHeader.trim() : undefined;

        if (req.method === "POST") {
          let parsedBody: unknown;
          try {
            parsedBody = await readJsonBody(req);
          } catch (err: unknown) {
            const status =
              typeof err === "object" && err !== null && "statusCode" in err
                ? Number((err as { statusCode: number }).statusCode)
                : 400;
            sendJsonRpcError(res, status, -32700, formatSafeError(err));
            return;
          }

          if (sessionId) {
            const existing = streamableSessions.get(sessionId);
            if (!existing) {
              sendJsonRpcError(res, 404, -32001, "未找到对应的 Streamable HTTP 会话");
              return;
            }
            existing.lastActiveAt = Date.now();
            await existing.transport.handleRequest(req, res, parsedBody);
            return;
          }

          // 无 sessionId 时仅允许初始化握手请求建立全新独立会话
          if (!isInitializeRequest(parsedBody)) {
            sendJsonRpcError(
              res,
              400,
              -32000,
              "缺少有效 Mcp-Session-Id，且当前请求不是初始化握手请求"
            );
            return;
          }

          if (getActiveSessionCount() >= maxSessions) {
            sendJsonRpcError(
              res,
              503,
              -32000,
              `服务端活跃会话数已达上限 (${maxSessions})，请稍后重试`
            );
            return;
          }

          const sessionServer = options.createServer();
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (newSessionId) => {
              streamableSessions.set(newSessionId, {
                id: newSessionId,
                server: sessionServer,
                transport,
                lastActiveAt: Date.now(),
              });
              logger.info("Streamable HTTP 会话已建立", { sessionId: newSessionId });
            },
            onsessionclosed: (closedId) => {
              const managed = streamableSessions.get(closedId);
              if (managed) {
                streamableSessions.delete(closedId);
                void managed.server.close().catch(() => {});
                logger.info("Streamable HTTP 会话已主动关闭", { sessionId: closedId });
              }
            },
          });

          transport.onclose = () => {
            if (transport.sessionId && streamableSessions.has(transport.sessionId)) {
              streamableSessions.delete(transport.sessionId);
              logger.info("Streamable HTTP 会话连接已断开", { sessionId: transport.sessionId });
            }
            void sessionServer.close().catch(() => {});
          };

          await sessionServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        if (req.method === "GET" || req.method === "DELETE") {
          if (!sessionId) {
            sendJsonRpcError(res, 400, -32000, "缺少 Mcp-Session-Id 请求头");
            return;
          }
          const existing = streamableSessions.get(sessionId);
          if (!existing) {
            sendJsonRpcError(res, 404, -32001, "未找到对应的 Streamable HTTP 会话");
            return;
          }
          existing.lastActiveAt = Date.now();
          await existing.transport.handleRequest(req, res);
          return;
        }

        res.writeHead(405, { Allow: "GET, POST, DELETE, OPTIONS" }).end("Method Not Allowed");
        return;
      }

      // 4. 兼容旧版 MCP SSE 端点 (/sse + /messages)，每会话严格独立实例化 McpServer
      if (url.pathname === "/sse" && req.method === "GET") {
        if (getActiveSessionCount() >= maxSessions) {
          res
            .writeHead(503, { "Content-Type": "text/plain; charset=utf-8" })
            .end(`服务端活跃会话数已达上限 (${maxSessions})`);
          return;
        }

        const sessionServer = options.createServer();
        const transport = new SSEServerTransport("/messages", res);
        sseSessions.set(transport.sessionId, {
          id: transport.sessionId,
          server: sessionServer,
          transport,
          lastActiveAt: Date.now(),
        });

        res.on("close", () => {
          sseSessions.delete(transport.sessionId);
          void sessionServer.close().catch(() => {});
          logger.info("SSE 会话已断开", { sessionId: transport.sessionId });
        });

        await sessionServer.connect(transport);
        logger.info("SSE 独立会话已建立", { sessionId: transport.sessionId });
        return;
      }

      if (url.pathname === "/messages" && req.method === "POST") {
        const sessionId = url.searchParams.get("sessionId");
        // 严禁在缺少 sessionId 时隐式回退到其他会话，彻底杜绝跨客户端串线
        if (!sessionId) {
          res
            .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
            .end("缺少必填查询参数 sessionId");
          return;
        }

        const session = sseSessions.get(sessionId);
        if (!session) {
          res
            .writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
            .end("无效或已过期的 SSE 会话标识");
          return;
        }

        session.lastActiveAt = Date.now();
        await session.transport.handlePostMessage(req, res);
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not Found");
    } catch (err: unknown) {
      logger.error("HTTP 请求处理异常", { error: formatSafeError(err) });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort =
    addr && typeof addr === "object" && "port" in addr ? addr.port : options.port;

  logger.info("MCP 远程 HTTP 服务已就绪", {
    host: options.host,
    port: actualPort,
    endpoints: ["/mcp", "/sse", "/messages", "/health"],
    authEnabled: Boolean(authToken),
  });

  return {
    server: httpServer,
    host: options.host,
    port: actualPort,
    getActiveSessionCount,
    async close(): Promise<void> {
      clearInterval(reaperTimer);

      const closeTasks: Promise<void>[] = [];
      for (const session of streamableSessions.values()) {
        closeTasks.push(session.transport.close().catch(() => {}));
        closeTasks.push(session.server.close().catch(() => {}));
      }
      streamableSessions.clear();

      for (const session of sseSessions.values()) {
        closeTasks.push(session.transport.close().catch(() => {}));
        closeTasks.push(session.server.close().catch(() => {}));
      }
      sseSessions.clear();

      await Promise.all(closeTasks);

      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
  };
}
