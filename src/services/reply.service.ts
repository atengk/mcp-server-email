/**
 * 邮件会话回复与线程关系维护服务
 *
 * 优先尊重 RFC 5322 Reply-To 头，兼容中英文回复主题去重，并支持可选原文引用与 Sent 归档。
 *
 * @author Ateng
 * @since 2026-10-08
 */
import type { AccountProfile, OutboundAttachment, SendEmailOptions } from "../types/index.js";
import type { OutboundPathGuardOptions } from "./attachment-sandbox.js";
import {
  escapeHtmlText,
  extractEmbeddableHtmlFragment,
  stripMarkdownSyntax,
} from "./content-purifier.js";
import type { ImapService } from "./imap.service.js";
import { resolveAccountFromAddress } from "./policy-guard.js";
import type { SmtpService } from "./smtp.service.js";
import { archiveSentIfEnabled } from "./workflow.service.js";

/**
 * 邮件回复入参选项
 */
export interface ReplyEmailOptions {
  /** 被回复原邮件的 UID */
  originalUid: number;
  /** 原邮件所在邮箱（默认 INBOX） */
  mailbox?: string;
  /** 纯文本正文内容 */
  text?: string;
  /** HTML 格式正文内容 */
  html?: string;
  /** 是否全员回复（包含原邮件抄送人） */
  replyAll?: boolean;
  /** 是否在回复正文末尾附加原邮件引用块（默认 false） */
  includeQuote?: boolean;
  /** 附件清单 */
  attachments?: OutboundAttachment[];
}

/**
 * 邮件回复响应结果
 */
export interface ReplyEmailResult {
  /** 新发出的邮件 Message-ID */
  messageId: string;
  /** 投递成功的收件地址列表 */
  accepted: string[];
  /** 关联回复原邮件 Message-ID */
  inReplyTo?: string;
  /** 关联会话引用链 Message-ID 集合 */
  references?: string[];
  /** 主收件人地址 */
  to: string;
  /** 抄送地址列表 */
  cc?: string[];
  /** 最终回复邮件主题 */
  subject: string;
  /** 是否已同步归档至 Sent */
  savedToSent?: boolean;
  /** 非致命告警信息 */
  warning?: string;
}

/**
 * 从可能包含显示名称的邮箱字符串中提取纯邮箱地址
 *
 * @param input 原始地址字符串，如 "User <user@example.com>" 或 "user@example.com"
 * @returns 规范化的纯邮箱地址
 */
export function extractEmailAddress(input: string): string {
  const match = input.match(/<([^>]+)>/);
  if (match && match[1]) {
    return match[1].trim().toLowerCase();
  }
  return input.trim().toLowerCase();
}

/**
 * 格式化回复邮件主题，自动规整中英文 Re:/回复： 前缀且避免多重重复
 *
 * @param subject 原始邮件主题
 * @returns 规整后的回复邮件主题
 */
export function formatReplySubject(subject: string): string {
  const cleanSubject = (subject || "").trim();
  if (/^(?:re|回复|答复)\s*[:：]\s*/i.test(cleanSubject)) {
    return cleanSubject;
  }
  return `Re: ${cleanSubject || "(无主题)"}`;
}

/**
 * 构造回复原邮件的纯文本与 HTML 引用块
 *
 * 纯文本优先使用原信纯文本（缺省时剥离 Markdown 符号，杜绝裸露 ###/**）；
 * 若调用方传入了 html 或原信包含 html，则同步生成保留原排版的富文本 HTML 引用。
 */
function appendReplyQuote(
  userText: string | undefined,
  userHtml: string | undefined,
  original: {
    from: string;
    date: string;
    bodyMarkdown?: string;
    text?: string;
    html?: string;
  }
): { text?: string; html?: string } {
  const plainSnippet = (
    original.text?.trim() ||
    stripMarkdownSyntax(original.bodyMarkdown || "")
  ).trim();
  const embeddableOriginalHtml = original.html
    ? extractEmbeddableHtmlFragment(original.html)
    : "";

  if (!plainSnippet && !embeddableOriginalHtml) {
    return { text: userText, html: userHtml };
  }

  const quotedLines = plainSnippet
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const textQuote = `\n\n--- 原始邮件 ---\n发件人: ${original.from}\n时间: ${original.date}\n\n${quotedLines}`;
  const text = `${userText || ""}${textQuote}`.trim();

  let html = userHtml;
  if (userHtml || embeddableOriginalHtml) {
    const topHtml =
      userHtml ||
      (userText
        ? `<p>${escapeHtmlText(userText.trim()).replace(/\n/g, "<br/>")}</p>`
        : "");
    const escapedFrom = escapeHtmlText(original.from);
    const escapedDate = escapeHtmlText(original.date);
    const quoteBodyHtml =
      embeddableOriginalHtml ||
      `<p>${escapeHtmlText(plainSnippet).replace(/\n/g, "<br/>")}</p>`;
    html = `${topHtml}<hr/><blockquote style="margin:0;padding-left:12px;border-left:2px solid #ccc;color:#555;"><p><strong>发件人:</strong> ${escapedFrom}<br/><strong>时间:</strong> ${escapedDate}</p>${quoteBodyHtml}</blockquote>`;
  }
  return { text, html };
}

/**
 * 执行邮件会话回复逻辑，自动构建 RFC 线程关系与收件人拓扑
 *
 * @param options 回复选项
 * @param account 发送账户画像
 * @param imapService IMAP 查询服务实例
 * @param smtpService SMTP 发送服务实例
 * @param saveToSent 是否在发送后归档至 Sent（默认 false）
 * @returns 最终外发结果
 */
export async function replyEmail(
  options: ReplyEmailOptions,
  account: AccountProfile,
  imapService: ImapService,
  smtpService: SmtpService,
  saveToSent = false,
  outboundGuard?: OutboundPathGuardOptions & { maxOutboundAttachmentsBytes?: number }
): Promise<ReplyEmailResult> {
  // 1. 获取原邮件详情与头信息（开启引用时按需带出受 100KB 保护的原 text/html 保持排版保真）
  const mailbox = options.mailbox || "INBOX";
  const original = options.includeQuote
    ? await imapService.getEmailDetail(options.originalUid, mailbox, { includeRaw: true })
    : await imapService.getEmailDetail(options.originalUid, mailbox);

  if (!original) {
    throw new Error(`未找到 UID 为 ${options.originalUid} 的原始邮件`);
  }

  // 2. 优先遵循 RFC 5322 Reply-To，缺省回退至原发件人 From
  const to =
    original.replyToAddress ||
    original.fromAddress ||
    extractEmailAddress(original.from);

  // 3. 构建全员回复 (replyAll) 抄送人列表，自动排除自身与主收件人
  let cc: string[] | undefined;
  if (options.replyAll) {
    const selfAddresses = new Set<string>();
    if (account.email) selfAddresses.add(account.email.toLowerCase());
    if (account.smtp?.user) selfAddresses.add(account.smtp.user.toLowerCase());
    if (account.imap?.user) selfAddresses.add(account.imap.user.toLowerCase());
    if (account.smtp?.from) selfAddresses.add(extractEmailAddress(account.smtp.from));

    const allOriginalRecipients = [
      ...(original.to || []),
      ...(original.cc || []),
      ...(original.fromAddress ? [original.fromAddress] : []),
    ];
    const ccSet = new Set<string>();

    for (const raw of allOriginalRecipients) {
      const email = extractEmailAddress(raw);
      if (email && email !== to && !selfAddresses.has(email)) {
        ccSet.add(email);
      }
    }

    if (ccSet.size > 0) {
      cc = Array.from(ccSet);
    }
  }

  // 4. 组装会话线程标识 (In-Reply-To & References) 与主题
  const inReplyTo = original.messageId;
  const references: string[] = original.references ? [...original.references] : [];
  if (original.messageId && !references.includes(original.messageId)) {
    references.push(original.messageId);
  }

  const subject = formatReplySubject(original.subject);

  // 5. 按需附加原邮件引用块
  const body = options.includeQuote
    ? appendReplyQuote(options.text, options.html, original)
    : { text: options.text, html: options.html };

  const sendOptions: SendEmailOptions = {
    to,
    cc,
    subject,
    text: body.text,
    html: body.html,
    attachments: options.attachments,
    inReplyTo,
    references: references.length > 0 ? references : undefined,
  };

  // 6. 调用 SMTP 服务外发回复邮件
  const sendResult = await smtpService.sendEmail(sendOptions);

  // 7. 若开启 saveToSent，将已发副本非阻塞归档至 Sent
  const from = resolveAccountFromAddress(account);
  const archive = await archiveSentIfEnabled(
    { ...sendOptions, messageId: sendResult.messageId },
    from,
    imapService,
    saveToSent,
    outboundGuard
  );

  return {
    messageId: sendResult.messageId,
    accepted: sendResult.accepted,
    inReplyTo,
    references: references.length > 0 ? references : undefined,
    to,
    cc,
    subject,
    savedToSent: archive.savedToSent,
    warning: archive.warning,
  };
}
