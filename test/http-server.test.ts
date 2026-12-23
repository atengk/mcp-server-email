/**
 * 远程 MCP HTTP 服务端测试：Fail-Closed 绑定守卫、Bearer 鉴权、CORS 白名单、
 * Streamable HTTP (/mcp) 与独立会话 SSE (/sse + /messages) 隔离验证 (ADR-0012)
 *
 * @author Ateng
 * @since 2026-12-23
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import {
  assertSafeRemoteBindConfig,
  startMcpHttpServer,
  verifyBearerToken,
  type McpHttpServerHandle,
} from "../src/server/http-server.js";
import { AccountManager } from "../src/services/account-manager.js";
import { registerEmailTools } from "../src/tools/index.js";

describe("Remote MCP HTTP Server (Streamable HTTP & Isolated SSE)", () => {
  const handles: McpHttpServerHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const h = handles.pop();
      await h?.close().catch(() => {});
    }
  });

  function makeTestServerFactory() {
    const cfg = loadConfig({ MCP_POLICY_MODE: "full" });
    const manager = new AccountManager([], "default", cfg);
    return () => {
      const server = new McpServer({ name: "mcp-server-email", version: "2.0.0" });
      registerEmailTools(server, manager);
      return server;
    };
  }

  it("非回环地址缺少 MCP_AUTH_TOKEN 时必须默认 Fail-Closed 拒启，显式开启允许开关后方可启动", () => {
    expect(() =>
      assertSafeRemoteBindConfig({ host: "0.0.0.0", authToken: "", allowInsecureNoAuth: false })
    ).toThrow("Fail-Closed");

    expect(() =>
      assertSafeRemoteBindConfig({ host: "127.0.0.1", authToken: "", allowInsecureNoAuth: false })
    ).not.toThrow();

    expect(() =>
      assertSafeRemoteBindConfig({
        host: "0.0.0.0",
        authToken: "secret-token",
        allowInsecureNoAuth: false,
      })
    ).not.toThrow();

    expect(() =>
      assertSafeRemoteBindConfig({
        host: "0.0.0.0",
        authToken: "",
        allowInsecureNoAuth: true,
      })
    ).not.toThrow();

    expect(verifyBearerToken("Bearer abc123", "abc123")).toBe(true);
    expect(verifyBearerToken("Bearer wrong", "abc123")).toBe(false);
    expect(verifyBearerToken(undefined, "abc123")).toBe(false);
  });

  it("/health 应免鉴权且不暴露内部活跃会话数，受保护端点应强制校验 Bearer Token 与 CORS 白名单", async () => {
    const handle = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      authToken: "test-bearer-token-2026",
      corsOrigins: ["https://trusted.example.com"],
      createServer: makeTestServerFactory(),
    });
    handles.push(handle);

    const baseUrl = `http://127.0.0.1:${handle.port}`;

    // 1. /health 免鉴权且响应最小脱敏
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson).toEqual({ status: "ok" });
    expect((healthJson as any).activeSessions).toBeUndefined();

    // 2. 未携带 Token 访问 /mcp 返回 401
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauthRes.status).toBe(401);

    // 3. CORS 白名单放行信任来源，拒绝未授权来源返回 ACAO 头
    const trustedCors = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "https://trusted.example.com" },
    });
    expect(trustedCors.headers.get("access-control-allow-origin")).toBe(
      "https://trusted.example.com"
    );

    const untrustedCors = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(untrustedCors.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("Streamable HTTP (/mcp) 应支持多并发独立客户端会话与最大并发会话数防 DoS 限制", async () => {
    const handle = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      authToken: "streamable-secret",
      maxSessions: 2,
      createServer: makeTestServerFactory(),
    });
    handles.push(handle);

    const mcpUrl = new URL(`http://127.0.0.1:${handle.port}/mcp`);
    const headers = { Authorization: "Bearer streamable-secret" };

    const client1 = new Client({ name: "client-1", version: "1.0.0" });
    const transport1 = new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: { headers },
    });
    await client1.connect(transport1);

    const client2 = new Client({ name: "client-2", version: "1.0.0" });
    const transport2 = new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: { headers },
    });
    await client2.connect(transport2);

    try {
      expect(handle.getActiveSessionCount()).toBe(2);

      const [tools1, tools2] = await Promise.all([
        client1.listTools(),
        client2.listTools(),
      ]);
      expect(tools1.tools).toHaveLength(17);
      expect(tools2.tools).toHaveLength(17);

      // 超出 maxSessions=2 时，第 3 个初始化请求应返回 503
      const thirdRes = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer streamable-secret",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "client-3", version: "1.0.0" },
          },
        }),
      });
      expect(thirdRes.status).toBe(503);
    } finally {
      await client1.close().catch(() => {});
      await client2.close().catch(() => {});
    }
  });

  it("兼容 SSE (/sse + /messages) 应支持多并发独立会话互不覆盖，且缺少 sessionId 返回 400", async () => {
    const handle = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      createServer: makeTestServerFactory(),
    });
    handles.push(handle);

    const baseUrl = `http://127.0.0.1:${handle.port}`;

    // 1. 缺少 sessionId 的 POST /messages 严禁回退，必须返回 400
    const badPost = await fetch(`${baseUrl}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(badPost.status).toBe(400);

    // 2. 同时建立两个 SSE 连接，验证各自拥有独立 McpServer 不再相互报错覆写
    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();

    try {
      const [sse1, sse2] = await Promise.all([
        fetch(`${baseUrl}/sse`, { signal: ctrl1.signal }),
        fetch(`${baseUrl}/sse`, { signal: ctrl2.signal }),
      ]);

      expect(sse1.status).toBe(200);
      expect(sse2.status).toBe(200);
      expect(handle.getActiveSessionCount()).toBe(2);
    } finally {
      ctrl1.abort();
      ctrl2.abort();
    }
  });
});
