/**
 * 结构化 stderr 日志记录与全局凭据脱敏过滤器
 *
 * 严格遵守 MCP Stdio 纯净红线：所有日志仅通过 console.error 输出至 stderr，绝不写入 stdout。
 *
 * @author Ateng
 * @since 2026-12-23
 */

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
};

const registeredSecrets = new Set<string>();
let currentLogLevel: LogLevel = "info";

/**
 * 设置当前日志输出级别
 *
 * @param level 日志级别
 */
export function setLogLevel(level: string | undefined): void {
  const normalized = (level || "info").trim().toLowerCase() as LogLevel;
  if (normalized in LOG_LEVEL_WEIGHT) {
    currentLogLevel = normalized;
  } else {
    currentLogLevel = "info";
  }
}

/**
 * 获取当前生效的日志级别
 *
 * @returns 当前日志级别
 */
export function getLogLevel(): LogLevel {
  return currentLogLevel;
}

/**
 * 注册需要全局脱敏的敏感凭据（如邮箱密码、授权码、HTTP Bearer Token）
 *
 * 为避免短字符误伤正常业务文本，仅注册长度不小于 4 的非空凭据。
 *
 * @param secrets 敏感字符串列表
 */
export function registerSecrets(secrets: Array<string | undefined | null>): void {
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim().length >= 4) {
      registeredSecrets.add(secret);
    }
  }
}

/**
 * 清空已注册的脱敏凭据集合（主要用于测试隔离）
 */
export function clearRegisteredSecrets(): void {
  registeredSecrets.clear();
}

/**
 * 对任意字符串执行凭据脱敏，隐藏已注册密钥与常见令牌模式
 *
 * @param text 待脱敏文本
 * @returns 脱敏后的安全文本
 */
export function redactSecrets(text: string): string {
  if (!text) return "";

  let sanitized = text;

  // 按长度倒序替换，防止较短子串先被替换破坏较长凭据匹配
  const sortedSecrets = Array.from(registeredSecrets).sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    if (sanitized.includes(secret)) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }

  // 兜底屏蔽常见认证头或连接串中的敏感凭据模式
  sanitized = sanitized
    .replace(/(Authorization:\s*Bearer\s+)[^\s'",;]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/((?:pass|password|auth_token|token|secret)\s*[=:]\s*["']?)[^\s"',;}]+/gi, "$1[REDACTED]");

  return sanitized;
}

/**
 * 递归脱敏结构化日志元信息中的敏感字符串
 *
 * @param value 任意元数据值
 * @param depth 递归深度保护
 * @returns 脱敏后的安全值
 */
function redactMeta(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[MaxDepth]";
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (value instanceof Error) {
    return redactSecrets(value.message);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactMeta(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(pass|password|token|secret|authorization|auth)$/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactMeta(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * 将未知异常规整为经过凭据脱敏的可读错误消息
 *
 * @param err 捕获到的异常对象
 * @returns 脱敏后的错误描述
 */
export function formatSafeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw);
}

/**
 * 向 stderr 写入一条结构化脱敏日志
 *
 * @param level 日志级别
 * @param message 日志主体消息
 * @param meta 可选结构化上下文字段
 */
function writeLog(level: Exclude<LogLevel, "silent">, message: string, meta?: Record<string, unknown>): void {
  if (LOG_LEVEL_WEIGHT[level] < LOG_LEVEL_WEIGHT[currentLogLevel]) {
    return;
  }

  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    msg: redactSecrets(message),
  };

  if (meta && Object.keys(meta).length > 0) {
    entry.meta = redactMeta(meta);
  }

  console.error(JSON.stringify(entry));
}

/**
 * 全局结构化日志对象（100% 走 stderr）
 */
export const logger = {
  debug(message: string, meta?: Record<string, unknown>): void {
    writeLog("debug", message, meta);
  },
  info(message: string, meta?: Record<string, unknown>): void {
    writeLog("info", message, meta);
  },
  warn(message: string, meta?: Record<string, unknown>): void {
    writeLog("warn", message, meta);
  },
  error(message: string, meta?: Record<string, unknown>): void {
    writeLog("error", message, meta);
  },
};
