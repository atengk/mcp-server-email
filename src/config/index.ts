/**
 * 服务端环境变量、安全策略与多账户画像配置解析
 *
 * @author Ateng
 * @since 2026-10-08
 */
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";
import type { AccountProfile, ExecutionPolicyMode } from "../types/index.js";
import { formatSafeError, logger, registerSecrets, setLogLevel } from "../services/logger.js";

// 加载本地环境变量
dotenv.config();

/**
 * 动态读取 package.json 中的单一版本号源，彻底消除硬编码漂移
 *
 * @returns 当前包版本号
 */
export function getAppVersion(): string {
  try {
    const pkgUrl = new URL("../../package.json", import.meta.url);
    const raw = fs.readFileSync(pkgUrl, "utf-8");
    const parsed = JSON.parse(raw) as { version?: string };
    if (parsed.version && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // 兼容打包后位于 dist/index.js（仅一级父目录）的路径结构
    try {
      const distPkgUrl = new URL("../package.json", import.meta.url);
      const raw = fs.readFileSync(distPkgUrl, "utf-8");
      const parsed = JSON.parse(raw) as { version?: string };
      if (parsed.version && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // 兜底默认版本号
    }
  }
  return "2.0.0";
}

/**
 * 将字符串布尔环境变量安全转换为 boolean
 *
 * @param val 环境变量原始字符串
 * @param defaultValue 缺省布尔值
 * @returns 解析后的布尔值
 */
function parseBooleanEnv(val: string | undefined, defaultValue: boolean): boolean {
  if (val === undefined || val.trim() === "") {
    return defaultValue;
  }
  const normalized = val.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

/**
 * 将逗号分隔列表环境变量解析为去空、规范化数组
 *
 * @param val 原始字符串
 * @param lowercase 是否统一转小写
 * @returns 字符串数组
 */
export function parseCommaList(val: string | undefined, lowercase = false): string[] {
  if (!val || val.trim() === "") {
    return [];
  }
  return val
    .split(",")
    .map((item) => {
      const trimmed = item.trim();
      return lowercase ? trimmed.toLowerCase() : trimmed;
    })
    .filter((item) => item.length > 0);
}

/**
 * 解析由逗号或系统路径分隔符构成的目录白名单列表，兼容 Windows 盘符路径 (如 C:\data)
 *
 * @param val 环境变量原始值
 * @returns 绝对路径数组
 */
export function parsePathList(val: string | undefined): string[] {
  if (!val || val.trim() === "") {
    return [];
  }
  // 优先按逗号与分号拆分；仅在非 Windows 环境下兼容冒号分隔
  const splitter = process.platform === "win32" ? /[,;]/ : /[,;:]/;
  return val
    .split(splitter)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => path.resolve(item));
}

/**
 * 将字符串正数环境变量解析为数字
 *
 * @param val 原始值
 * @param fallback 默认值
 * @param allowZero 是否允许 0
 * @returns 有效数字
 */
function parsePositiveNumber(
  val: string | undefined,
  fallback: number,
  allowZero = false
): number {
  if (!val || val.trim() === "") {
    return fallback;
  }
  const num = Number(val);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  if (allowZero ? num < 0 : num <= 0) {
    return fallback;
  }
  return num;
}

const policyModeSchema = z.enum(["full", "read_only", "draft_only"]);

const boolLikeSchema = z.union([
  z.boolean(),
  z.string().transform((val) => parseBooleanEnv(val, false)),
]);

/**
 * SMTP 单配置 Schema
 */
const smtpProfileSchema = z.object({
  host: z.string(),
  port: z
    .union([z.number(), z.string().transform((val) => parseInt(val, 10))])
    .default(465),
  secure: z
    .union([z.boolean(), z.string().transform((val) => val === "true" || val === "1")])
    .default(true),
  user: z.string(),
  pass: z.string(),
  from: z.string().optional(),
  allowInsecureTls: boolLikeSchema.optional(),
});

/**
 * IMAP 单配置 Schema
 */
const imapProfileSchema = z.object({
  host: z.string(),
  port: z
    .union([z.number(), z.string().transform((val) => parseInt(val, 10))])
    .default(993),
  secure: z
    .union([z.boolean(), z.string().transform((val) => val === "true" || val === "1")])
    .default(true),
  user: z.string(),
  pass: z.string(),
  allowInsecureTls: boolLikeSchema.optional(),
});

/**
 * 完整账户画像 Schema
 */
const accountProfileSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  email: z.string().optional(),
  policyMode: policyModeSchema.optional(),
  allowedRecipientDomains: z
    .union([z.array(z.string()), z.string().transform((v) => parseCommaList(v, true))])
    .optional(),
  saveToSent: boolLikeSchema.optional(),
  allowInsecureTls: boolLikeSchema.optional(),
  smtp: smtpProfileSchema.optional(),
  imap: imapProfileSchema.optional(),
});

/**
 * 环境变量顶层 Schema 定义
 */
const envSchema = z.object({
  // SMTP 配置 (向下兼容单账户)
  MCP_SMTP_HOST: z.string().optional(),
  MCP_SMTP_PORT: z
    .string()
    .optional()
    .transform((val) => (val ? parseInt(val, 10) : 465)),
  MCP_SMTP_SECURE: z
    .string()
    .optional()
    .transform((val) => val === undefined || val === "true" || val === "1"),
  MCP_SMTP_USER: z.string().optional(),
  MCP_SMTP_PASS: z.string().optional(),
  MCP_SMTP_FROM: z.string().optional(),

  // IMAP 配置 (向下兼容单账户)
  MCP_IMAP_HOST: z.string().optional(),
  MCP_IMAP_PORT: z
    .string()
    .optional()
    .transform((val) => (val ? parseInt(val, 10) : 993)),
  MCP_IMAP_SECURE: z
    .string()
    .optional()
    .transform((val) => val === undefined || val === "true" || val === "1"),
  MCP_IMAP_USER: z.string().optional(),
  MCP_IMAP_PASS: z.string().optional(),

  // 多账户配置
  MCP_ACCOUNTS: z.string().optional(),
  MCP_ACCOUNTS_FILE: z.string().optional(),
  MCP_DEFAULT_ACCOUNT: z.string().optional(),

  // MCP 传输与网络安全配置
  MCP_TRANSPORT: z
    .enum(["stdio", "http", "streamable-http", "sse"])
    .default("stdio")
    .transform((val) => (val === "streamable-http" ? "http" : val)),
  MCP_HOST: z.string().default("127.0.0.1"),
  MCP_PORT: z
    .string()
    .optional()
    .transform((val) => (val ? parseInt(val, 10) : 3000)),
  MCP_AUTH_TOKEN: z.string().optional(),
  MCP_ALLOW_INSECURE_NO_AUTH: z
    .string()
    .optional()
    .transform((val) => parseBooleanEnv(val, false)),
  MCP_CORS_ORIGINS: z
    .string()
    .optional()
    .transform((val) => parseCommaList(val)),
  MCP_LOG_LEVEL: z
    .enum(["debug", "info", "warn", "error", "silent"])
    .default("info"),

  // 执行策略与外发安全护栏配置
  MCP_POLICY_MODE: policyModeSchema.default("full"),
  MCP_ALLOWED_RECIPIENT_DOMAINS: z
    .string()
    .optional()
    .transform((val) => parseCommaList(val, true)),
  MCP_ALLOWED_ATTACHMENT_DIRS: z
    .string()
    .optional()
    .transform((val) => parsePathList(val)),
  MCP_MAX_ATTACHMENT_MB: z
    .string()
    .optional()
    .transform((val) => parsePositiveNumber(val, 25)),
  MCP_MAX_OUTBOUND_ATTACHMENTS_MB: z
    .string()
    .optional()
    .transform((val) => parsePositiveNumber(val, 20)),
  MCP_MAX_RECIPIENTS: z
    .string()
    .optional()
    .transform((val) => Math.floor(parsePositiveNumber(val, 50))),
  MCP_ATTACHMENT_TTL_HOURS: z
    .string()
    .optional()
    .transform((val) => parsePositiveNumber(val, 24, true)),

  // 运维与协议兼容选项
  MCP_SAVE_TO_SENT: z
    .string()
    .optional()
    .transform((val) => parseBooleanEnv(val, false)),
  MCP_ALLOW_INSECURE_TLS: z
    .string()
    .optional()
    .transform((val) => parseBooleanEnv(val, false)),
  MCP_IMAP_CONNECT_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((val) => Math.floor(parsePositiveNumber(val, 15000))),
  MCP_IMAP_SOCKET_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((val) => Math.floor(parsePositiveNumber(val, 30000))),
  MCP_IMAP_IDLE_TTL_MS: z
    .string()
    .optional()
    .transform((val) => Math.floor(parsePositiveNumber(val, 60000))),
  MCP_IMAP_LIST_CACHE_TTL_MS: z
    .string()
    .optional()
    .transform((val) => Math.floor(parsePositiveNumber(val, 300000))),
  MCP_HTTP_SESSION_TTL_MS: z
    .string()
    .optional()
    .transform((val) => Math.floor(parsePositiveNumber(val, 1800000))),
  MCP_HTTP_MAX_SESSIONS: z
    .string()
    .optional()
    .transform((val) => Math.floor(parsePositiveNumber(val, 100))),
});

export type AppConfig = z.infer<typeof envSchema> & {
  accounts: AccountProfile[];
  defaultAccountId: string;
  accountsFilePath?: string;
  appVersion: string;
};

/**
 * 将 JSON 数据解析为账户画像列表
 *
 * @param raw JSON 反序列化后的原始数据
 * @returns 规范化的账户画像列表
 */
function parseAccountsFromJson(raw: unknown): AccountProfile[] {
  if (Array.isArray(raw)) {
    return z.array(accountProfileSchema).parse(raw);
  }
  if (typeof raw === "object" && raw !== null) {
    const record = z.record(accountProfileSchema.omit({ id: true })).parse(raw);
    return Object.entries(record).map(([id, profile]) => ({
      ...profile,
      id,
    }));
  }
  throw new Error("无效的账户配置格式，必须为 JSON 数组或键值对象");
}

/**
 * 从环境变量与配置文件中解析多账户画像列表
 *
 * @param env 环境变量键值字典，缺省为 process.env
 * @returns 解析得到的账户列表、默认账户 ID 及外部配置文件绝对路径
 */
export function parseAccountProfiles(
  env: Record<string, string | undefined> = process.env
): { accounts: AccountProfile[]; defaultAccountId: string; accountsFilePath?: string } {
  let accounts: AccountProfile[] = [];
  let accountsFilePath: string | undefined;

  // 1. 优先尝试从 MCP_ACCOUNTS_FILE 配置文件加载
  const accountsFile = env.MCP_ACCOUNTS_FILE;
  if (accountsFile) {
    try {
      const resolvedPath = path.isAbsolute(accountsFile)
        ? accountsFile
        : path.resolve(process.cwd(), accountsFile);
      accountsFilePath = resolvedPath;
      if (fs.existsSync(resolvedPath)) {
        const fileContent = fs.readFileSync(resolvedPath, "utf-8");
        accounts = parseAccountsFromJson(JSON.parse(fileContent));
      } else {
        logger.warn("MCP_ACCOUNTS_FILE 指定的文件不存在", { path: resolvedPath });
      }
    } catch (err: unknown) {
      logger.error("解析 MCP_ACCOUNTS_FILE 失败", { error: formatSafeError(err) });
    }
  }

  // 2. 尝试从 MCP_ACCOUNTS 环境变量（JSON 字符串）解析
  const accountsJson = env.MCP_ACCOUNTS;
  if (accountsJson && accounts.length === 0) {
    try {
      accounts = parseAccountsFromJson(JSON.parse(accountsJson));
    } catch (err: unknown) {
      logger.error("解析 MCP_ACCOUNTS JSON 失败", { error: formatSafeError(err) });
    }
  }

  // 3. 兼容单账户环境变量平滑回退 (MCP_SMTP_* / MCP_IMAP_*)
  if (accounts.length === 0) {
    const hasSmtp = Boolean(env.MCP_SMTP_HOST && env.MCP_SMTP_USER && env.MCP_SMTP_PASS);
    const hasImap = Boolean(env.MCP_IMAP_HOST && env.MCP_IMAP_USER && env.MCP_IMAP_PASS);

    if (hasSmtp || hasImap) {
      const allowInsecureTls = parseBooleanEnv(env.MCP_ALLOW_INSECURE_TLS, false);
      const defaultAccount: AccountProfile = {
        id: "default",
        name: "默认邮箱账户",
        email: env.MCP_SMTP_USER || env.MCP_IMAP_USER,
        policyMode: env.MCP_POLICY_MODE as ExecutionPolicyMode | undefined,
        allowedRecipientDomains: parseCommaList(env.MCP_ALLOWED_RECIPIENT_DOMAINS, true),
        saveToSent: parseBooleanEnv(env.MCP_SAVE_TO_SENT, false),
        allowInsecureTls,
      };

      if (hasSmtp) {
        defaultAccount.smtp = {
          host: env.MCP_SMTP_HOST!,
          port: env.MCP_SMTP_PORT ? parseInt(env.MCP_SMTP_PORT, 10) : 465,
          secure:
            env.MCP_SMTP_SECURE === undefined ||
            env.MCP_SMTP_SECURE === "true" ||
            env.MCP_SMTP_SECURE === "1",
          user: env.MCP_SMTP_USER!,
          pass: env.MCP_SMTP_PASS!,
          from: env.MCP_SMTP_FROM,
          allowInsecureTls,
        };
      }

      if (hasImap) {
        defaultAccount.imap = {
          host: env.MCP_IMAP_HOST!,
          port: env.MCP_IMAP_PORT ? parseInt(env.MCP_IMAP_PORT, 10) : 993,
          secure:
            env.MCP_IMAP_SECURE === undefined ||
            env.MCP_IMAP_SECURE === "true" ||
            env.MCP_IMAP_SECURE === "1",
          user: env.MCP_IMAP_USER!,
          pass: env.MCP_IMAP_PASS!,
          allowInsecureTls,
        };
      }

      accounts.push(defaultAccount);
    }
  }

  // 4. 解析默认账户 ID
  let defaultAccountId = env.MCP_DEFAULT_ACCOUNT || "";
  if (!defaultAccountId || !accounts.some((a) => a.id === defaultAccountId)) {
    const defaultAcc = accounts.find((a) => a.id === "default");
    defaultAccountId = defaultAcc ? defaultAcc.id : accounts[0]?.id || "default";
  }

  return { accounts, defaultAccountId, accountsFilePath };
}

/**
 * 解析并获取已校验的环境变量与多账户配置
 *
 * @param env 环境变量键值字典，缺省为 process.env
 * @returns 结构化配置对象
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  // 先初始化日志级别与顶层基础凭据脱敏，确保配置解析阶段的任何报错同样严格遵循脱敏与日志级别规范
  setLogLevel(env.MCP_LOG_LEVEL);
  registerSecrets([env.MCP_AUTH_TOKEN, env.MCP_SMTP_PASS, env.MCP_IMAP_PASS]);

  const result = envSchema.safeParse(env);
  if (!result.success) {
    logger.error("环境变量校验失败", { issues: result.error.issues });
    throw new Error("环境变量格式无效，请检查 .env 配置");
  }

  setLogLevel(result.data.MCP_LOG_LEVEL);
  const { accounts, defaultAccountId, accountsFilePath } = parseAccountProfiles(env);

  // 补充登记多账户密码凭据进入全局脱敏池
  const secretsToRedact: Array<string | undefined> = [
    result.data.MCP_AUTH_TOKEN,
    result.data.MCP_SMTP_PASS,
    result.data.MCP_IMAP_PASS,
  ];
  for (const acc of accounts) {
    secretsToRedact.push(acc.smtp?.pass, acc.imap?.pass);
  }
  registerSecrets(secretsToRedact);

  return {
    ...result.data,
    accounts,
    defaultAccountId,
    accountsFilePath,
    appVersion: getAppVersion(),
  };
}

export const config = loadConfig();
