/**
 * 多账户连接池、策略调度与动态路由管理器
 *
 * @author Ateng
 * @since 2026-10-08
 */
import { config, type AppConfig } from "../config/index.js";
import type {
  AccountProfile,
  ActionCategory,
  ConnectionVerifyReport,
  ExecutionPolicyMode,
  SanitizedAccountProfile,
} from "../types/index.js";
import type { OutboundPathGuardOptions } from "./attachment-sandbox.js";
import { ImapService } from "./imap.service.js";
import { formatSafeError } from "./logger.js";
import {
  assertActionAllowed,
  isToolVisibleForAccounts,
} from "./policy-guard.js";
import { SmtpService } from "./smtp.service.js";

/**
 * 账户管理与路由调度核心服务
 */
export class AccountManager {
  private readonly accounts = new Map<string, AccountProfile>();
  private readonly defaultAccountId: string;
  private readonly appConfig: AppConfig;
  private readonly smtpPool = new Map<string, SmtpService>();
  private readonly imapPool = new Map<string, ImapService>();

  /**
   * 构造账户管理器实例
   *
   * @param accountList 预加载的账户画像列表，缺省为 config.accounts
   * @param defaultId 默认账户标识，缺省为 config.defaultAccountId
   * @param appConfig 全局应用配置，缺省为 config
   */
  constructor(
    accountList: AccountProfile[] = config.accounts,
    defaultId: string = config.defaultAccountId,
    appConfig: AppConfig = config
  ) {
    accountList.forEach((acc) => {
      this.accounts.set(acc.id, acc);
    });
    this.defaultAccountId = defaultId;
    this.appConfig = appConfig;
  }

  /**
   * 获取全部已加载的账户列表副本
   */
  getAllAccounts(): AccountProfile[] {
    return Array.from(this.accounts.values());
  }

  /**
   * 获取指定账户生效的执行策略（账户覆写优先，缺省继承全局 MCP_POLICY_MODE）
   */
  getEffectivePolicy(accountId?: string): ExecutionPolicyMode {
    const targetId = accountId || this.defaultAccountId;
    const account = this.accounts.get(targetId);
    return account?.policyMode || this.appConfig.MCP_POLICY_MODE;
  }

  /**
   * 获取指定账户生效的收件人域名白名单
   */
  getEffectiveAllowedRecipientDomains(account?: AccountProfile): string[] {
    if (account?.allowedRecipientDomains && account.allowedRecipientDomains.length > 0) {
      return account.allowedRecipientDomains;
    }
    return this.appConfig.MCP_ALLOWED_RECIPIENT_DOMAINS;
  }

  /**
   * 获取当前服务的外发附件看门狗与总大小上限选项（供外发与 Sent 归档一致复用）
   */
  getOutboundGuardOptions(): OutboundPathGuardOptions & {
    maxOutboundAttachmentsBytes: number;
  } {
    return {
      allowedDirs: this.appConfig.MCP_ALLOWED_ATTACHMENT_DIRS,
      blockedFiles: this.appConfig.accountsFilePath
        ? [this.appConfig.accountsFilePath]
        : undefined,
      maxOutboundAttachmentsBytes: Math.floor(
        this.appConfig.MCP_MAX_OUTBOUND_ATTACHMENTS_MB * 1024 * 1024
      ),
    };
  }

  /**
   * 获取指定账户是否开启发信自动归档至 Sent
   */
  getEffectiveSaveToSent(accountId?: string): boolean {
    const targetId = accountId || this.defaultAccountId;
    const account = this.accounts.get(targetId);
    if (account?.saveToSent !== undefined) {
      return account.saveToSent;
    }
    return this.appConfig.MCP_SAVE_TO_SENT;
  }

  /**
   * 判断指定工具分类是否应在 MCP tools/list 中展示
   */
  isToolVisible(category: ActionCategory): boolean {
    return isToolVisibleForAccounts(
      category,
      this.getAllAccounts(),
      this.appConfig.MCP_POLICY_MODE
    );
  }

  /**
   * 执行层二次硬拦截：校验目标账户策略是否允许当前动作
   */
  assertActionAllowed(
    category: ActionCategory,
    actionName: string,
    accountId?: string
  ): void {
    const targetId = accountId || this.defaultAccountId;
    const policy = this.getEffectivePolicy(accountId);
    assertActionAllowed(policy, category, actionName, targetId);
  }

  /**
   * 列出所有已配置的账户脱敏元数据（隐藏密码与授权码）
   *
   * @returns 脱敏账户画像列表
   */
  listAccounts(): SanitizedAccountProfile[] {
    const result: SanitizedAccountProfile[] = [];

    for (const [id, acc] of this.accounts.entries()) {
      const canSend = Boolean(acc.smtp);
      const canReceive = Boolean(acc.imap);
      const mode = canSend && canReceive ? "full" : canSend ? "send_only" : "receive_only";
      const allowedDomains = this.getEffectiveAllowedRecipientDomains(acc);

      result.push({
        id,
        name: acc.name,
        email: acc.email || acc.smtp?.user || acc.imap?.user,
        isDefault: id === this.defaultAccountId,
        mode,
        policyMode: acc.policyMode || this.appConfig.MCP_POLICY_MODE,
        allowedRecipientDomains: allowedDomains.length > 0 ? allowedDomains : undefined,
        saveToSent: acc.saveToSent ?? this.appConfig.MCP_SAVE_TO_SENT,
        capabilities: {
          canSend,
          canReceive,
        },
        smtp: acc.smtp
          ? {
              host: acc.smtp.host,
              port: acc.smtp.port,
              secure: acc.smtp.secure,
              user: acc.smtp.user,
              from: acc.smtp.from,
            }
          : undefined,
        imap: acc.imap
          ? {
              host: acc.imap.host,
              port: acc.imap.port,
              secure: acc.imap.secure,
              user: acc.imap.user,
            }
          : undefined,
      });
    }

    return result;
  }

  /**
   * 获取指定的账户画像，缺省时自动回退至默认账户
   *
   * @param accountId 可选的账户标识
   * @returns 目标账户完整画像
   * @throws Error 当未找到指定或默认账户配置时
   */
  getAccount(accountId?: string): AccountProfile {
    const targetId = accountId || this.defaultAccountId;
    const account = this.accounts.get(targetId);

    if (!account) {
      if (accountId) {
        throw new Error(
          `未找到指定标识为 "${accountId}" 的邮箱账户配置，请通过 list_accounts 查看可用画像`
        );
      }
      throw new Error(
        `未找到默认邮箱账户配置 (defaultId: "${this.defaultAccountId}")，请检查配置`
      );
    }

    return account;
  }

  /**
   * 根据账户标识路由并获取缓存的 SMTP 服务实例
   *
   * @param accountId 可选账户标识
   * @returns SMTP 服务实例
   */
  getSmtpService(accountId?: string): SmtpService {
    const account = this.getAccount(accountId);
    if (!account.smtp) {
      throw new Error(
        `账户 "${account.id}" 未配置 SMTP 外发服务（当前处于纯收信模式）。如需查阅邮件请调用 search_emails 工具；如需外发邮件，请在配置中补充 MCP_SMTP_* 环境变量。`
      );
    }

    let service = this.smtpPool.get(account.id);
    if (!service) {
      service = new SmtpService(account.smtp, {
        accountId: account.id,
        allowedRecipientDomains: this.getEffectiveAllowedRecipientDomains(account),
        maxRecipients: this.appConfig.MCP_MAX_RECIPIENTS,
        maxOutboundAttachmentsBytes: Math.floor(
          this.appConfig.MCP_MAX_OUTBOUND_ATTACHMENTS_MB * 1024 * 1024
        ),
        allowInsecureTls:
          account.smtp.allowInsecureTls ??
          account.allowInsecureTls ??
          this.appConfig.MCP_ALLOW_INSECURE_TLS,
        connectTimeoutMs: this.appConfig.MCP_IMAP_CONNECT_TIMEOUT_MS,
        socketTimeoutMs: this.appConfig.MCP_IMAP_SOCKET_TIMEOUT_MS,
        outboundGuard: {
          allowedDirs: this.appConfig.MCP_ALLOWED_ATTACHMENT_DIRS,
          blockedFiles: this.appConfig.accountsFilePath
            ? [this.appConfig.accountsFilePath]
            : undefined,
        },
      });
      this.smtpPool.set(account.id, service);
    }

    return service;
  }

  /**
   * 根据账户标识路由并获取缓存的 IMAP 服务实例
   *
   * @param accountId 可选账户标识
   * @returns IMAP 服务实例
   */
  getImapService(accountId?: string): ImapService {
    const account = this.getAccount(accountId);
    if (!account.imap) {
      throw new Error(
        `账户 "${account.id}" 未配置 IMAP 查收服务（当前处于纯发信模式）。如需外发邮件请调用 send_email 工具；如需查阅或检索邮件，请在配置中补充 MCP_IMAP_* 环境变量。`
      );
    }

    let service = this.imapPool.get(account.id);
    if (!service) {
      service = new ImapService(account.imap, {
        accountId: account.id,
        connectTimeoutMs: this.appConfig.MCP_IMAP_CONNECT_TIMEOUT_MS,
        socketTimeoutMs: this.appConfig.MCP_IMAP_SOCKET_TIMEOUT_MS,
        idleTtlMs: this.appConfig.MCP_IMAP_IDLE_TTL_MS,
        listCacheTtlMs: this.appConfig.MCP_IMAP_LIST_CACHE_TTL_MS,
        allowInsecureTls:
          account.imap.allowInsecureTls ??
          account.allowInsecureTls ??
          this.appConfig.MCP_ALLOW_INSECURE_TLS,
        maxAttachmentBytes: Math.floor(
          this.appConfig.MCP_MAX_ATTACHMENT_MB * 1024 * 1024
        ),
        attachmentTtlHours: this.appConfig.MCP_ATTACHMENT_TTL_HOURS,
        outboundGuard: {
          allowedDirs: this.appConfig.MCP_ALLOWED_ATTACHMENT_DIRS,
          blockedFiles: this.appConfig.accountsFilePath
            ? [this.appConfig.accountsFilePath]
            : undefined,
          maxOutboundAttachmentsBytes: Math.floor(
            this.appConfig.MCP_MAX_OUTBOUND_ATTACHMENTS_MB * 1024 * 1024
          ),
        },
      });
      this.imapPool.set(account.id, service);
    }

    return service;
  }

  /**
   * 尝试获取指定账户的 IMAP 服务，纯发信账户返回 undefined 而不抛错
   */
  getOptionalImapService(accountId?: string): ImapService | undefined {
    const account = this.getAccount(accountId);
    if (!account.imap) {
      return undefined;
    }
    return this.getImapService(account.id);
  }

  /**
   * 优雅释放全部账户的 SMTP 与 IMAP 复用连接（用于进程停机）
   */
  async closeAll(): Promise<void> {
    for (const smtp of this.smtpPool.values()) {
      smtp.close();
    }
    this.smtpPool.clear();

    const closePromises: Promise<void>[] = [];
    for (const imap of this.imapPool.values()) {
      closePromises.push(imap.close().catch(() => {}));
    }
    await Promise.all(closePromises);
    this.imapPool.clear();
  }

  /**
   * 对指定或默认账户执行网络连通性与认证体检
   *
   * @param accountId 可选账户标识
   * @returns 综合体检诊断报告
   */
  async verifyConnection(accountId?: string): Promise<ConnectionVerifyReport> {
    const account = this.getAccount(accountId);

    // 1. SMTP 协议握手与认证体检
    const smtpResult: ConnectionVerifyReport["smtp"] = {
      configured: Boolean(account.smtp),
      success: false,
      host: account.smtp?.host,
      port: account.smtp?.port,
    };

    if (account.smtp) {
      try {
        const smtpClient = this.getSmtpService(account.id);
        await smtpClient.verifyConnection();
        smtpResult.success = true;
      } catch (err: unknown) {
        smtpResult.error = formatSafeError(err);
      }
    }

    // 2. IMAP 协议握手与认证体检
    const imapResult: ConnectionVerifyReport["imap"] = {
      configured: Boolean(account.imap),
      success: false,
      host: account.imap?.host,
      port: account.imap?.port,
    };

    if (account.imap) {
      try {
        const imapClient = this.getImapService(account.id);
        await imapClient.verifyConnection();
        imapResult.success = true;
      } catch (err: unknown) {
        imapResult.error = formatSafeError(err);
      }
    }

    // 3. 综合判断体检结果
    const overallSuccess =
      (!smtpResult.configured || smtpResult.success) &&
      (!imapResult.configured || imapResult.success) &&
      (smtpResult.configured || imapResult.configured);

    // 4. 生成人性化综合诊断说明
    let message: string | undefined;
    if (overallSuccess) {
      if (smtpResult.configured && imapResult.configured) {
        message = "SMTP 与 IMAP 双通道握手与认证体检均通过";
      } else if (smtpResult.configured) {
        message = "SMTP 外发通道连通性验证成功（当前账户处于纯发信模式，未配置 IMAP 查收通道）";
      } else if (imapResult.configured) {
        message = "IMAP 查收通道连通性验证成功（当前账户处于纯收信模式，未配置 SMTP 外发通道）";
      }
    } else {
      const failures: string[] = [];
      if (smtpResult.configured && !smtpResult.success) {
        failures.push(`SMTP 验证失败: ${smtpResult.error || "未知异常"}`);
      }
      if (imapResult.configured && !imapResult.success) {
        failures.push(`IMAP 验证失败: ${imapResult.error || "未知异常"}`);
      }
      if (!smtpResult.configured && !imapResult.configured) {
        failures.push("未配置任何 SMTP 或 IMAP 服务参数");
      }
      message = failures.join("; ");
    }

    return {
      account: account.id,
      smtp: smtpResult,
      imap: imapResult,
      overallSuccess,
      message,
    };
  }
}

export const accountManager = new AccountManager();
