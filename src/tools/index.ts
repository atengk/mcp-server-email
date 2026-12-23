/**
 * MCP 17 大邮件核心工具定义、Tool Annotations 与执行策略调度注册
 *
 * @author Ateng
 * @since 2026-10-08
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { accountManager, type AccountManager } from "../services/account-manager.js";
import { formatSafeError } from "../services/logger.js";
import { resolveAccountFromAddress } from "../services/policy-guard.js";
import { replyEmail } from "../services/reply.service.js";
import {
  archiveSentIfEnabled,
  createReplyDraft,
  forwardEmail,
  sendDraft,
} from "../services/workflow.service.js";

/** 标准只读工具 Annotations */
const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** 本地受管沙箱下载 Annotations */
const DOWNLOAD_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** 幂等邮箱状态标记变更 Annotations */
const IDEMPOTENT_MUTATE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** 可逆文件夹迁移与草稿管理 Annotations */
const REVERSIBLE_WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/** 不可逆外部邮件投递 Annotations（触发客户端高优先级人工确认） */
const OUTBOUND_SEND_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/** 公共外发附件 Zod Schema */
const outboundAttachmentsSchema = z
  .array(
    z.object({
      filename: z.string().describe("附件文件名"),
      path: z
        .string()
        .optional()
        .describe("本地文件路径（严格受 Attachment Guard 白名单目录约束）"),
      content: z.string().optional().describe("附件文本内容或 Base64 编码字符串"),
      encoding: z.string().optional().describe("当传入 content 时的编码方式（如 base64、utf-8）"),
      contentType: z.string().optional().describe("MIME 类型"),
    })
  )
  .optional()
  .describe("附件列表");

/**
 * 构造脱敏后的 MCP 工具失败响应
 */
function buildErrorResult(prefix: string, err: unknown) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `${prefix}: ${formatSafeError(err)}` }],
  };
}

/**
 * 注册所有邮件相关的 MCP 工具到服务端实例（支持按 Execution Policy 动态裁剪可见工具）
 *
 * @param server McpServer 实例
 * @param manager 可选的账户与策略管理器，缺省使用全局 accountManager
 */
export function registerEmailTools(
  server: McpServer,
  manager: AccountManager = accountManager
): void {
  // 1. 列出可用邮箱账户画像（凭据脱敏）
  if (manager.isToolVisible("read")) {
    server.registerTool(
      "list_accounts",
      {
        description:
          "列出所有已配置的邮箱账户画像列表（凭据安全脱敏，隐藏密码），包含账户标识、邮箱地址、运行模式（full/send_only/receive_only）、生效执行策略（policyMode）、收发能力特性与默认账户标记",
        inputSchema: {},
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async () => {
        try {
          manager.assertActionAllowed("read", "list_accounts");
          const accounts = manager.listAccounts();
          return {
            content: [{ type: "text", text: JSON.stringify(accounts, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("获取账户列表失败", err);
        }
      }
    );

    // 2. 连通性自检与凭据体检工具
    server.registerTool(
      "verify_connection",
      {
        description:
          "验证指定或默认邮箱账户的网络连通性与认证凭据（支持全功能或纯发信模式，自动识别 SMTP 与 IMAP），返回网络握手与身份认证综合体检诊断报告",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时体检默认账户"),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("read", "verify_connection", args.account);
          const report = await manager.verifyConnection(args.account);
          return {
            content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("验证账户连接失败", err);
        }
      }
    );
  }

  // 3. 发送邮件工具
  if (manager.isToolVisible("send")) {
    server.registerTool(
      "send_email",
      {
        description:
          "发送电子邮件，支持纯文本、HTML 正文及文件附件；强制经过执行策略、收件人护栏、邮件头防注入与附件看门狗校验",
        inputSchema: {
          account: z.string().optional().describe("发信邮箱账户画像标识，缺省时使用默认账户"),
          to: z.union([z.string(), z.array(z.string())]).describe("收件人邮箱地址，单个或数组"),
          subject: z.string().describe("邮件主题"),
          text: z.string().optional().describe("纯文本正文内容"),
          html: z.string().optional().describe("HTML 格式正文内容"),
          cc: z.union([z.string(), z.array(z.string())]).optional().describe("抄送邮箱地址"),
          bcc: z.union([z.string(), z.array(z.string())]).optional().describe("密送邮箱地址"),
          attachments: outboundAttachmentsSchema,
        },
        annotations: OUTBOUND_SEND_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("send", "send_email", args.account);
          const account = manager.getAccount(args.account);
          const smtpService = manager.getSmtpService(args.account);
          const sendOptions = {
            to: args.to,
            subject: args.subject,
            text: args.text,
            html: args.html,
            cc: args.cc,
            bcc: args.bcc,
            attachments: args.attachments,
          };
          const result = await smtpService.sendEmail(sendOptions);

          const saveToSent = manager.getEffectiveSaveToSent(args.account);
          const from = resolveAccountFromAddress(account);
          const archive = await archiveSentIfEnabled(
            { ...sendOptions, messageId: result.messageId },
            from,
            saveToSent ? manager.getOptionalImapService(args.account) : undefined,
            saveToSent,
            manager.getOutboundGuardOptions()
          );

          const suffix = archive.warning ? `（警告: ${archive.warning}）` : "";
          return {
            content: [
              {
                type: "text",
                text: `邮件发送成功！MessageID: ${result.messageId}，已投递至: ${result.accepted.join(", ")}${suffix}`,
              },
            ],
          };
        } catch (err: unknown) {
          return buildErrorResult("发送邮件失败", err);
        }
      }
    );

    // 4. 会话回复工具
    server.registerTool(
      "reply_email",
      {
        description:
          "回复指定邮件，自动保持原生会话折叠树（优先 Reply-To、注入 In-Reply-To/References 邮件头、兼容中英文 Re:/回复：去重、支持 replyAll 与可选原邮件引用块）",
        inputSchema: {
          account: z.string().optional().describe("发送回复的邮箱账户画像标识，缺省时使用默认账户"),
          originalUid: z.number().int().positive().describe("被回复原邮件的唯一 UID 标识符"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("原邮件所在邮箱文件夹名称或别名，默认为 INBOX"),
          text: z.string().optional().describe("回复的纯文本正文内容"),
          html: z.string().optional().describe("回复的 HTML 格式正文内容"),
          replyAll: z
            .boolean()
            .optional()
            .default(false)
            .describe("是否全员回复（抄送除自身外的原邮件收件人与抄送人）"),
          includeQuote: z
            .boolean()
            .optional()
            .default(false)
            .describe("是否在正文末尾自动附加原邮件引用块，默认 false"),
          attachments: outboundAttachmentsSchema,
        },
        annotations: OUTBOUND_SEND_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("send", "reply_email", args.account);
          const account = manager.getAccount(args.account);
          const imapService = manager.getImapService(args.account);
          const smtpService = manager.getSmtpService(args.account);
          const saveToSent = manager.getEffectiveSaveToSent(args.account);

          const result = await replyEmail(
            {
              originalUid: args.originalUid,
              mailbox: args.mailbox,
              text: args.text,
              html: args.html,
              replyAll: args.replyAll,
              includeQuote: args.includeQuote,
              attachments: args.attachments,
            },
            account,
            imapService,
            smtpService,
            saveToSent,
            manager.getOutboundGuardOptions()
          );

          const warningPart = result.warning ? `（警告: ${result.warning}）` : "";
          return {
            content: [
              {
                type: "text",
                text: `邮件回复成功！MessageID: ${result.messageId}，已回复至: ${result.to}${result.cc ? ` (抄送: ${result.cc.join(", ")})` : ""}，主题: ${result.subject}${warningPart}`,
              },
            ],
          };
        } catch (err: unknown) {
          return buildErrorResult("回复邮件失败", err);
        }
      }
    );

    // 5. 邮件转发工具 (NEW)
    server.registerTool(
      "forward_email",
      {
        description:
          "转发指定邮件给新的收件人，默认自动附带原邮件正文引用块及原邮件附件（内存流直传不落盘，支持开关或精选附件 ID 子集）",
        inputSchema: {
          account: z.string().optional().describe("转发使用的邮箱账户画像标识，缺省时使用默认账户"),
          originalUid: z.number().int().positive().describe("被转发原邮件的唯一 UID 标识符"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("原邮件所在邮箱文件夹名称或别名，默认为 INBOX"),
          to: z.union([z.string(), z.array(z.string())]).describe("转发收件人邮箱地址，单个或数组"),
          cc: z.union([z.string(), z.array(z.string())]).optional().describe("抄送邮箱地址"),
          bcc: z.union([z.string(), z.array(z.string())]).optional().describe("密送邮箱地址"),
          text: z.string().optional().describe("附加在转发邮件顶部的纯文本说明"),
          html: z.string().optional().describe("附加在转发邮件顶部的 HTML 说明"),
          includeAttachments: z
            .boolean()
            .optional()
            .default(true)
            .describe("是否默认携带原邮件附件，默认 true"),
          attachmentIds: z
            .array(z.string())
            .optional()
            .describe("可选：仅转发指定 ID 序号或文件名的原邮件附件子集"),
          attachments: outboundAttachmentsSchema,
        },
        annotations: OUTBOUND_SEND_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("send", "forward_email", args.account);
          const account = manager.getAccount(args.account);
          const imapService = manager.getImapService(args.account);
          const smtpService = manager.getSmtpService(args.account);
          const saveToSent = manager.getEffectiveSaveToSent(args.account);

          const result = await forwardEmail(
            {
              originalUid: args.originalUid,
              mailbox: args.mailbox,
              to: args.to,
              cc: args.cc,
              bcc: args.bcc,
              text: args.text,
              html: args.html,
              includeAttachments: args.includeAttachments,
              attachmentIds: args.attachmentIds,
              attachments: args.attachments,
            },
            account,
            imapService,
            smtpService,
            saveToSent,
            manager.getOutboundGuardOptions()
          );

          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("转发邮件失败", err);
        }
      }
    );

    // 6. 发送草稿工具 (NEW)
    server.registerTool(
      "send_draft",
      {
        description:
          "将草稿箱中审阅完毕的草稿经 SMTP 发出（完整经过外发策略与收件人护栏校验），发送成功后自动将原草稿软移至回收站（Trash，严守零 EXPUNGE）",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时使用默认账户"),
          uid: z.number().int().positive().describe("待发送草稿的唯一 UID 标识符"),
          mailbox: z
            .string()
            .optional()
            .default("drafts")
            .describe("草稿所在邮箱文件夹别名或路径，默认为 drafts"),
        },
        annotations: OUTBOUND_SEND_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("send", "send_draft", args.account);
          const account = manager.getAccount(args.account);
          const imapService = manager.getImapService(args.account);
          const smtpService = manager.getSmtpService(args.account);
          const saveToSent = manager.getEffectiveSaveToSent(args.account);

          const result = await sendDraft(
            { uid: args.uid, mailbox: args.mailbox },
            account,
            imapService,
            smtpService,
            saveToSent,
            manager.getOutboundGuardOptions()
          );

          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("发送草稿失败", err);
        }
      }
    );
  }

  // 7 & 8. 草稿箱创建（含回复草稿）与更新闭环
  if (manager.isToolVisible("draft")) {
    server.registerTool(
      "create_draft",
      {
        description:
          "将拟定邮件存入邮箱草稿箱（Drafts）供人工审阅，支持传入 replyToUid 自动生成带 RFC 线程头的回复草稿，并返回新草稿 UID 以便后续更新或发送",
        inputSchema: {
          account: z.string().optional().describe("草稿所属邮箱账户画像标识，缺省时使用默认账户"),
          replyToUid: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("可选：若创建回复草稿，传入被回复原邮件 UID，自动注入 In-Reply-To 与 References"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("配合 replyToUid 使用：原邮件所在邮箱文件夹，默认为 INBOX"),
          replyAll: z
            .boolean()
            .optional()
            .default(false)
            .describe("配合 replyToUid 使用：是否自动全员抄送原邮件参与者"),
          to: z.union([z.string(), z.array(z.string())]).optional().describe("收件人邮箱地址，单个或数组"),
          subject: z.string().optional().describe("邮件主题（普通草稿缺省为 '(无主题)'，回复草稿缺省自动承接 Re: 主题）"),
          text: z.string().optional().describe("纯文本正文内容"),
          html: z.string().optional().describe("HTML 格式正文内容"),
          cc: z.union([z.string(), z.array(z.string())]).optional().describe("抄送邮箱地址"),
          bcc: z.union([z.string(), z.array(z.string())]).optional().describe("密送邮箱地址"),
          attachments: outboundAttachmentsSchema,
        },
        annotations: REVERSIBLE_WRITE_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("draft", "create_draft", args.account);
          const account = manager.getAccount(args.account);
          const imapService = manager.getImapService(args.account);

          let result;
          let displaySubject = args.subject || "(无主题)";
          if (args.replyToUid !== undefined) {
            result = await createReplyDraft(
              {
                replyToUid: args.replyToUid,
                mailbox: args.mailbox,
                replyAll: args.replyAll,
                to: args.to,
                cc: args.cc,
                bcc: args.bcc,
                subject: args.subject,
                text: args.text,
                html: args.html,
                attachments: args.attachments,
              },
              account,
              imapService
            );
            displaySubject = args.subject || "(回复草稿)";
          } else {
            const from = resolveAccountFromAddress(account);

            result = await imapService.createDraft(
              {
                to: args.to || "",
                subject: displaySubject,
                text: args.text,
                html: args.html,
                cc: args.cc,
                bcc: args.bcc,
                attachments: args.attachments,
              },
              from
            );
          }

          const uidInfo = result.uid !== undefined ? `UID: ${result.uid}，` : "";
          const replyInfo = result.inReplyTo ? `，关联回复: ${result.inReplyTo}` : "";
          return {
            content: [
              {
                type: "text",
                text: `草稿已成功保存至 [${result.mailbox}]！${uidInfo}主题: ${displaySubject}${replyInfo}`,
              },
            ],
          };
        } catch (err: unknown) {
          return buildErrorResult("保存草稿箱失败", err);
        }
      }
    );

    server.registerTool(
      "update_draft",
      {
        description:
          "修改草稿箱中的已有草稿（仅需传入待更新字段，其余字段与原线程头自动保留）；底层写入新版草稿并将旧草稿软移至回收站（Trash），返回新版草稿 UID",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时使用默认账户"),
          uid: z.number().int().positive().describe("待更新的原草稿 UID"),
          mailbox: z
            .string()
            .optional()
            .default("drafts")
            .describe("草稿箱别名或物理路径，默认为 drafts"),
          to: z.union([z.string(), z.array(z.string())]).optional().describe("更新后的收件人"),
          cc: z.union([z.string(), z.array(z.string())]).optional().describe("更新后的抄送人"),
          bcc: z.union([z.string(), z.array(z.string())]).optional().describe("更新后的密送人"),
          subject: z.string().optional().describe("更新后的主题"),
          text: z.string().optional().describe("更新后的纯文本正文"),
          html: z.string().optional().describe("更新后的 HTML 正文"),
          attachments: outboundAttachmentsSchema,
        },
        annotations: REVERSIBLE_WRITE_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("draft", "update_draft", args.account);
          const account = manager.getAccount(args.account);
          const imapService = manager.getImapService(args.account);
          const from = resolveAccountFromAddress(account);

          const result = await imapService.updateDraft(
            args.uid,
            {
              to: args.to,
              cc: args.cc,
              bcc: args.bcc,
              subject: args.subject,
              text: args.text,
              html: args.html,
              attachments: args.attachments,
            },
            from,
            args.mailbox
          );

          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("更新草稿失败", err);
        }
      }
    );
  }

  // 9 - 13. 只读查收、检索、详情、线程与目录工具
  if (manager.isToolVisible("read")) {
    // 9. 极速状态看板工具
    server.registerTool(
      "get_mailbox_status",
      {
        description:
          "极速获取指定或全部邮箱文件夹的状态看板（包含总邮件数、未读邮件数与最近邮件数），支持 inbox/drafts/trash/sent/archive/junk 逻辑别名",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时使用默认账户"),
          mailbox: z
            .string()
            .optional()
            .describe(
              "目标邮箱文件夹别名或物理路径（如 inbox, drafts, trash, sent, archive, junk），缺省时统计全部可用文件夹"
            ),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("read", "get_mailbox_status", args.account);
          const imapService = manager.getImapService(args.account);
          const report = await imapService.getMailboxStatus(args.mailbox);
          return {
            content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("获取邮箱状态失败", err);
        }
      }
    );

    // 10. 检索邮件列表工具
    server.registerTool(
      "search_emails",
      {
        description:
          "在邮箱中按多维条件检索邮件，返回 UID-First 分页列表与 150 字符 Preview 纯文本摘要（已正确解码中文与 Base64/QP，精准识别真实附件）",
        inputSchema: {
          account: z.string().optional().describe("收信邮箱账户画像标识，缺省时使用默认账户"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("邮箱文件夹名称或别名（如 inbox, drafts, trash, sent, archive, junk），默认为 INBOX"),
          query: z.string().optional().describe("全文检索关键字（匹配发件人、主题或正文，高兼容 RFC 3501 OR 组合检索）"),
          from: z.string().optional().describe("按发件人地址或关键字筛选"),
          to: z.string().optional().describe("按收件人地址或关键字筛选"),
          subject: z.string().optional().describe("按邮件主题关键字筛选"),
          unseenOnly: z.boolean().optional().default(false).describe("是否仅查询未读邮件"),
          flaggedOnly: z.boolean().optional().default(false).describe("是否仅查询星标/置顶邮件"),
          hasAttachment: z.boolean().optional().describe("是否必须包含真实附件"),
          probeLimit: z
            .number()
            .int()
            .min(1)
            .max(500)
            .optional()
            .describe("配合 hasAttachment 使用：窗口探测最大扫描邮件数（默认 100，最大 500）"),
          since: z.string().optional().describe("起始日期筛选，格式如 YYYY-MM-DD"),
          before: z.string().optional().describe("截止日期筛选，格式如 YYYY-MM-DD"),
          page: z.number().int().min(1).optional().default(1).describe("当前页码，从 1 开始，默认 1"),
          limit: z.number().int().min(1).max(100).optional().default(10).describe("每页拉取条数，默认 10"),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("read", "search_emails", args.account);
          const imapService = manager.getImapService(args.account);
          const result = await imapService.searchEmails({
            mailbox: args.mailbox,
            query: args.query,
            from: args.from,
            to: args.to,
            subject: args.subject,
            unseenOnly: args.unseenOnly,
            flaggedOnly: args.flaggedOnly,
            hasAttachment: args.hasAttachment,
            probeLimit: args.probeLimit,
            since: args.since,
            before: args.before,
            page: args.page,
            limit: args.limit,
          });

          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("检索邮件列表失败", err);
        }
      }
    );

    // 11. 获取邮件正文及附件详情工具
    server.registerTool(
      "get_email_detail",
      {
        description:
          "根据邮件全局 UID 获取单封邮件的提纯 Markdown 正文（30KB 安全截断）与附件元数据清单；默认不返回冗余原始 HTML/text 以保护上下文 Token，需原文时可显式传入 includeRaw: true",
        inputSchema: {
          account: z.string().optional().describe("收信邮箱账户画像标识，缺省时使用默认账户"),
          uid: z.number().int().positive().describe("邮件的唯一 UID 标识符"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("邮箱文件夹名称或别名，默认为 INBOX"),
          includeRaw: z
            .boolean()
            .optional()
            .default(false)
            .describe("是否按需附加原始 text/html 正文（单字段仍受 100KB 安全上限保护），默认 false"),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("read", "get_email_detail", args.account);
          const imapService = manager.getImapService(args.account);
          const detail = args.includeRaw
            ? await imapService.getEmailDetail(args.uid, args.mailbox, { includeRaw: true })
            : await imapService.getEmailDetail(args.uid, args.mailbox);
          return {
            content: [{ type: "text", text: JSON.stringify(detail, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("获取邮件详情失败", err);
        }
      }
    );

    // 12. 跨目录会话线程聚合工具 (NEW)
    server.registerTool(
      "get_thread",
      {
        description:
          "根据锚点邮件 UID 跨当前文件夹与 Sent 目录重构完整会话线程（基于 RFC 线程头关联，缺头降级归一化主题匹配），按时间正序输出并受 20 封与 60KB 总预算保护",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时使用默认账户"),
          uid: z.number().int().positive().describe("会话中任意一封锚点邮件的唯一 UID"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("锚点邮件所在邮箱文件夹别名或路径，默认为 INBOX"),
          maxMessages: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .default(20)
            .describe("单次最多返回的线程邮件数，默认 20，上限 50"),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("read", "get_thread", args.account);
          const imapService = manager.getImapService(args.account);
          const thread = await imapService.getThread(args.uid, args.mailbox, {
            maxMessages: args.maxMessages,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(thread, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("获取会话线程失败", err);
        }
      }
    );

    // 13. 列出全部邮箱目录工具
    server.registerTool(
      "list_mailboxes",
      {
        description: "获取当前邮箱服务的所有可用文件夹/目录列表（如 INBOX, Sent, Trash, Archive, Junk 等）",
        inputSchema: {
          account: z.string().optional().describe("收信邮箱账户画像标识，缺省时使用默认账户"),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("read", "list_mailboxes", args.account);
          const imapService = manager.getImapService(args.account);
          const mailboxes = await imapService.listMailboxes();
          return {
            content: [{ type: "text", text: JSON.stringify(mailboxes, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("获取邮箱目录失败", err);
        }
      }
    );
  }

  // 14. 下载附件至三维隔离沙箱工具
  if (manager.isToolVisible("download")) {
    server.registerTool(
      "download_attachment",
      {
        description:
          "将指定邮件的附件按需提取并安全保存至三维隔离本地受管沙箱（accountId/mailbox/uid），受单文件大小上限与 TTL 清理约束，返回物理绝对路径与 file:/// 直达 URI",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时使用默认账户"),
          uid: z.number().int().positive().describe("邮件的唯一 UID 标识符"),
          attachmentId: z
            .string()
            .describe("待下载附件的标识 ID（对应 get_email_detail 返回的附件 id，如 '0'）或附件文件名"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("原邮件所在邮箱文件夹名称或别名，默认为 INBOX"),
        },
        annotations: DOWNLOAD_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("download", "download_attachment", args.account);
          const imapService = manager.getImapService(args.account);
          const result = await imapService.downloadAttachment(
            args.uid,
            args.attachmentId,
            args.mailbox
          );
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("下载附件失败", err);
        }
      }
    );
  }

  // 15 - 17. 状态流转、星标与软删除移动工具
  if (manager.isToolVisible("mutate")) {
    // 15. 标记邮件已读/未读工具
    server.registerTool(
      "mark_email_read",
      {
        description: "对单封或批量邮件设置已读或未读标记（\\Seen），协助完成待办邮件分诊流转",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时使用默认账户"),
          uids: z
            .union([z.number().int().positive(), z.array(z.number().int().positive())])
            .describe("单封邮件 UID（正整数）或批量邮件 UID 数组（如 [101, 102]）"),
          read: z
            .boolean()
            .optional()
            .default(true)
            .describe("是否标记为已读（true 为已读，false 为未读），默认为 true"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("目标邮箱文件夹别名或物理路径，默认为 INBOX"),
        },
        annotations: IDEMPOTENT_MUTATE_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("mutate", "mark_email_read", args.account);
          const imapService = manager.getImapService(args.account);
          const result = await imapService.markEmailRead(args.uids, args.read, args.mailbox);
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("标记已读状态失败", err);
        }
      }
    );

    // 16. 邮件星标/置顶标记工具
    server.registerTool(
      "flag_email",
      {
        description: "对单封或批量邮件设置或取消重要星标标记（\\Flagged），用于重点关注或待办标记",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时使用默认账户"),
          uids: z
            .union([z.number().int().positive(), z.array(z.number().int().positive())])
            .describe("单封邮件 UID（正整数）或批量邮件 UID 数组（如 [101, 102]）"),
          flagged: z
            .boolean()
            .optional()
            .default(true)
            .describe("是否设置星标（true 为星标置顶，false 为取消星标），默认为 true"),
          mailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("目标邮箱文件夹别名或物理路径，默认为 INBOX"),
        },
        annotations: IDEMPOTENT_MUTATE_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("mutate", "flag_email", args.account);
          const imapService = manager.getImapService(args.account);
          const result = await imapService.flagEmail(args.uids, args.flagged, args.mailbox);
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("设置星标状态失败", err);
        }
      }
    );

    // 17. 邮件跨文件夹移动与防灾软删除工具
    server.registerTool(
      "move_email",
      {
        description:
          "将单封或批量邮件移动至目标文件夹（如归档至 archive 或移至 junk）；彻底禁用物理硬删除，删除邮件请指定 targetMailbox 为 trash 进行安全软删除",
        inputSchema: {
          account: z.string().optional().describe("邮箱账户画像标识，缺省时使用默认账户"),
          uids: z
            .union([z.number().int().positive(), z.array(z.number().int().positive())])
            .describe("单封邮件 UID（正整数）或批量邮件 UID 数组（如 [101, 102]）"),
          targetMailbox: z
            .string()
            .describe("目标邮箱文件夹别名或物理路径（如 trash 进行软删除，archive 归档，junk 标垃圾）"),
          sourceMailbox: z
            .string()
            .optional()
            .default("INBOX")
            .describe("源邮箱文件夹别名或物理路径，默认为 INBOX"),
        },
        annotations: REVERSIBLE_WRITE_ANNOTATIONS,
      },
      async (args) => {
        try {
          manager.assertActionAllowed("mutate", "move_email", args.account);
          const imapService = manager.getImapService(args.account);
          const result = await imapService.moveEmail(
            args.uids,
            args.targetMailbox,
            args.sourceMailbox
          );
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          };
        } catch (err: unknown) {
          return buildErrorResult("移动邮件失败", err);
        }
      }
    );
  }
}
