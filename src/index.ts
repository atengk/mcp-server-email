/**
 * MCP Server Email 服务主入口（支持 Stdio、Streamable HTTP 与兼容 SSE 多传输模式及优雅停机）
 *
 * @author Ateng
 * @since 2026-10-08
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { config } from "./config/index.js";
import { startMcpHttpServer, type McpHttpServerHandle } from "./server/http-server.js";
import { accountManager, type AccountManager } from "./services/account-manager.js";
import { formatSafeError, logger } from "./services/logger.js";
import { registerEmailTools } from "./tools/index.js";

/**
 * 创建并初始化一个独立的 MCP 邮件服务端实例（用于 Stdio 单实例或远程多会话隔离）
 *
 * @param manager 可选账户与策略管理器，缺省使用全局 accountManager
 * @returns 已注册邮件工具的 McpServer 实例
 */
export function createEmailMcpServer(manager: AccountManager = accountManager): McpServer {
  const server = new McpServer({
    name: "mcp-server-email",
    version: config.appVersion,
  });
  registerEmailTools(server, manager);
  return server;
}

/**
 * 解析命令行参数（优先级高于环境变量）
 */
function parseCliArgs(argv: string[]): {
  transportMode: "stdio" | "http" | "sse";
  host: string;
  port: number;
} {
  let transportMode: "stdio" | "http" | "sse" = config.MCP_TRANSPORT;
  let host = config.MCP_HOST;
  let port = config.MCP_PORT;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--transport" && argv[i + 1]) {
      const raw = argv[i + 1].trim().toLowerCase();
      if (raw === "http" || raw === "streamable-http") {
        transportMode = "http";
      } else if (raw === "sse") {
        transportMode = "sse";
      } else {
        transportMode = "stdio";
      }
      i++;
    } else if (argv[i] === "--host" && argv[i + 1]) {
      host = argv[i + 1].trim();
      i++;
    } else if (argv[i] === "--port" && argv[i + 1]) {
      const parsedPort = parseInt(argv[i + 1], 10);
      if (Number.isFinite(parsedPort) && parsedPort >= 0) {
        port = parsedPort;
      }
      i++;
    }
  }

  return { transportMode, host, port };
}

/**
 * 启动 MCP 邮件服务端并注册优雅停机钩子
 */
async function main(): Promise<void> {
  const { transportMode, host, port } = parseCliArgs(process.argv.slice(2));

  let httpHandle: McpHttpServerHandle | null = null;
  let stdioServer: McpServer | null = null;
  let shuttingDown = false;

  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("收到停机信号，正在优雅释放连接与会话资源", { signal });

    try {
      if (httpHandle) {
        await httpHandle.close();
      }
      if (stdioServer) {
        await stdioServer.close().catch(() => {});
      }
      await accountManager.closeAll();
    } catch (err: unknown) {
      logger.error("优雅停机过程中发生异常", { error: formatSafeError(err) });
    } finally {
      process.exit(0);
    }
  };

  process.once("SIGINT", () => {
    void gracefulShutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void gracefulShutdown("SIGTERM");
  });

  if (transportMode === "http" || transportMode === "sse") {
    httpHandle = await startMcpHttpServer({
      host,
      port,
      authToken: config.MCP_AUTH_TOKEN,
      allowInsecureNoAuth: config.MCP_ALLOW_INSECURE_NO_AUTH,
      corsOrigins: config.MCP_CORS_ORIGINS,
      sessionTtlMs: config.MCP_HTTP_SESSION_TTL_MS,
      maxSessions: config.MCP_HTTP_MAX_SESSIONS,
      createServer: () => createEmailMcpServer(accountManager),
    });
  } else {
    stdioServer = createEmailMcpServer(accountManager);
    const transport = new StdioServerTransport();
    await stdioServer.connect(transport);
    logger.info("Stdio 传输已就绪，正在监听标准输入输出", {
      version: config.appVersion,
      policyMode: config.MCP_POLICY_MODE,
    });
  }
}

// 仅作为主进程入口直接运行时启动服务（允许测试安全导入 createEmailMcpServer）
const isDirectExecution =
  process.argv[1] &&
  (process.argv[1].endsWith("index.js") ||
    process.argv[1].endsWith("index.ts") ||
    process.argv[1].includes("mcp-server-email"));

if (isDirectExecution && !process.env.VITEST) {
  main().catch((err: unknown) => {
    logger.error("MCP Email Server 启动崩溃", { error: formatSafeError(err) });
    process.exit(1);
  });
}
