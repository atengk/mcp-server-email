/**
 * 执行策略 (Execution Policy)、收件人护栏 (Recipient Guard) 与邮件头/附件大小安全守卫
 *
 * @author Ateng
 * @since 2026-12-23
 */
import fs from "node:fs";
import type {
  AccountProfile,
  ActionCategory,
  ExecutionPolicyMode,
  OutboundAttachment,
} from "../types/index.js";

/**
 * 判断指定动作分类在当前执行策略下是否被允许
 *
 * @param policy 执行策略模式
 * @param category 工具动作安全分类
 * @returns 是否允许执行
 */
export function isActionAllowed(
  policy: ExecutionPolicyMode,
  category: ActionCategory
): boolean {
  if (policy === "full") {
    return true;
  }
  if (policy === "draft_only") {
    return category !== "send";
  }
  // read_only 模式仅允许只读查询与附件落盘下载
  return category === "read" || category === "download";
}

/**
 * 判断某动作分类在当前所有已配置账户中是否至少对一个账户可用
 *
 * 用于 MCP tools/list 可见性裁剪：全局不可用时直接隐藏工具，避免 LLM 反复试错并节省 Schema Token。
 *
 * @param category 工具动作分类
 * @param accounts 已配置账户列表
 * @param globalPolicy 全局默认执行策略
 * @returns 是否应在 tools/list 中注册暴露
 */
export function isToolVisibleForAccounts(
  category: ActionCategory,
  accounts: AccountProfile[],
  globalPolicy: ExecutionPolicyMode
): boolean {
  if (accounts.length === 0) {
    return isActionAllowed(globalPolicy, category);
  }
  return accounts.some((acc) => {
    const effective = acc.policyMode || globalPolicy;
    return isActionAllowed(effective, category);
  });
}

/**
 * 在服务执行层强制断言当前策略允许执行目标动作（防工具缓存绕过的二次硬拦截）
 *
 * @param policy 当前生效执行策略
 * @param category 动作安全分类
 * @param actionName 动作或工具名称
 * @param accountId 可选账户标识
 * @throws Error 当策略禁止该动作时
 */
export function assertActionAllowed(
  policy: ExecutionPolicyMode,
  category: ActionCategory,
  actionName: string,
  accountId?: string
): void {
  if (isActionAllowed(policy, category)) {
    return;
  }

  const scope = accountId ? `账户 "${accountId}"` : "当前服务";
  if (policy === "read_only") {
    throw new Error(
      `安全策略拦截：${scope} 处于只读模式 (read_only)，禁止执行变更或外发操作 "${actionName}"`
    );
  }
  throw new Error(
    `安全策略拦截：${scope} 处于草稿模式 (draft_only)，禁止直接外发操作 "${actionName}"，请改用 create_draft 保存草稿供人工审阅`
  );
}

/**
 * 校验邮件头字段不包含 CR/LF 或空字节，防范 SMTP Header Injection 攻击
 *
 * @param fieldName 字段名称
 * @param value 单值或字符串数组
 * @throws Error 当检测到换行符或空字节注入时
 */
export function assertNoHeaderInjection(
  fieldName: string,
  value: string | string[] | undefined
): void {
  if (value === undefined) return;
  const list = Array.isArray(value) ? value : [value];
  for (const item of list) {
    if (typeof item !== "string") continue;
    if (/[\r\n\0]/.test(item)) {
      throw new Error(
        `安全拦截：邮件头字段 "${fieldName}" 包含非法换行符或空字节，疑似 Header Injection`
      );
    }
  }
}

/**
 * 校验单封邮件所有外部可控头部及附件 MIME 元数据不包含 CR/LF 或空字节，防范 SMTP / MIME Header Injection
 *
 * @param options 发信选项
 * @param from 可选发件人地址
 * @throws Error 当任一头部或附件字段检测到换行符或空字节注入时
 */
export function assertSafeEmailHeaders(
  options: {
    to?: string | string[];
    cc?: string | string[];
    bcc?: string | string[];
    subject?: string;
    inReplyTo?: string;
    references?: string | string[];
    messageId?: string;
    attachments?: OutboundAttachment[];
  },
  from?: string
): void {
  assertNoHeaderInjection("from", from);
  assertNoHeaderInjection("to", options.to);
  assertNoHeaderInjection("cc", options.cc);
  assertNoHeaderInjection("bcc", options.bcc);
  assertNoHeaderInjection("subject", options.subject);
  assertNoHeaderInjection("inReplyTo", options.inReplyTo);
  assertNoHeaderInjection("references", options.references);
  assertNoHeaderInjection("messageId", options.messageId);

  if (options.attachments) {
    for (let i = 0; i < options.attachments.length; i++) {
      const att = options.attachments[i];
      assertNoHeaderInjection(`attachments[${i}].filename`, att.filename);
      assertNoHeaderInjection(`attachments[${i}].contentType`, att.contentType);
      assertNoHeaderInjection(`attachments[${i}].encoding`, att.encoding);
    }
  }
}

/**
 * 统一解析账户的默认发件人展示地址
 *
 * @param account 邮箱账户画像
 * @returns 规范化的发件人地址字符串
 */
export function resolveAccountFromAddress(account: AccountProfile): string {
  return (
    account.smtp?.from ||
    account.smtp?.user ||
    account.email ||
    "user@example.com"
  );
}

/**
 * 剥离 RFC 5322 地址项中的双引号显示名称片段（如 `"<fake@ok.com>" <real@evil.com>`）
 *
 * 防止攻击者将合法域名邮箱伪装在引号显示名内的尖括号中绕过白名单检查。
 */
function stripQuotedDisplayNames(rawPart: string): string {
  let out = "";
  let inQuotes = false;
  for (let i = 0; i < rawPart.length; i++) {
    const ch = rawPart[i];
    if (ch === "\\" && inQuotes && i + 1 < rawPart.length) {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      out += ch;
    }
  }
  return out.trim();
}

/**
 * 从可能包含显示名称和逗号分隔的字符串/数组中解析出标准化纯邮箱地址列表
 *
 * 严格遵循 RFC 5322：先剥离引号内显示名称，再解析真实尖括号地址，彻底阻断引号伪造尖括号白名单绕过。
 *
 * @param input 原始地址字符串或数组，如 "Alice <a@example.com>, b@example.com"
 * @returns 去重后的小写纯邮箱地址数组
 * @throws Error 当检测到多重尖括号等畸形欺骗地址时
 */
export function parseRecipientEmails(input?: string | string[]): string[] {
  if (!input) return [];

  const rawItems = Array.isArray(input) ? input : [input];
  const emails: string[] = [];

  for (const raw of rawItems) {
    if (!raw || typeof raw !== "string") continue;

    // 兼容按逗号或分号分隔的多收件人，同时忽略双引号内部逗号与转义引号
    const parts: string[] = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === "\\" && inQuotes && i + 1 < raw.length) {
        current += ch + raw[i + 1];
        i++;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        current += ch;
      } else if (!inQuotes && (ch === "," || ch === ";")) {
        parts.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
    if (current.trim()) {
      parts.push(current.trim());
    }

    for (const part of parts) {
      const unquoted = stripQuotedDisplayNames(part);
      if (!unquoted) continue;

      const angleMatches = Array.from(unquoted.matchAll(/<([^<>]*)>/g));
      if (angleMatches.length > 1) {
        throw new Error(`发信参数校验失败：检测到包含多个尖括号地址的畸形收件人 "${part}"`);
      }

      let addr: string;
      if (angleMatches.length === 1) {
        // 确保尖括号之后不存在额外未配对尖括号
        const remainder = unquoted.replace(/<[^<>]*>/, "");
        if (remainder.includes("<") || remainder.includes(">")) {
          throw new Error(`发信参数校验失败：收件人地址尖括号未正确闭合 "${part}"`);
        }
        addr = angleMatches[0][1].trim().toLowerCase();
      } else {
        if (unquoted.includes("<") || unquoted.includes(">")) {
          throw new Error(`发信参数校验失败：收件人地址包含非法尖括号 "${part}"`);
        }
        addr = unquoted.trim().toLowerCase();
      }

      if (addr) {
        emails.push(addr);
      }
    }
  }

  return Array.from(new Set(emails));
}

/**
 * 校验单个邮箱地址是否命中收件人域名白名单
 *
 * 规则：
 * - "example.com" 精确匹配 @example.com；
 * - ".example.com" 匹配 @example.com 及其任意子域名（如 @sub.example.com）。
 *
 * @param email 标准化小写邮箱地址
 * @param allowedDomains 允许的域名白名单
 * @returns 是否通过白名单校验
 */
export function isRecipientDomainAllowed(email: string, allowedDomains: string[]): boolean {
  if (allowedDomains.length === 0) {
    return true;
  }

  const atIndex = email.lastIndexOf("@");
  if (atIndex === -1 || atIndex === email.length - 1) {
    return false;
  }
  const domain = email.slice(atIndex + 1).toLowerCase();

  for (const rawRule of allowedDomains) {
    const rule = rawRule.trim().toLowerCase().replace(/^@/, "");
    if (!rule) continue;
    if (rule.startsWith(".")) {
      const root = rule.slice(1);
      if (domain === root || domain.endsWith(rule)) {
        return true;
      }
    } else if (domain === rule) {
      return true;
    }
  }

  return false;
}

/**
 * 执行外发收件人护栏校验 (Recipient Guard)：非空检查、总数上限与域名白名单
 *
 * @param recipients to/cc/bcc 收件人参数
 * @param guard 护栏限制配置
 * @returns 校验通过的全部收件人纯邮箱列表
 * @throws Error 当缺少收件人、超出数量上限或命中非法域名时
 */
export function validateRecipients(
  recipients: {
    to?: string | string[];
    cc?: string | string[];
    bcc?: string | string[];
  },
  guard: {
    maxRecipients: number;
    allowedDomains: string[];
    requireTo?: boolean;
  }
): string[] {
  const toEmails = parseRecipientEmails(recipients.to);
  const ccEmails = parseRecipientEmails(recipients.cc);
  const bccEmails = parseRecipientEmails(recipients.bcc);

  if (guard.requireTo !== false && toEmails.length === 0) {
    throw new Error("发信参数校验失败：必须指定至少一个有效的收件人邮箱地址 (to)");
  }

  const allRecipients = Array.from(new Set([...toEmails, ...ccEmails, ...bccEmails]));

  if (allRecipients.length > guard.maxRecipients) {
    throw new Error(
      `安全策略拦截：收件人总数 (${allRecipients.length}) 超出最大允许上限 (${guard.maxRecipients})`
    );
  }

  for (const email of allRecipients) {
    if (!/^[^\s<>@,;:"'()[\]]+@[^\s<>@,;:"'()[\]]+$/.test(email)) {
      throw new Error(`发信参数校验失败：无效的邮箱地址格式 "${email}"`);
    }
    if (!isRecipientDomainAllowed(email, guard.allowedDomains)) {
      throw new Error(
        `安全策略拦截：收件人 "${email}" 不在允许的外发域名白名单 (${guard.allowedDomains.join(", ")}) 内`
      );
    }
  }

  return allRecipients;
}

/**
 * 计算并校验单封外发邮件所有附件的总字节大小（同时支持本地路径附件与内存 Buffer/字符串附件）
 *
 * @param attachments 已过路径白名单的附件列表
 * @param maxTotalBytes 允许的最大总字节数
 * @throws Error 当单个文件无法读取或总大小超出上限时
 */
export function validateOutboundAttachmentsSize(
  attachments: OutboundAttachment[] | undefined,
  maxTotalBytes: number
): void {
  if (!attachments || attachments.length === 0) {
    return;
  }

  let totalBytes = 0;

  for (const att of attachments) {
    if (att.path) {
      const stat = fs.statSync(att.path);
      totalBytes += stat.size;
    } else if (att.content !== undefined) {
      if (Buffer.isBuffer(att.content)) {
        totalBytes += att.content.byteLength;
      } else if (typeof att.content === "string") {
        const encoding =
          att.encoding && att.encoding.toLowerCase() === "base64" ? "base64" : "utf-8";
        totalBytes += Buffer.byteLength(att.content, encoding);
      }
    }

    if (totalBytes > maxTotalBytes) {
      const limitMb = (maxTotalBytes / (1024 * 1024)).toFixed(1);
      throw new Error(
        `安全策略拦截：外发附件总大小超出单封最大限制 (${limitMb} MB)`
      );
    }
  }
}
