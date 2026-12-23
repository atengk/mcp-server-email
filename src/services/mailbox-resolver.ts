/**
 * 特殊用途邮箱目录别名解析、MIME 结构附件检测、Preview 解码与 MIME 载荷构造
 *
 * @author Ateng
 * @since 2026-10-08
 */
import crypto from "node:crypto";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import { config } from "../config/index.js";
import type { SendEmailOptions } from "../types/index.js";
import {
  validateOutboundAttachmentPath,
  type OutboundPathGuardOptions,
} from "./attachment-sandbox.js";
import { decodeHtmlEntities } from "./content-purifier.js";
import {
  assertSafeEmailHeaders,
  validateOutboundAttachmentsSize,
} from "./policy-guard.js";

/**
 * 远程邮箱元数据项
 */
export interface MailboxItem {
  /** 物理邮箱路径，如 INBOX, [Gmail]/Drafts, 草稿箱 */
  path: string;
  /** 邮箱显示名称 */
  name?: string;
  /** RFC 6154 Special-Use 标志，如 \Drafts, \Trash, \Sent, \Inbox, \Archive, \Junk */
  specialUse?: string;
}

/**
 * IMAP BODYSTRUCTURE 节点结构（兼容 ImapFlow MessageStructureObject）
 */
export interface BodyStructureNode {
  type?: string;
  disposition?: string;
  id?: string;
  dispositionParameters?: Record<string, string>;
  parameters?: Record<string, string>;
  childNodes?: BodyStructureNode[];
}

/**
 * 将逻辑别名（inbox, drafts, trash, sent, archive, junk）映射为当前邮箱服务商的物理路径
 *
 * @param logicalAlias 逻辑别名或自定义目录名
 * @param availableMailboxes 服务端返回的物理邮箱列表
 * @returns 解析后的物理邮箱路径
 */
export function resolveSpecialMailbox(
  logicalAlias: string,
  availableMailboxes: Array<MailboxItem | string> = []
): string {
  const normalized = (logicalAlias || "").trim().toLowerCase();

  // 统一规整为 MailboxItem 标准模型
  const items: MailboxItem[] = availableMailboxes.map((m) => {
    if (typeof m === "string") {
      return { path: m, name: m };
    }
    return {
      path: m.path || "",
      name: m.name,
      specialUse: m.specialUse,
    };
  });

  // 1. 收件箱 (INBOX) 别名映射
  if (normalized === "inbox" || normalized === "收件箱") {
    const found = items.find(
      (m) =>
        m.specialUse?.toLowerCase() === "\\inbox" ||
        m.path?.toUpperCase() === "INBOX" ||
        m.name?.toUpperCase() === "INBOX"
    );
    return found ? found.path : "INBOX";
  }

  // 2. 草稿箱 (Drafts) 别名映射
  if (
    normalized === "drafts" ||
    normalized === "draft" ||
    normalized === "草稿箱" ||
    normalized === "草稿"
  ) {
    const bySpecialUse = items.find((m) => m.specialUse?.toLowerCase() === "\\drafts");
    if (bySpecialUse) return bySpecialUse.path;

    const byName = items.find((m) => {
      const p = m.path.toLowerCase();
      const n = (m.name || "").toLowerCase();
      return (
        p === "drafts" ||
        p === "草稿箱" ||
        p.endsWith("/drafts") ||
        n === "drafts" ||
        n === "草稿箱"
      );
    });
    if (byName) return byName.path;

    return "Drafts";
  }

  // 3. 回收站 (Trash) 别名映射
  if (
    normalized === "trash" ||
    normalized === "bin" ||
    normalized === "deleted" ||
    normalized === "已删除" ||
    normalized === "回收站" ||
    normalized === "废件箱"
  ) {
    const bySpecialUse = items.find((m) => m.specialUse?.toLowerCase() === "\\trash");
    if (bySpecialUse) return bySpecialUse.path;

    const byName = items.find((m) => {
      const p = m.path.toLowerCase();
      const n = (m.name || "").toLowerCase();
      return (
        p === "trash" ||
        p === "deleted messages" ||
        p === "deleted items" ||
        p === "已删除" ||
        p === "回收站" ||
        p.endsWith("/trash") ||
        p.endsWith("/bin") ||
        n === "trash" ||
        n === "已删除" ||
        n === "回收站"
      );
    });
    if (byName) return byName.path;

    return "Trash";
  }

  // 4. 已发送 (Sent) 别名映射
  if (
    normalized === "sent" ||
    normalized === "已发送" ||
    normalized === "sent messages" ||
    normalized === "sent items"
  ) {
    const bySpecialUse = items.find((m) => m.specialUse?.toLowerCase() === "\\sent");
    if (bySpecialUse) return bySpecialUse.path;

    const byName = items.find((m) => {
      const p = m.path.toLowerCase();
      const n = (m.name || "").toLowerCase();
      return (
        p === "sent" ||
        p === "sent messages" ||
        p === "sent items" ||
        p === "已发送" ||
        p.endsWith("/sent mail") ||
        p.endsWith("/sent") ||
        n === "sent" ||
        n === "已发送"
      );
    });
    if (byName) return byName.path;

    return "Sent";
  }

  // 5. 归档 (Archive) 别名映射
  if (normalized === "archive" || normalized === "归档" || normalized === "已归档") {
    const bySpecialUse = items.find(
      (m) =>
        m.specialUse?.toLowerCase() === "\\archive" || m.specialUse?.toLowerCase() === "\\all"
    );
    if (bySpecialUse) return bySpecialUse.path;

    const byName = items.find((m) => {
      const p = m.path.toLowerCase();
      const n = (m.name || "").toLowerCase();
      return (
        p === "archive" ||
        p === "归档" ||
        p === "已归档" ||
        p.endsWith("/archive") ||
        p.endsWith("/all mail") ||
        n === "archive" ||
        n === "归档"
      );
    });
    if (byName) return byName.path;

    return "Archive";
  }

  // 6. 垃圾邮件 (Junk / Spam) 别名映射
  if (
    normalized === "junk" ||
    normalized === "spam" ||
    normalized === "垃圾邮件" ||
    normalized === "垃圾箱"
  ) {
    const bySpecialUse = items.find((m) => m.specialUse?.toLowerCase() === "\\junk");
    if (bySpecialUse) return bySpecialUse.path;

    const byName = items.find((m) => {
      const p = m.path.toLowerCase();
      const n = (m.name || "").toLowerCase();
      return (
        p === "junk" ||
        p === "spam" ||
        p === "junk email" ||
        p === "junk e-mail" ||
        p === "垃圾邮件" ||
        p === "垃圾箱" ||
        p.endsWith("/spam") ||
        p.endsWith("/junk") ||
        n === "junk" ||
        n === "spam" ||
        n === "垃圾邮件"
      );
    });
    if (byName) return byName.path;

    return "Junk";
  }

  // 7. 尝试精确与不区分大小写匹配物理路径
  const exactMatch = items.find(
    (m) =>
      m.path.toLowerCase() === normalized ||
      (m.name && m.name.toLowerCase() === normalized)
  );
  if (exactMatch) {
    return exactMatch.path;
  }

  return logicalAlias;
}

/**
 * 递归分析 IMAP BODYSTRUCTURE 树，精准判断邮件是否包含真实附件
 *
 * 彻底避免将普通的 multipart/alternative（text/plain + text/html）或内联签名图（CID inline）误判为附件。
 *
 * @param structure IMAP BODYSTRUCTURE 根节点
 * @returns 是否包含真实附件
 */
export function hasRealAttachments(structure: BodyStructureNode | undefined | null): boolean {
  if (!structure) return false;

  const disposition = (structure.disposition || "").toLowerCase();
  const mimeType = (structure.type || "").toLowerCase();
  const filename =
    structure.dispositionParameters?.filename ||
    structure.parameters?.name ||
    "";

  // 1. 优先判定显式声明为 attachment 或内嵌 message/rfc822 (.eml) 的节点（防止对 .eml 子节点提前递归漏判）
  if (disposition === "attachment") {
    return true;
  }
  if (mimeType === "message/rfc822") {
    return true;
  }

  // 2. 递归遍历 multipart 等容器子节点
  if (Array.isArray(structure.childNodes) && structure.childNodes.length > 0) {
    return structure.childNodes.some((child) => hasRealAttachments(child));
  }

  // 3. 纯容器与常见正文文本节点非附件
  if (
    !mimeType ||
    mimeType.startsWith("multipart/") ||
    mimeType === "text/plain" ||
    mimeType === "text/html"
  ) {
    return false;
  }

  // 3. 带 Content-ID 的内联图片通常是签名 Logo 或内嵌图片，不视为独立附件
  if (disposition === "inline" && structure.id && mimeType.startsWith("image/")) {
    return false;
  }

  // 4. 其余带有文件名的非正文节点，或常见二进制文件载荷均视为附件
  if (filename.trim().length > 0) {
    return true;
  }

  if (
    (mimeType.startsWith("application/") &&
      mimeType !== "application/pgp-signature" &&
      mimeType !== "application/pkcs7-signature") ||
    mimeType.startsWith("audio/") ||
    mimeType.startsWith("video/")
  ) {
    return true;
  }

  return false;
}

/**
 * 归一化邮件主题用于线程关联降级匹配，剥离中英文回复与转发前缀
 *
 * @param subject 原始邮件主题
 * @returns 归一化后的主题核心文本
 */
export function normalizeSubjectForThread(subject: string): string {
  let clean = (subject || "").trim();
  const prefixRe = /^(?:(?:re|fwd|fw|回复|答复|转发)\s*[:：]\s*)+/i;
  while (prefixRe.test(clean)) {
    clean = clean.replace(prefixRe, "").trim();
  }
  return clean.replace(/\s+/g, " ").toLowerCase();
}

/**
 * 生成符合 RFC 5322 的唯一 Message-ID
 *
 * @param from 发件人字符串
 * @returns 带尖括号的 Message-ID
 */
export function generateMessageId(from: string): string {
  const domainMatch = from.match(/@([^>\s]+)/);
  const domain = domainMatch ? domainMatch[1].toLowerCase() : "mcp-server-email.local";
  return `<${crypto.randomUUID()}@${domain}>`;
}

/**
 * 使用 Nodemailer 纯内存流式传输器构建标准 RFC 822 MIME 数据 Buffer
 *
 * @param options 发信选项载荷
 * @param from 发件人地址
 * @param guardOptions 可选的附件看门狗与大小上限覆盖
 * @returns 编译后的二进制 MIME Buffer 与最终 Message-ID
 */
export async function buildRawMimeMessage(
  options: SendEmailOptions,
  from: string,
  guardOptions?: OutboundPathGuardOptions & { maxOutboundAttachmentsBytes?: number }
): Promise<{ raw: Buffer; messageId: string }> {
  // 1. 邮件头及附件 MIME 元数据防注入统一校验
  assertSafeEmailHeaders(options, from);

  // 2. 外发附件路径白名单与总大小校验
  let safeAttachments = options.attachments;
  if (options.attachments && options.attachments.length > 0) {
    safeAttachments = options.attachments.map((att) => {
      if (att.path) {
        const validated = validateOutboundAttachmentPath(att.path, guardOptions);
        return { ...att, path: validated };
      }
      return att;
    });

    const maxBytes =
      guardOptions?.maxOutboundAttachmentsBytes ??
      Math.floor(config.MCP_MAX_OUTBOUND_ATTACHMENTS_MB * 1024 * 1024);
    validateOutboundAttachmentsSize(safeAttachments, maxBytes);
  }

  const messageId = options.messageId || generateMessageId(from);

  const transport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
  });

  const mailOptions = {
    from,
    to: Array.isArray(options.to) ? options.to.join(", ") : options.to,
    cc: options.cc
      ? Array.isArray(options.cc)
        ? options.cc.join(", ")
        : options.cc
      : undefined,
    bcc: options.bcc
      ? Array.isArray(options.bcc)
        ? options.bcc.join(", ")
        : options.bcc
      : undefined,
    subject: options.subject,
    text: options.text,
    html: options.html,
    attachments: safeAttachments,
    inReplyTo: options.inReplyTo,
    references: options.references,
    messageId,
  };

  const info = await transport.sendMail(mailOptions);
  return {
    raw: info.message as Buffer,
    messageId: info.messageId || messageId,
  };
}

/**
 * 净化邮件正文文本并提取 150 字符 Preview 预览摘要
 *
 * @param raw 原始正文文本或 HTML 字符串或 Buffer
 * @param maxLength 最大摘要字数（默认 150 字符）
 * @returns 净化后的纯文本预览摘要
 */
export function extractPreviewSnippet(
  raw: string | Buffer | undefined,
  maxLength = 150
): string {
  if (!raw) return "";
  let text = typeof raw === "string" ? raw : raw.toString("utf-8");

  // 1. 去除注释、style 与 script 标签及其内部脚本/样式内容
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");

  // 2. 去除所有 HTML 结构标签
  text = text.replace(/<[^>]+>/g, " ");

  // 3. 完整 HTML 实体字符还原解码（含数字实体）
  text = decodeHtmlEntities(text);

  // 4. 压缩换行与多余空白符，保证 Preview 纯净单行紧凑
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return cleaned.slice(0, maxLength) + "...";
}

/**
 * 从 IMAP fetch 的 bodyParts 集合或 raw source 提取正文文本内容
 *
 * @param bodyParts 可选的 Map 形式的 bodyParts
 * @param source 可选的 raw source Buffer
 * @returns 提取的文本字符串
 */
export function parseBodyFromRawOrParts(
  bodyParts?: Map<string, Buffer>,
  source?: Buffer
): string {
  // 1. 优先尝试从 bodyParts 获取 TEXT 或第一正文分块
  if (bodyParts) {
    const textPart = bodyParts.get("TEXT") || bodyParts.get("1");
    if (textPart) {
      return textPart.toString("utf-8");
    }
  }

  // 2. 回退从 source 剥离邮件头提取正文前缀
  if (source) {
    const raw = source.toString("utf-8");
    const headerSplit = raw.indexOf("\r\n\r\n");
    if (headerSplit !== -1) {
      return raw.slice(headerSplit + 4);
    }
    const lfSplit = raw.indexOf("\n\n");
    if (lfSplit !== -1) {
      return raw.slice(lfSplit + 2);
    }
    return raw;
  }

  return "";
}

/**
 * 基于 mailparser 正确解码包含 Base64、Quoted-Printable 或 GBK/GB18030 等非 UTF-8 字符集的邮件预览摘要
 *
 * @param source IMAP 抓取的原始邮件前缀 Buffer
 * @param bodyParts 可选的 bodyParts Map 兜底
 * @param maxLength 最大摘要字数（默认 150 字符）
 * @returns 解码并清洗后的纯文本 Preview Snippet
 */
export async function decodePreviewFromSource(
  source?: Buffer,
  bodyParts?: Map<string, Buffer>,
  maxLength = 150
): Promise<string> {
  // 优先用 mailparser 解码标准 MIME 原始片段（原生支持 QP / Base64 / GBK / GB18030）
  if (source && source.byteLength > 0) {
    const headLatin = source.subarray(0, Math.min(source.byteLength, 512)).toString("latin1");
    const looksLikeRfcMime =
      /^(?:from|to|subject|date|content-type|content-transfer-encoding|mime-version|received|return-path)\s*:/im.test(
        headLatin
      );

    if (looksLikeRfcMime) {
      try {
        const parsed = await simpleParser(source);
        const decodedBody =
          (parsed.text && parsed.text.trim()) ||
          (typeof parsed.html === "string" && parsed.html.trim()) ||
          "";
        if (decodedBody) {
          return extractPreviewSnippet(decodedBody, maxLength);
        }
      } catch {
        // 截断的 MIME 片段解析异常时平滑降级到 bodyParts / 原始提取
      }
    }
  }

  const fallbackRaw = parseBodyFromRawOrParts(bodyParts, source);

  // 若回退分块疑似未解码的纯 Base64 密文块，尝试安全解码为 UTF-8 避免向 LLM 输出乱码噪声
  const compact = fallbackRaw.replace(/\s+/g, "");
  if (
    compact.length >= 64 &&
    compact.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(compact)
  ) {
    try {
      const decoded = Buffer.from(compact, "base64").toString("utf-8");
      if (decoded && !decoded.includes("\uFFFD")) {
        return extractPreviewSnippet(decoded, maxLength);
      }
    } catch {
      // 解码失败则回退原文本清洗
    }
  }

  return extractPreviewSnippet(fallbackRaw, maxLength);
}
