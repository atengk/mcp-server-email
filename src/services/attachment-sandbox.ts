/**
 * 附件受管沙箱存储与外发附件看门狗服务
 *
 * 提供三维隔离目录（accountId/mailboxSlug/uid）、文件名净化、Windows 保留名防护、
 * 单文件大小限制、TTL 惰性过期清理，以及基于 realpath 的防符号链接逃逸外发路径校验。
 *
 * @author Ateng
 * @since 2026-10-08
 */
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { config, parsePathList } from "../config/index.js";
import { logger } from "./logger.js";

/** Windows 保留设备名正则（含可选扩展名，如 CON、NUL.txt、COM1.log） */
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** 最大安全文件名长度 */
const MAX_SAFE_FILENAME_LENGTH = 200;

/** 惰性 TTL 清理节流间隔（10 分钟） */
const CLEANUP_THROTTLE_MS = 10 * 60 * 1000;
const lastCleanupTimestampByDir = new Map<string, number>();

/**
 * 附件落盘保存选项
 */
export interface SaveAttachmentOptions {
  /** 自定义沙箱根目录（缺省读取 MCP_ATTACHMENT_DIR 或系统临时沙箱） */
  customSandboxDir?: string;
  /** 所属邮箱账户标识（用于第一维目录隔离，默认 default） */
  accountId?: string;
  /** 所属物理邮箱文件夹路径（用于第二维目录隔离，默认 INBOX） */
  mailbox?: string;
  /** 所属邮件 UID（用于第三维目录隔离） */
  uid?: number | string;
  /** 单附件最大允许字节数（缺省取 MCP_MAX_ATTACHMENT_MB） */
  maxBytes?: number;
  /** 沙箱文件过期时间（小时，0 表示禁用自动清理，缺省取 MCP_ATTACHMENT_TTL_HOURS） */
  ttlHours?: number;
}

/**
 * 外发附件看门狗校验选项
 */
export interface OutboundPathGuardOptions {
  /** 自定义沙箱根目录 */
  sandboxDir?: string;
  /** 额外显式授权的可读取目录白名单（缺省取 MCP_ALLOWED_ATTACHMENT_DIRS） */
  allowedDirs?: string[];
  /** 额外显式禁止的文件绝对路径（缺省自动包含 MCP_ACCOUNTS_FILE） */
  blockedFiles?: string[];
}

/**
 * 获取当前受管附件沙箱的物理根目录
 *
 * 优先使用环境变量 MCP_ATTACHMENT_DIR，未配置时回退至系统临时目录下的独立隔离沙箱。
 *
 * @returns 沙箱根目录物理绝对路径
 */
export function getAttachmentSandboxDir(): string {
  const customDir = process.env.MCP_ATTACHMENT_DIR;
  if (customDir && customDir.trim().length > 0) {
    return path.resolve(customDir.trim());
  }
  return path.resolve(os.tmpdir(), "mcp-email-attachments");
}

/**
 * 严格净化原始附件文件名，剔除路径分隔符、控制字符、Windows 保留名并限制长度
 *
 * @param rawName 原始附件文件名
 * @returns 净化后的安全纯文件名
 * @throws Error 当文件名包含显式路径穿越或空字节逃逸特征时
 */
export function sanitizeFileName(rawName: string): string {
  if (!rawName || typeof rawName !== "string") {
    return `attachment-${Date.now()}`;
  }

  // 1. 深度检测显式路径穿越标记与空字节逃逸
  if (rawName.includes("..") || rawName.includes("\0")) {
    throw new Error(`拒绝处理：检测到非法路径穿越文件名 "${rawName}"`);
  }

  // 2. 剥离可能存在的路径前缀，仅保留基名（兼容正反斜杠）
  const normalized = rawName.replace(/\\/g, "/");
  let cleanName = path.posix.basename(normalized);

  // 3. 过滤系统保留控制字符与危险字符，并剔除 Windows 非法尾随点号/空白
  cleanName = cleanName
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_")
    .trim()
    .replace(/[. ]+$/g, "");

  // 4. 若过滤后文件名为空或仅有点号，回退安全默认名称
  if (!cleanName || cleanName === "." || cleanName === "..") {
    cleanName = `attachment-${Date.now()}`;
  }

  // 5. 拦截 Windows 保留设备名（CON, PRN, AUX, NUL, COM1-9, LPT1-9）
  if (WINDOWS_RESERVED_NAME_RE.test(cleanName)) {
    cleanName = `_${cleanName}`;
  }

  // 6. 截断超长文件名（尽量保留原始扩展名）
  if (cleanName.length > MAX_SAFE_FILENAME_LENGTH) {
    const ext = path.extname(cleanName);
    if (ext && ext.length <= 20) {
      const stem = cleanName.slice(0, MAX_SAFE_FILENAME_LENGTH - ext.length);
      cleanName = `${stem}${ext}`;
    } else {
      cleanName = cleanName.slice(0, MAX_SAFE_FILENAME_LENGTH);
    }
  }

  return cleanName;
}

/**
 * 将账户 ID 或邮箱物理路径规范化为跨平台安全的沙箱目录段（防路径穿越与命名冲突）
 *
 * @param raw 原始账户标识或邮箱路径
 * @param fallback 缺省兜底段名
 * @returns 安全的目录段名称
 */
export function sanitizeSandboxSegment(raw: string | undefined, fallback: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return fallback;
  }

  // 仅由安全 ASCII 字母数字与 ._- 构成且不含 .. 与保留名时直接保留，保持人类可读性
  if (
    /^[a-zA-Z0-9._-]+$/.test(trimmed) &&
    !trimmed.includes("..") &&
    trimmed !== "." &&
    !WINDOWS_RESERVED_NAME_RE.test(trimmed) &&
    trimmed.length <= 64
  ) {
    return trimmed;
  }

  // 包含斜杠、空格、中文或特殊符号时生成“可读前缀 + 短 SHA-256 哈希”杜绝碰撞
  const hash = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  const asciiPrefix = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);

  return asciiPrefix ? `${asciiPrefix}-${hash}` : `${fallback}-${hash}`;
}

/**
 * 判断候选路径是否严格位于基准根目录内（Windows 下忽略盘符与路径大小写差异）
 *
 * @param targetPath 待校验目标绝对路径
 * @param rootDir 基准根目录绝对路径
 * @returns 是否严格在根目录内
 */
function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const normTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const rel = path.relative(normRoot, normTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 安全解析真实物理路径（若目标存在则解析符号链接，否则回退词法绝对路径）
 *
 * @param p 路径
 * @returns 规范物理路径
 */
function safeRealpathSync(p: string): string {
  try {
    return fsSync.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * 惰性清理沙箱中超过 TTL 的过期附件文件及空目录
 *
 * @param sandboxDir 沙箱根目录
 * @param ttlHours 过期小时数（<= 0 时跳过）
 * @param force 是否跳过节流强制执行
 * @returns 删除的文件数量
 */
export async function cleanupExpiredSandboxFiles(
  sandboxDir: string,
  ttlHours: number,
  force = false
): Promise<number> {
  if (ttlHours <= 0) {
    return 0;
  }

  const resolvedRoot = path.resolve(sandboxDir);
  const now = Date.now();
  const lastRun = lastCleanupTimestampByDir.get(resolvedRoot) || 0;
  if (!force && now - lastRun < CLEANUP_THROTTLE_MS) {
    return 0;
  }
  lastCleanupTimestampByDir.set(resolvedRoot, now);

  const cutoffMs = now - ttlHours * 60 * 60 * 1000;
  let removedFiles = 0;

  async function walk(currentDir: string, isRoot: boolean): Promise<boolean> {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }

    let hasRemaining = false;
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      try {
        if (entry.isSymbolicLink()) {
          // 跳过符号链接，不跟随删除外部文件
          hasRemaining = true;
          continue;
        }
        if (entry.isDirectory()) {
          const childEmpty = await walk(fullPath, false);
          if (childEmpty) {
            await fs.rmdir(fullPath).catch(() => {});
          } else {
            hasRemaining = true;
          }
        } else if (entry.isFile()) {
          const stat = await fs.stat(fullPath);
          if (stat.mtimeMs < cutoffMs) {
            await fs.unlink(fullPath);
            removedFiles++;
          } else {
            hasRemaining = true;
          }
        }
      } catch {
        hasRemaining = true;
      }
    }

    return !isRoot && !hasRemaining;
  }

  await walk(resolvedRoot, true);
  if (removedFiles > 0) {
    logger.debug("沙箱过期附件已自动清理", { sandboxDir: resolvedRoot, removedFiles, ttlHours });
  }
  return removedFiles;
}

/**
 * 将附件二进制数据保存至受管沙箱物理目录
 *
 * 当传入 uid 时，自动采用三维目录结构隔离：`sandboxDir/<accountId>/<mailboxSlug>/<uid>/<safeFileName>`。
 *
 * @param rawFileName 原始文件名
 * @param content 二进制内容 Buffer 或 Uint8Array
 * @param optionsOrDir 保存选项对象，或兼容旧签名的自定义沙箱目录字符串
 * @param legacyUid 兼容旧签名的邮件 UID
 * @returns 落盘结果信息，包含物理绝对路径与 file:/// 直达 URI
 */
export async function saveAttachmentToSandbox(
  rawFileName: string,
  content: Buffer | Uint8Array,
  optionsOrDir?: SaveAttachmentOptions | string,
  legacyUid?: number | string
): Promise<{ filePath: string; fileUrl: string; filename: string; size: number }> {
  const options: SaveAttachmentOptions =
    typeof optionsOrDir === "string"
      ? { customSandboxDir: optionsOrDir, uid: legacyUid }
      : optionsOrDir || {};

  // 1. 强制校验单附件最大下载体积上限（先防爆再写盘）
  const maxBytes =
    options.maxBytes ?? Math.floor(config.MCP_MAX_ATTACHMENT_MB * 1024 * 1024);
  if (content.byteLength > maxBytes) {
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(1);
    const actualMb = (content.byteLength / (1024 * 1024)).toFixed(2);
    throw new Error(
      `安全拦截：附件 "${rawFileName}" 体积 (${actualMb} MB) 超过单文件最大下载上限 (${limitMb} MB)`
    );
  }

  // 2. 解析沙箱绝对根路径并构建三维隔离目录
  const sandboxDir = path.resolve(options.customSandboxDir || getAttachmentSandboxDir());
  await fs.mkdir(sandboxDir, { recursive: true });

  let targetDir = sandboxDir;
  if (options.uid !== undefined) {
    const uidSegment = sanitizeSandboxSegment(String(options.uid), "msg");
    const accountSegment = sanitizeSandboxSegment(options.accountId, "default");
    const mailboxSegment = sanitizeSandboxSegment(options.mailbox, "INBOX");
    targetDir = path.join(sandboxDir, accountSegment, mailboxSegment, uidSegment);
    await fs.mkdir(targetDir, { recursive: true });
  }

  // 3. 净化文件名
  const safeFileName = sanitizeFileName(rawFileName);

  // 4. 校验目标目录与目标文件均严格位于沙箱真实物理根目录内（阻断目录符号链接逃逸）
  const realSandboxDir = await fs.realpath(sandboxDir);
  const realTargetDir = await fs.realpath(targetDir);
  if (realTargetDir !== realSandboxDir && !isPathInsideDir(realTargetDir, realSandboxDir)) {
    throw new Error(
      `安全防御触发：目标目录 "${realTargetDir}" 越界逃逸沙箱根目录 "${realSandboxDir}"`
    );
  }

  const targetPath = path.resolve(realTargetDir, safeFileName);
  if (!isPathInsideDir(targetPath, realSandboxDir)) {
    throw new Error(
      `安全防御触发：目标路径 "${targetPath}" 越界逃逸沙箱根目录 "${realSandboxDir}"`
    );
  }

  // 5. 若目标文件已存在且为符号链接，坚决拒绝覆写外部链接目标
  try {
    const existingStat = await fs.lstat(targetPath);
    if (existingStat.isSymbolicLink()) {
      throw new Error(`安全防御触发：拒绝向符号链接目标写入附件 "${targetPath}"`);
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message.startsWith("安全防御触发")) {
      throw err;
    }
  }

  // 6. 二进制写入落盘
  await fs.writeFile(targetPath, content);

  // 7. 触发惰性过期清理（非致命，不影响主流程）
  const ttlHours = options.ttlHours ?? config.MCP_ATTACHMENT_TTL_HOURS;
  await cleanupExpiredSandboxFiles(realSandboxDir, ttlHours).catch(() => {});

  // 8. 生成标准 file:/// 协议直达链接
  const fileUrl = pathToFileURL(targetPath).toString();

  return {
    filePath: targetPath,
    fileUrl,
    filename: safeFileName,
    size: content.byteLength,
  };
}

/**
 * 判断候选路径是否命中敏感凭据与密钥文件黑名单
 *
 * @param targetPath 待检绝对路径
 * @param blockedFiles 额外禁止文件绝对路径列表
 * @returns 若命中敏感规则则返回触发项名称，否则返回 null
 */
function matchSensitiveCredentialPath(
  targetPath: string,
  blockedFiles: string[]
): string | null {
  const baseName = path.basename(targetPath).toLowerCase();
  const normalizedPosix = targetPath.replace(/\\/g, "/").toLowerCase();

  // 1. 关键敏感文件名与扩展名黑名单
  if (
    baseName === ".env" ||
    baseName.startsWith(".env.") ||
    baseName.startsWith("id_rsa") ||
    baseName.startsWith("id_ed25519") ||
    baseName.startsWith("id_ecdsa") ||
    baseName.startsWith("id_dsa") ||
    baseName.endsWith(".pem") ||
    baseName.endsWith(".key") ||
    baseName.endsWith(".p12") ||
    baseName.endsWith(".pfx") ||
    baseName.endsWith(".kdbx") ||
    baseName.endsWith(".jks") ||
    baseName === "shadow" ||
    baseName === "passwd" ||
    baseName === "sam" ||
    baseName === "system" ||
    baseName === ".npmrc" ||
    baseName === ".netrc" ||
    baseName === ".pypirc" ||
    baseName === "credentials" ||
    baseName === "credentials.json" ||
    baseName === "accounts.json" ||
    baseName === "mcp.json"
  ) {
    return baseName;
  }

  // 2. 敏感路径片段（SSH / AWS / Git 凭据）
  if (
    normalizedPosix.includes("/.ssh/") ||
    normalizedPosix.endsWith("/.aws/credentials") ||
    normalizedPosix.endsWith("/.git/config")
  ) {
    return baseName;
  }

  // 3. 显式封禁文件列表（例如 MCP_ACCOUNTS_FILE 指向的配置文件）
  const compareTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  for (const blocked of blockedFiles) {
    const normBlocked = process.platform === "win32" ? blocked.toLowerCase() : blocked;
    if (compareTarget === normBlocked) {
      return baseName;
    }
  }

  return null;
}

/**
 * 校验待外发本地附件路径的安全性，防止敏感文件外发泄露与符号链接逃逸 (ADR-0013)
 *
 * 默认仅允许读取受管沙箱目录 (MCP_ATTACHMENT_DIR) 或通过 MCP_ALLOWED_ATTACHMENT_DIRS 显式授权的目录，
 * 不再隐式放行整个 process.cwd()，并对文件执行 realpath 真实路径校验。
 *
 * @param candidatePath 候选本地文件路径
 * @param options 可选的白名单与黑名单覆写配置
 * @returns 规整后的真实物理绝对路径
 * @throws Error 当路径非法、不存在、为目录、命中凭据黑名单或超出白名单边界时
 */
export function validateOutboundAttachmentPath(
  candidatePath: string,
  options?: OutboundPathGuardOptions
): string {
  if (!candidatePath || typeof candidatePath !== "string" || candidatePath.trim().length === 0) {
    throw new Error("附件路径必须为有效的非空字符串");
  }

  // 1. 拦截空字节注入
  if (candidatePath.includes("\0")) {
    throw new Error("非法附件路径：检测到空字节注入");
  }

  const resolvedLexicalPath = path.resolve(candidatePath.trim());

  // 汇总需禁止的账号配置文件路径（含词法路径与真实路径）
  const blockedFiles: string[] = [];
  const configuredAccountsFile = process.env.MCP_ACCOUNTS_FILE || config.accountsFilePath;
  if (configuredAccountsFile) {
    const absAcc = path.resolve(configuredAccountsFile);
    blockedFiles.push(absAcc, safeRealpathSync(absAcc));
  }
  if (options?.blockedFiles) {
    for (const bf of options.blockedFiles) {
      const absBf = path.resolve(bf);
      blockedFiles.push(absBf, safeRealpathSync(absBf));
    }
  }

  // 2. 先在词法路径层快速拦截敏感凭据与系统关键文件
  const lexicalHit = matchSensitiveCredentialPath(resolvedLexicalPath, blockedFiles);
  if (lexicalHit) {
    throw new Error(`安全拦截：严禁外发系统关键敏感凭据文件 "${lexicalHit}"`);
  }

  // 3. 解析真实物理路径（彻底阻断符号链接逃逸）并验证目标为常规可读文件
  let realTargetPath: string;
  try {
    realTargetPath = fsSync.realpathSync(resolvedLexicalPath);
  } catch {
    throw new Error(`待外发附件文件不存在或无法访问: "${candidatePath}"`);
  }

  const stat = fsSync.statSync(realTargetPath);
  if (!stat.isFile()) {
    throw new Error(`安全拦截：待外发附件路径必须指向常规文件而非目录或设备 "${candidatePath}"`);
  }

  // 4. 对符号链接解引用后的真实目标再次执行敏感文件黑名单检查
  const realHit = matchSensitiveCredentialPath(realTargetPath, blockedFiles);
  if (realHit) {
    throw new Error(`安全拦截：严禁外发系统关键敏感凭据文件 "${realHit}"`);
  }

  // 5. 构建真实物理目录白名单：仅限受管附件沙箱 + 显式授权目录（MCP_ALLOWED_ATTACHMENT_DIRS）
  const sandboxDir = options?.sandboxDir
    ? path.resolve(options.sandboxDir)
    : getAttachmentSandboxDir();
  const explicitAllowedDirs =
    options?.allowedDirs ??
    (process.env.MCP_ALLOWED_ATTACHMENT_DIRS !== undefined
      ? parsePathList(process.env.MCP_ALLOWED_ATTACHMENT_DIRS)
      : config.MCP_ALLOWED_ATTACHMENT_DIRS);

  const allowedRoots = [sandboxDir, ...explicitAllowedDirs].map((dir) => safeRealpathSync(dir));
  const isAllowed = allowedRoots.some((root) => isPathInsideDir(realTargetPath, root));

  if (!isAllowed) {
    throw new Error(
      `安全拦截：待外发附件路径 "${candidatePath}" 超出允许的安全目录边界（仅允许附件沙箱目录或 MCP_ALLOWED_ATTACHMENT_DIRS 显式授权目录）`
    );
  }

  return realTargetPath;
}
