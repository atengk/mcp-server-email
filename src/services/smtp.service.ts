/**
 * SMTP 邮件外发核心业务服务（集成收件人护栏、邮件头防注入、附件看门狗与超时保护）
 *
 * @author Ateng
 * @since 2026-10-08
 */
import nodemailer, { type Transporter } from "nodemailer";
import { config } from "../config/index.js";
import type { SendEmailOptions, SmtpConfig } from "../types/index.js";
import {
  validateOutboundAttachmentPath,
  type OutboundPathGuardOptions,
} from "./attachment-sandbox.js";
import { logger } from "./logger.js";
import {
  assertSafeEmailHeaders,
  validateOutboundAttachmentsSize,
  validateRecipients,
} from "./policy-guard.js";

/**
 * SMTP 运行时安全与超时选项
 */
export interface SmtpRuntimeOptions {
  /** 所属账户标识 */
  accountId?: string;
  /** 允许的外发收件人域名白名单（空数组表示不限制） */
  allowedRecipientDomains?: string[];
  /** 单封邮件收件人总数上限 */
  maxRecipients?: number;
  /** 单封外发附件总大小上限（字节） */
  maxOutboundAttachmentsBytes?: number;
  /** 是否允许自签名 TLS 证书（默认 false） */
  allowInsecureTls?: boolean;
  /** 连接握手超时（毫秒，默认 15000） */
  connectTimeoutMs?: number;
  /** Socket 超时（毫秒，默认 30000） */
  socketTimeoutMs?: number;
  /** 外发本地附件路径看门狗选项 */
  outboundGuard?: OutboundPathGuardOptions;
}

/**
 * SMTP 传输管理服务
 */
export class SmtpService {
  private transporter: Transporter | null = null;
  private readonly accountId: string;
  private readonly allowedRecipientDomains: string[];
  private readonly maxRecipients: number;
  private readonly maxOutboundAttachmentsBytes: number;
  private readonly allowInsecureTls: boolean;
  private readonly connectTimeoutMs: number;
  private readonly socketTimeoutMs: number;
  private readonly outboundGuard?: OutboundPathGuardOptions;
  private insecureTlsWarned = false;

  constructor(
    private readonly smtpConfig?: SmtpConfig,
    runtimeOptions: SmtpRuntimeOptions = {}
  ) {
    this.accountId = runtimeOptions.accountId || "default";
    this.allowedRecipientDomains =
      runtimeOptions.allowedRecipientDomains ?? config.MCP_ALLOWED_RECIPIENT_DOMAINS;
    this.maxRecipients = runtimeOptions.maxRecipients ?? config.MCP_MAX_RECIPIENTS;
    this.maxOutboundAttachmentsBytes =
      runtimeOptions.maxOutboundAttachmentsBytes ??
      Math.floor(config.MCP_MAX_OUTBOUND_ATTACHMENTS_MB * 1024 * 1024);
    this.allowInsecureTls =
      runtimeOptions.allowInsecureTls ??
      smtpConfig?.allowInsecureTls ??
      config.MCP_ALLOW_INSECURE_TLS;
    this.connectTimeoutMs =
      runtimeOptions.connectTimeoutMs ?? config.MCP_IMAP_CONNECT_TIMEOUT_MS;
    this.socketTimeoutMs =
      runtimeOptions.socketTimeoutMs ?? config.MCP_IMAP_SOCKET_TIMEOUT_MS;
    this.outboundGuard = runtimeOptions.outboundGuard;
  }

  /**
   * 初始化并获取 Nodemailer 传输器单例
   *
   * @returns 初始化的 Transporter 实例
   * @throws Error 当未配置 SMTP 主机或账号时
   */
  private getTransporter(): Transporter {
    if (this.transporter) {
      return this.transporter;
    }

    const host = this.smtpConfig?.host || config.MCP_SMTP_HOST;
    const port = this.smtpConfig?.port ?? config.MCP_SMTP_PORT;
    const secure = this.smtpConfig?.secure ?? config.MCP_SMTP_SECURE;
    const user = this.smtpConfig?.user || config.MCP_SMTP_USER;
    const pass = this.smtpConfig?.pass || config.MCP_SMTP_PASS;

    if (!host || !user || !pass) {
      throw new Error(
        "SMTP 配置不完整：请确保已配置 MCP_SMTP_HOST、MCP_SMTP_USER 和 MCP_SMTP_PASS 环境变量"
      );
    }

    if (this.allowInsecureTls && !this.insecureTlsWarned) {
      this.insecureTlsWarned = true;
      logger.warn("SMTP 已显式启用非安全 TLS 模式 (rejectUnauthorized=false)，请仅在受信任内网使用", {
        accountId: this.accountId,
        host,
        port,
      });
    }

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: {
        user,
        pass,
      },
      connectionTimeout: this.connectTimeoutMs,
      greetingTimeout: this.connectTimeoutMs,
      socketTimeout: this.socketTimeoutMs,
      tls: {
        rejectUnauthorized: !this.allowInsecureTls,
      },
    });

    return this.transporter;
  }

  /**
   * 释放底层 SMTP 连接资源
   */
  close(): void {
    if (this.transporter) {
      try {
        this.transporter.close();
      } catch {
        // 忽略关闭异常
      }
      this.transporter = null;
    }
  }

  /**
   * 发送电子邮件（全链路强制执行头注入拦截、收件人护栏、附件路径看门狗与总大小上限）
   *
   * @param options 发送邮件配置与内容选项
   * @returns 发送结果明细，包含 messageId 与 accepted
   * @throws Error 当安全校验未通过或发送失败时
   */
  async sendEmail(options: SendEmailOptions): Promise<{ messageId: string; accepted: string[] }> {
    // 1. 组装发件人并执行邮件头防注入校验
    const from =
      options.from ||
      this.smtpConfig?.from ||
      this.smtpConfig?.user ||
      config.MCP_SMTP_FROM ||
      config.MCP_SMTP_USER;

    assertSafeEmailHeaders(options, from);

    // 2. 执行收件人护栏校验 (Recipient Guard: 非空、总数上限、域名白名单)
    validateRecipients(
      { to: options.to, cc: options.cc, bcc: options.bcc },
      {
        maxRecipients: this.maxRecipients,
        allowedDomains: this.allowedRecipientDomains,
        requireTo: true,
      }
    );

    // 3. 校验外发本地附件路径安全性（realpath 防符号链接逃逸 + 白名单目录 + 敏感黑名单）
    let safeAttachments = options.attachments;
    if (options.attachments && options.attachments.length > 0) {
      safeAttachments = options.attachments.map((att) => {
        if (att.path) {
          const validated = validateOutboundAttachmentPath(att.path, this.outboundGuard);
          return { ...att, path: validated };
        }
        return att;
      });

      // 4. 校验本地 + 内存转发附件总体积上限
      validateOutboundAttachmentsSize(safeAttachments, this.maxOutboundAttachmentsBytes);
    }

    // 5. 获取并校验 SMTP 传输客户端
    const client = this.getTransporter();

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
      messageId: options.messageId,
    };

    // 6. 执行外发传输并返回结果
    const info = await client.sendMail(mailOptions);
    return {
      messageId: info.messageId,
      accepted: Array.isArray(info.accepted) ? (info.accepted as string[]) : [],
    };
  }

  /**
   * 验证 SMTP 服务的网络与认证联通性
   *
   * @returns 是否连接成功
   */
  async verifyConnection(): Promise<boolean> {
    const client = this.getTransporter();
    await client.verify();
    return true;
  }
}

export const smtpService = new SmtpService();
