/**
 * 邮件高阶工作流服务：邮件转发、回复草稿构造、草稿安全发送与 Sent 自动归档
 *
 * @author Ateng
 * @since 2026-12-23
 */
import type {
  AccountProfile,
  CreateDraftResult,
  ForwardEmailOptions,
  ForwardEmailResult,
  OutboundAttachment,
  SendDraftResult,
  SendEmailOptions,
} from "../types/index.js";
import type { OutboundPathGuardOptions } from "./attachment-sandbox.js";
import {
  escapeHtmlText,
  extractEmbeddableHtmlFragment,
  purifyEmailBody,
  stripMarkdownSyntax,
} from "./content-purifier.js";
import type { ImapService } from "./imap.service.js";
import { formatSafeError, logger } from "./logger.js";
import { buildRawMimeMessage } from "./mailbox-resolver.js";
import { parseRecipientEmails, resolveAccountFromAddress } from "./policy-guard.js";
import { extractEmailAddress, formatReplySubject } from "./reply.service.js";
import type { SmtpService } from "./smtp.service.js";

/**
 * 格式化转发邮件主题，避免多重叠加 Fwd:/Fw:/转发： 前缀
 *
 * @param subject 原始邮件主题
 * @returns 规整后的转发主题
 */
export function formatForwardSubject(subject: string): string {
  const cleanSubject = (subject || "").trim();
  if (/^(?:fwd|fw|转发)\s*[:：]\s*/i.test(cleanSubject)) {
    return cleanSubject;
  }
  return `Fwd: ${cleanSubject || "(无主题)"}`;
}

/**
 * 当账户启用了 saveToSent 时，将已通过 SMTP 发出的邮件非致命归档至 IMAP Sent 文件夹
 *
 * @param options 已发邮件载荷（含最终 messageId）
 * @param from 发件人地址
 * @param imapService IMAP 服务实例（无 IMAP 配置时自动跳过）
 * @param saveToSent 是否开启归档
 * @returns 归档结果与可选非致命告警
 */
export async function archiveSentIfEnabled(
  options: SendEmailOptions,
  from: string,
  imapService: ImapService | undefined,
  saveToSent: boolean,
  guardOptions?: OutboundPathGuardOptions & { maxOutboundAttachmentsBytes?: number }
): Promise<{ savedToSent?: boolean; warning?: string }> {
  if (!saveToSent) {
    return {};
  }
  if (!imapService) {
    return {
      savedToSent: false,
      warning: "已启用 saveToSent，但当前账户未配置 IMAP 通道，已跳过归档至已发送文件夹",
    };
  }

  try {
    const { raw } = await buildRawMimeMessage(options, from, guardOptions);
    await imapService.appendToSent(raw);
    return { savedToSent: true };
  } catch (err: unknown) {
    const warning = `邮件已成功发出，但归档至 Sent 文件夹失败: ${formatSafeError(err)}`;
    logger.warn(warning);
    return { savedToSent: false, warning };
  }
}

/**
 * 转发既有邮件（默认内存流携带原附件与正文引用块，不触碰本地磁盘，叠加全套外发安全护栏）
 *
 * @param options 转发选项
 * @param account 账户画像
 * @param imapService IMAP 服务
 * @param smtpService SMTP 服务
 * @param saveToSent 是否归档至 Sent
 * @returns 转发结果
 */
export async function forwardEmail(
  options: ForwardEmailOptions,
  account: AccountProfile,
  imapService: ImapService,
  smtpService: SmtpService,
  saveToSent = false,
  outboundGuard?: OutboundPathGuardOptions & { maxOutboundAttachmentsBytes?: number }
): Promise<ForwardEmailResult> {
  const mailbox = options.mailbox || "INBOX";
  const original = await imapService.getRawMessageWithAttachments(options.originalUid, mailbox);

  const subject = formatForwardSubject(original.subject);
  const purifiedOriginal = purifyEmailBody(original.text, original.html);
  // 纯文本转发优先使用原信纯文本，缺失时剥离 Markdown 标记符避免裸露 ### / **
  const plainOriginalBody =
    original.text?.trim() || stripMarkdownSyntax(purifiedOriginal.content);

  const headerLines = [
    "---------- 转发邮件 ----------",
    `发件人: ${original.from}`,
    `日期: ${original.date}`,
    `主题: ${original.subject}`,
    `收件人: ${original.to.join(", ") || "(无)"}`,
  ];
  if (original.cc.length > 0) {
    headerLines.push(`抄送: ${original.cc.join(", ")}`);
  }

  const forwardedTextBlock = `${headerLines.join("\n")}\n\n${plainOriginalBody}`;
  const text = options.text
    ? `${options.text.trim()}\n\n${forwardedTextBlock}`
    : forwardedTextBlock;

  // 若调用方传入了 html 或原信本身包含 html，均生成保留原富文本排版的 HTML 转发正文
  let html = options.html;
  const embeddableOriginalHtml = original.html
    ? extractEmbeddableHtmlFragment(original.html)
    : "";
  if (options.html || embeddableOriginalHtml) {
    const topHtml =
      options.html ||
      (options.text
        ? `<p>${escapeHtmlText(options.text.trim()).replace(/\n/g, "<br/>")}</p>`
        : "");
    const headerHtml = headerLines.map((l) => escapeHtmlText(l)).join("<br/>");
    const bodyHtml =
      embeddableOriginalHtml ||
      `<p>${escapeHtmlText(plainOriginalBody).replace(/\n/g, "<br/>")}</p>`;
    html = `${topHtml}<hr/><div style="color:#555;font-size:13px;line-height:1.6;margin-bottom:12px;">${headerHtml}</div><div>${bodyHtml}</div>`;
  }

  // 选择原邮件附件（默认全部携带；支持 includeAttachments=false 或 attachmentIds 子集筛选）
  const shouldIncludeOriginalAttachments = options.includeAttachments !== false;
  const forwardedAttachmentList: OutboundAttachment[] = [];
  const forwardedAttachmentNames: string[] = [];

  if (shouldIncludeOriginalAttachments && original.attachments.length > 0) {
    const idFilter =
      options.attachmentIds && options.attachmentIds.length > 0
        ? new Set(options.attachmentIds.map((id) => String(id)))
        : null;

    for (const att of original.attachments) {
      if (idFilter && !idFilter.has(att.id) && !idFilter.has(att.filename)) {
        continue;
      }
      forwardedAttachmentList.push({
        filename: att.filename,
        content: att.content,
        contentType: att.contentType,
      });
      forwardedAttachmentNames.push(att.filename);
    }
  }

  const combinedAttachments: OutboundAttachment[] = [
    ...forwardedAttachmentList,
    ...(options.attachments || []),
  ];

  const sendOptions: SendEmailOptions = {
    to: options.to,
    cc: options.cc,
    bcc: options.bcc,
    subject,
    text,
    html,
    attachments: combinedAttachments.length > 0 ? combinedAttachments : undefined,
  };

  const sendResult = await smtpService.sendEmail(sendOptions);

  const from = resolveAccountFromAddress(account);
  const archive = await archiveSentIfEnabled(
    { ...sendOptions, messageId: sendResult.messageId },
    from,
    imapService,
    saveToSent,
    outboundGuard
  );

  const ccList = parseRecipientEmails(options.cc);
  return {
    messageId: sendResult.messageId,
    accepted: sendResult.accepted,
    to: parseRecipientEmails(options.to),
    cc: ccList.length > 0 ? ccList : undefined,
    subject,
    forwardedAttachments: forwardedAttachmentNames,
    savedToSent: archive.savedToSent,
    warning: archive.warning,
  };
}

/**
 * 基于既有邮件构造回复草稿 (Reply Draft)，自动填充 In-Reply-To / References 与收件人
 *
 * @param options 草稿选项（包含 replyToUid）
 * @param account 账户画像
 * @param imapService IMAP 服务
 * @returns 创建草稿结果（含新草稿 UID）
 */
export async function createReplyDraft(
  options: {
    replyToUid: number;
    mailbox?: string;
    replyAll?: boolean;
    to?: string | string[];
    cc?: string | string[];
    bcc?: string | string[];
    subject?: string;
    text?: string;
    html?: string;
    attachments?: OutboundAttachment[];
  },
  account: AccountProfile,
  imapService: ImapService
): Promise<CreateDraftResult> {
  const original = await imapService.getEmailDetail(
    options.replyToUid,
    options.mailbox || "INBOX"
  );

  const defaultTo =
    original.replyToAddress ||
    original.fromAddress ||
    extractEmailAddress(original.from);
  const to = options.to || defaultTo;

  let cc = options.cc;
  if (!cc && options.replyAll) {
    const selfAddresses = new Set<string>();
    if (account.email) selfAddresses.add(account.email.toLowerCase());
    if (account.smtp?.user) selfAddresses.add(account.smtp.user.toLowerCase());
    if (account.imap?.user) selfAddresses.add(account.imap.user.toLowerCase());
    if (account.smtp?.from) selfAddresses.add(extractEmailAddress(account.smtp.from));

    const toSet = new Set(parseRecipientEmails(to));
    const ccSet = new Set<string>();
    const allOriginalParticipants = [
      ...(original.to || []),
      ...(original.cc || []),
      ...(original.fromAddress ? [original.fromAddress] : []),
    ];
    for (const raw of allOriginalParticipants) {
      const email = extractEmailAddress(raw);
      if (email && !toSet.has(email) && !selfAddresses.has(email)) {
        ccSet.add(email);
      }
    }
    if (ccSet.size > 0) {
      cc = Array.from(ccSet);
    }
  }

  const inReplyTo = original.messageId;
  const references: string[] = original.references ? [...original.references] : [];
  if (original.messageId && !references.includes(original.messageId)) {
    references.push(original.messageId);
  }

  const subject = options.subject || formatReplySubject(original.subject);
  const from = resolveAccountFromAddress(account);

  return imapService.createDraft(
    {
      to,
      cc,
      bcc: options.bcc,
      subject,
      text: options.text,
      html: options.html,
      attachments: options.attachments,
      inReplyTo,
      references: references.length > 0 ? references : undefined,
    },
    from
  );
}

/**
 * 发送草稿箱中的指定草稿（复用全套外发安全护栏，发送成功后将原草稿软移至 Trash，严守 ADR-0014 零 EXPUNGE）
 *
 * @param options 目标草稿 UID 与所在文件夹
 * @param account 账户画像
 * @param imapService IMAP 服务
 * @param smtpService SMTP 服务
 * @param saveToSent 是否归档至 Sent
 * @returns 发送草稿结果
 */
export async function sendDraft(
  options: { uid: number; mailbox?: string },
  account: AccountProfile,
  imapService: ImapService,
  smtpService: SmtpService,
  saveToSent = false,
  outboundGuard?: OutboundPathGuardOptions & { maxOutboundAttachmentsBytes?: number }
): Promise<SendDraftResult> {
  const draftMailbox = options.mailbox || "drafts";
  const draft = await imapService.getRawMessageWithAttachments(options.uid, draftMailbox);

  const toList = parseRecipientEmails(draft.to);
  if (toList.length === 0) {
    throw new Error(
      `草稿 (UID: ${options.uid}) 未设置任何有效收件人 (to)，请先通过 update_draft 补充收件人后再发送`
    );
  }

  const attachments: OutboundAttachment[] | undefined =
    draft.attachments.length > 0
      ? draft.attachments.map((att) => ({
          filename: att.filename,
          content: att.content,
          contentType: att.contentType,
        }))
      : undefined;

  const sendOptions: SendEmailOptions = {
    to: draft.to,
    cc: draft.cc.length > 0 ? draft.cc : undefined,
    bcc: draft.bcc.length > 0 ? draft.bcc : undefined,
    subject: draft.subject,
    text: draft.text,
    html: draft.html,
    attachments,
    inReplyTo: draft.inReplyTo,
    references: draft.references,
  };

  // 完整经过 SmtpService 的收件人域名白名单、上限、头防注入与附件总大小护栏
  const sendResult = await smtpService.sendEmail(sendOptions);

  const warnings: string[] = [];

  // 可选归档至 Sent
  const from = resolveAccountFromAddress(account);
  const archive = await archiveSentIfEnabled(
    { ...sendOptions, messageId: sendResult.messageId },
    from,
    imapService,
    saveToSent,
    outboundGuard
  );
  if (archive.warning) {
    warnings.push(archive.warning);
  }

  // 发送成功后严守 ADR-0003/ADR-0014：软移原草稿至 Trash，绝不调用 EXPUNGE
  let archivedToTrash = false;
  try {
    await imapService.moveEmail(options.uid, "trash", draft.mailbox);
    archivedToTrash = true;
  } catch (err: unknown) {
    const moveWarning = `草稿已成功发出，但将原草稿 (UID: ${options.uid}) 移入回收站失败: ${formatSafeError(err)}`;
    logger.warn(moveWarning, { accountId: account.id, uid: options.uid });
    warnings.push(moveWarning);
  }

  const ccList = parseRecipientEmails(draft.cc);
  return {
    success: true,
    messageId: sendResult.messageId,
    accepted: sendResult.accepted,
    to: toList,
    cc: ccList.length > 0 ? ccList : undefined,
    subject: draft.subject,
    archivedToTrash,
    savedToSent: archive.savedToSent,
    warning: warnings.length > 0 ? warnings.join("；") : undefined,
  };
}
