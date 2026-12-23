/**
 * IMAP 邮件查收、会话复用、检索预览、草稿闭环与跨目录线程重构服务
 *
 * @author Ateng
 * @since 2026-10-08
 */
import { ImapFlow } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import { config } from "../config/index.js";
import type {
  CreateDraftResult,
  DownloadAttachmentResult,
  EmailAttachmentMetadata,
  EmailDetail,
  EmailSummary,
  EmailThreadResult,
  FlagEmailResult,
  ImapConfig,
  MailboxStatus,
  MailboxStatusReport,
  MarkEmailReadResult,
  MoveEmailResult,
  OutboundAttachment,
  RawParsedEmail,
  SearchEmailFilter,
  SearchEmailsResult,
  SendEmailOptions,
  ThreadMessageItem,
  ThreadOmittedItem,
  UpdateDraftResult,
} from "../types/index.js";
import {
  saveAttachmentToSandbox,
  type OutboundPathGuardOptions,
} from "./attachment-sandbox.js";
import {
  MAX_RAW_BODY_BYTES,
  purifyEmailBody,
  truncateRawBody,
} from "./content-purifier.js";
import { formatSafeError, logger } from "./logger.js";
import {
  buildRawMimeMessage,
  decodePreviewFromSource,
  hasRealAttachments,
  normalizeSubjectForThread,
  resolveSpecialMailbox,
  type BodyStructureNode,
  type MailboxItem,
} from "./mailbox-resolver.js";

/** 单线程默认最多返回邮件数 */
const DEFAULT_THREAD_MAX_MESSAGES = 20;

/** 单线程默认总提纯正文预算 (60KB) */
const DEFAULT_THREAD_MAX_TOTAL_BODY_BYTES = 60 * 1024;

/** 窗口探测最大允许深度 */
const MAX_PROBE_LIMIT = 500;

/**
 * IMAP 运行时复用与安全选项
 */
export interface ImapRuntimeOptions {
  /** 所属邮箱账户 ID（用于附件三维沙箱隔离与日志标注） */
  accountId?: string;
  /** 连接与握手超时（毫秒，默认 15000） */
  connectTimeoutMs?: number;
  /** Socket 与命令超时（毫秒，默认 30000） */
  socketTimeoutMs?: number;
  /** 空闲自动断开回收 TTL（毫秒，默认 60000） */
  idleTtlMs?: number;
  /** 邮箱目录列表缓存 TTL（毫秒，默认 300000） */
  listCacheTtlMs?: number;
  /** 是否允许自签名 TLS 证书（默认 false） */
  allowInsecureTls?: boolean;
  /** 单附件最大下载字节数 */
  maxAttachmentBytes?: number;
  /** 沙箱附件 TTL（小时） */
  attachmentTtlHours?: number;
  /** 外发/草稿附件路径白名单选项 */
  outboundGuard?: OutboundPathGuardOptions & { maxOutboundAttachmentsBytes?: number };
}

/**
 * 从 mailparser AddressObject 提取完整地址文本列表与纯邮箱列表
 */
function extractAddressTexts(addr?: AddressObject | AddressObject[]): {
  texts: string[];
  addresses: string[];
} {
  const texts: string[] = [];
  const addresses: string[] = [];
  if (!addr) return { texts, addresses };

  const list = Array.isArray(addr) ? addr : [addr];
  for (const item of list) {
    if (item.text) {
      texts.push(item.text);
    }
    if (Array.isArray(item.value)) {
      for (const v of item.value) {
        if (v.address) {
          addresses.push(v.address.trim().toLowerCase());
        }
      }
    }
  }
  return { texts, addresses };
}

/**
 * 判断错误是否属于可自动重连恢复的底层网络/会话断开异常
 */
function isTransientConnectionError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("connection not available") ||
    msg.includes("socket closed") ||
    msg.includes("connection closed") ||
    msg.includes("econnreset") ||
    msg.includes("epipe") ||
    msg.includes("etimedout") ||
    msg.includes("not connected") ||
    msg.includes("closed by server")
  );
}

/**
 * 规范化 RFC Message-ID 用于集合匹配与去重
 */
function normalizeMessageId(id?: string): string | undefined {
  if (!id) return undefined;
  const trimmed = id.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : undefined;
}

/**
 * IMAP 邮件存储交互服务（支持单账户串行连接复用、超时保护与目录缓存）
 */
export class ImapService {
  private readonly accountId: string;
  private readonly connectTimeoutMs: number;
  private readonly socketTimeoutMs: number;
  private readonly idleTtlMs: number;
  private readonly listCacheTtlMs: number;
  private readonly allowInsecureTls: boolean;
  private readonly maxAttachmentBytes: number;
  private readonly attachmentTtlHours: number;
  private readonly outboundGuard?: OutboundPathGuardOptions & {
    maxOutboundAttachmentsBytes?: number;
  };

  private client: ImapFlow | null = null;
  private opQueue: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private mailboxCache: { items: MailboxItem[]; expiresAt: number } | null = null;
  private supportsReplyHeaderSearch: boolean | null = null;
  private insecureTlsWarned = false;

  constructor(
    private readonly imapConfig?: ImapConfig,
    runtimeOptions: ImapRuntimeOptions = {}
  ) {
    this.accountId = runtimeOptions.accountId || "default";
    this.connectTimeoutMs =
      runtimeOptions.connectTimeoutMs ?? config.MCP_IMAP_CONNECT_TIMEOUT_MS;
    this.socketTimeoutMs =
      runtimeOptions.socketTimeoutMs ?? config.MCP_IMAP_SOCKET_TIMEOUT_MS;
    this.idleTtlMs = runtimeOptions.idleTtlMs ?? config.MCP_IMAP_IDLE_TTL_MS;
    this.listCacheTtlMs =
      runtimeOptions.listCacheTtlMs ?? config.MCP_IMAP_LIST_CACHE_TTL_MS;
    this.allowInsecureTls =
      runtimeOptions.allowInsecureTls ??
      imapConfig?.allowInsecureTls ??
      config.MCP_ALLOW_INSECURE_TLS;
    this.maxAttachmentBytes =
      runtimeOptions.maxAttachmentBytes ??
      Math.floor(config.MCP_MAX_ATTACHMENT_MB * 1024 * 1024);
    this.attachmentTtlHours =
      runtimeOptions.attachmentTtlHours ?? config.MCP_ATTACHMENT_TTL_HOURS;
    this.outboundGuard = runtimeOptions.outboundGuard;
  }

  /**
   * 创建新的 IMAP 客户端连接（配置超时与 TLS 校验，彻底禁用底层 stdout 输出）
   *
   * @returns 初始化的 ImapFlow 客户端实例
   * @throws Error 当未配置 IMAP 主机或账号时
   */
  private createClient(): ImapFlow {
    const host = this.imapConfig?.host || config.MCP_IMAP_HOST;
    const port = this.imapConfig?.port ?? config.MCP_IMAP_PORT;
    const secure = this.imapConfig?.secure ?? config.MCP_IMAP_SECURE;
    const user = this.imapConfig?.user || config.MCP_IMAP_USER;
    const pass = this.imapConfig?.pass || config.MCP_IMAP_PASS;

    if (!host || !user || !pass) {
      throw new Error(
        "IMAP 配置不完整：请确保已配置 MCP_IMAP_HOST、MCP_IMAP_USER 和 MCP_IMAP_PASS 环境变量"
      );
    }

    if (this.allowInsecureTls && !this.insecureTlsWarned) {
      this.insecureTlsWarned = true;
      logger.warn("IMAP 已显式启用非安全 TLS 模式 (rejectUnauthorized=false)，请仅在受信任内网使用", {
        accountId: this.accountId,
        host,
        port,
      });
    }

    return new ImapFlow({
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
      logger: false, // 禁用内部控制台输出，保护 MCP Stdio 通信通道
    });
  }

  /**
   * 取消空闲回收定时器
   */
  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * 刷新空闲连接回收定时器（unref 防止阻塞进程退出）
   */
  private scheduleIdleDisconnect(): void {
    this.clearIdleTimer();
    if (this.idleTtlMs <= 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, this.idleTtlMs);
    this.idleTimer.unref?.();
  }

  /**
   * 强制断开并清理当前复用客户端实例
   */
  private async disposeClient(): Promise<void> {
    this.clearIdleTimer();
    const current = this.client;
    this.client = null;
    if (current) {
      try {
        await current.logout();
      } catch {
        try {
          if (typeof (current as unknown as { close?: () => void }).close === "function") {
            (current as unknown as { close: () => void }).close();
          }
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }

  /**
   * 优雅关闭 IMAP 复用连接并清空目录缓存（用于进程停机与测试清理）
   */
  async close(): Promise<void> {
    this.mailboxCache = null;
    await this.disposeClient();
  }

  /**
   * 获取或建立当前账户的可复用 IMAP 连接
   */
  private async ensureConnectedClient(): Promise<{ client: ImapFlow; reused: boolean }> {
    const existing = this.client;
    if (existing && (existing as unknown as { usable?: boolean }).usable !== false) {
      return { client: existing, reused: true };
    }

    if (existing) {
      await this.disposeClient();
    }

    const fresh = this.createClient();
    if (typeof (fresh as unknown as { on?: (ev: string, cb: (...a: unknown[]) => void) => void }).on === "function") {
      fresh.on("close", () => {
        if (this.client === fresh) {
          this.client = null;
        }
      });
      fresh.on("error", (err: unknown) => {
        logger.warn("IMAP 底层连接异常，已标记连接失效", {
          accountId: this.accountId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (this.client === fresh) {
          this.client = null;
        }
      });
    }

    await fresh.connect();
    this.client = fresh;
    return { client: fresh, reused: false };
  }

  /**
   * 在单账户串行互斥队列中执行 IMAP 操作，自动复用会话、空闲回收并在连接失效时自动重建
   *
   * @param fn 基于 ImapFlow 客户端的业务闭包
   * @param options 执行选项（retryOnReconnect 控制旧连接断开时是否重连重试一次）
   * @returns 闭包返回值
   */
  private async withClient<T>(
    fn: (client: ImapFlow) => Promise<T>,
    options: { retryOnReconnect?: boolean } = {}
  ): Promise<T> {
    const retryOnReconnect = options.retryOnReconnect ?? true;

    const run = async (): Promise<T> => {
      this.clearIdleTimer();
      let { client, reused } = await this.ensureConnectedClient();

      try {
        const result = await fn(client);
        this.scheduleIdleDisconnect();
        return result;
      } catch (err: unknown) {
        if (reused && retryOnReconnect && isTransientConnectionError(err)) {
          logger.warn("IMAP 复用连接已失效，正在重建连接并重试", {
            accountId: this.accountId,
          });
          this.mailboxCache = null;
          await this.disposeClient();
          const reconnected = await this.ensureConnectedClient();
          client = reconnected.client;
          const retryResult = await fn(client);
          this.scheduleIdleDisconnect();
          return retryResult;
        }

        // 任意异常（含目录不存在/重命名等非断连错误）均即时失效目录缓存，确保下次调用拉取最新目录树
        this.mailboxCache = null;

        if (isTransientConnectionError(err)) {
          await this.disposeClient();
        } else {
          this.scheduleIdleDisconnect();
        }
        throw err;
      }
    };

    // 通过 Promise 链实现同账户 FIFO 串行调度，杜绝并发 getMailboxLock 争用
    const task = this.opQueue.then(run, run);
    this.opQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  /**
   * 获取带短时缓存的远程邮箱目录元数据列表（默认缓存 5 分钟）
   */
  private async getCachedMailboxes(
    client: ImapFlow,
    forceRefresh = false
  ): Promise<MailboxItem[]> {
    const now = Date.now();
    if (!forceRefresh && this.mailboxCache && this.mailboxCache.expiresAt > now) {
      return this.mailboxCache.items;
    }

    const rawList = await client.list();
    const items: MailboxItem[] = rawList.map((m) => ({
      path: m.path,
      name: m.name,
      specialUse: m.specialUse,
    }));

    this.mailboxCache = {
      items,
      expiresAt: now + this.listCacheTtlMs,
    };
    return items;
  }

  /**
   * 获取远程邮箱目录列表
   *
   * @returns 邮箱目录路径列表
   */
  async listMailboxes(): Promise<string[]> {
    return this.withClient(async (client) => {
      const mailboxes = await this.getCachedMailboxes(client, true);
      return mailboxes.map((item) => item.path);
    });
  }

  /**
   * 检索符合条件的邮件摘要列表（精准附件识别、MIME 解码预览、UID-First 无 seq）
   *
   * @param filter 检索与过滤条件
   * @returns 分页检索结果与条目摘要
   */
  async searchEmails(filter: SearchEmailFilter): Promise<SearchEmailsResult> {
    return this.withClient(async (client) => {
      const allMailboxes = await this.getCachedMailboxes(client);
      const targetMailbox = resolveSpecialMailbox(filter.mailbox || "INBOX", allMailboxes);

      const lock = await client.getMailboxLock(targetMailbox);
      try {
        const query: Record<string, unknown> = {};

        // 采用 RFC 3501 三路 OR（from / subject / body）替代 IMAP TEXT，
        // 避免 QQ 等邮局静默忽略 TEXT 退化为全量返回，同时精准兑现“发件人/主题/正文”全文检索语义
        if (filter.query) {
          query.or = [
            { from: filter.query },
            { or: [{ subject: filter.query }, { body: filter.query }] },
          ];
        }
        if (filter.unseenOnly) {
          query.seen = false;
        }
        if (filter.flaggedOnly) {
          query.flagged = true;
        }
        if (filter.from) {
          query.from = filter.from;
        }
        if (filter.to) {
          query.to = filter.to;
        }
        if (filter.subject) {
          query.subject = filter.subject;
        }
        if (filter.since) {
          query.since = new Date(filter.since);
        }
        if (filter.before) {
          query.before = new Date(filter.before);
        }

        const searchCriteria = Object.keys(query).length > 0 ? query : { all: true };
        let searchResult: number[] | false;

        try {
          searchResult = await client.search(searchCriteria, { uid: true });
        } catch (err: unknown) {
          // 极少数不支持 OR 组合查询的邮局平滑降级为按主题检索
          if (filter.query && query.or) {
            logger.warn("IMAP 服务端不支持 OR 组合全文检索，已自动降级为按主题检索", {
              accountId: this.accountId,
              mailbox: targetMailbox,
              error: formatSafeError(err),
            });
            const fallbackQuery = { ...query };
            delete fallbackQuery.or;
            fallbackQuery.subject = filter.query;
            searchResult = await client.search(fallbackQuery, { uid: true });
          } else {
            throw err;
          }
        }

        const uids: number[] = Array.isArray(searchResult) ? searchResult : [];
        const total = uids.length;
        const page = filter.page && filter.page > 0 ? Math.floor(filter.page) : 1;
        const limit = filter.limit && filter.limit > 0 ? Math.min(Math.floor(filter.limit), 100) : 10;

        if (total === 0) {
          return {
            items: [],
            total: 0,
            page,
            limit,
            hasMore: false,
          };
        }

        const sortedUids = [...uids].sort((a, b) => b - a);
        let selectedUids: number[] = [];
        let effectiveTotal = total;
        let hasMore = false;
        let probeTruncated: boolean | undefined;
        let scannedCount: number | undefined;

        if (filter.hasAttachment === undefined) {
          const startIndex = (page - 1) * limit;
          selectedUids = sortedUids.slice(startIndex, startIndex + limit);
          hasMore = startIndex + limit < total;
        } else {
          // 窗口探测回填：可配置上限（默认 100，最高 500），并透明披露截断元信息
          const probeLimit = Math.min(
            Math.max(Math.floor(filter.probeLimit ?? 100), 1),
            MAX_PROBE_LIMIT
          );
          const scanUids = sortedUids.slice(0, Math.min(sortedUids.length, probeLimit));
          scannedCount = scanUids.length;
          probeTruncated = sortedUids.length > scanUids.length;

          const matchedUids: number[] = [];
          if (scanUids.length > 0) {
            for await (const message of client.fetch(
              scanUids,
              {
                uid: true,
                bodyStructure: true,
              },
              { uid: true }
            )) {
              const hasAttachments = hasRealAttachments(
                message.bodyStructure as BodyStructureNode | undefined
              );
              if (hasAttachments === filter.hasAttachment) {
                matchedUids.push(message.uid);
              }
            }
          }

          matchedUids.sort((a, b) => b - a);
          effectiveTotal = matchedUids.length;
          const startIndex = (page - 1) * limit;
          selectedUids = matchedUids.slice(startIndex, startIndex + limit);
          hasMore = startIndex + limit < matchedUids.length;
        }

        const items: EmailSummary[] = [];

        if (selectedUids.length > 0) {
          for await (const message of client.fetch(
            selectedUids,
            {
              envelope: true,
              flags: true,
              internalDate: true,
              uid: true,
              bodyStructure: true,
              bodyParts: [
                { key: "1", start: 0, maxLength: 4096 },
                { key: "TEXT", start: 0, maxLength: 4096 },
              ],
              source: { maxLength: 16384 },
            },
            { uid: true }
          )) {
            const hasAttachments = hasRealAttachments(
              message.bodyStructure as BodyStructureNode | undefined
            );

            const fromAddr = message.envelope?.from?.[0]
              ? `${message.envelope.from[0].name || ""} <${message.envelope.from[0].address || ""}>`.trim()
              : "未知发件人";

            const preview = await decodePreviewFromSource(
              message.source,
              message.bodyParts,
              150
            );

            items.push({
              uid: message.uid,
              from: fromAddr,
              subject: message.envelope?.subject || "(无主题)",
              date: message.envelope?.date?.toISOString() || new Date().toISOString(),
              unseen: !message.flags?.has("\\Seen"),
              hasAttachments,
              preview,
            });
          }

          items.sort((a, b) => b.uid - a.uid);
        }

        const result: SearchEmailsResult = {
          items,
          total: effectiveTotal,
          page,
          limit,
          hasMore,
        };
        if (probeTruncated !== undefined) {
          result.probeTruncated = probeTruncated;
          result.scannedCount = scannedCount;
        }
        return result;
      } finally {
        lock.release();
      }
    });
  }

  /**
   * 内部共享逻辑：从指定物理邮箱下载并解析原始邮件（不含额外外层建连开销）
   */
  private async fetchAndParseRawEmail(
    client: ImapFlow,
    uid: number,
    targetMailbox: string
  ): Promise<RawParsedEmail> {
    const lock = await client.getMailboxLock(targetMailbox);
    try {
      const download = await client.download(String(uid), undefined, { uid: true });
      if (!download || !download.content) {
        throw new Error(`未找到 UID 为 ${uid} 的邮件内容`);
      }

      const parsed = await simpleParser(download.content);
      const toExtracted = extractAddressTexts(parsed.to);
      const ccExtracted = extractAddressTexts(parsed.cc);
      const bccExtracted = extractAddressTexts(parsed.bcc);
      const replyToExtracted = extractAddressTexts(parsed.replyTo);

      let references: string[] | undefined;
      if (parsed.references) {
        references = Array.isArray(parsed.references)
          ? parsed.references
          : [parsed.references];
      }

      const attachments = (parsed.attachments || []).map((att, idx) => ({
        id: String(idx),
        filename: att.filename || `attachment-${idx}`,
        contentType: att.contentType || "application/octet-stream",
        size: att.size || (att.content ? att.content.length : 0),
        content: att.content || Buffer.alloc(0),
      }));

      return {
        uid,
        mailbox: targetMailbox,
        from: parsed.from?.text || "未知发件人",
        fromAddress: parsed.from?.value?.[0]?.address?.toLowerCase() || undefined,
        replyTo: replyToExtracted.texts.length > 0 ? replyToExtracted.texts : undefined,
        replyToAddress: replyToExtracted.addresses[0] || undefined,
        to: toExtracted.texts,
        cc: ccExtracted.texts,
        bcc: bccExtracted.texts,
        subject: parsed.subject || "(无主题)",
        date: parsed.date ? parsed.date.toISOString() : new Date().toISOString(),
        text: parsed.text,
        html: typeof parsed.html === "string" ? parsed.html : undefined,
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references,
        attachments,
      };
    } finally {
      lock.release();
    }
  }

  /**
   * 将内存完整邮件结构投影为对外脱敏的 EmailDetail（落实 ADR-0004 Token 防线）
   */
  private toEmailDetail(
    raw: RawParsedEmail,
    options: { includeRaw?: boolean } = {}
  ): EmailDetail {
    const purified = purifyEmailBody(raw.text, raw.html);
    const attachments: EmailAttachmentMetadata[] = raw.attachments.map((att) => ({
      id: att.id,
      filename: att.filename,
      contentType: att.contentType,
      size: att.size,
    }));

    const detail: EmailDetail = {
      uid: raw.uid,
      from: raw.from,
      fromAddress: raw.fromAddress,
      replyTo: raw.replyTo,
      replyToAddress: raw.replyToAddress,
      to: raw.to,
      cc: raw.cc.length > 0 ? raw.cc : undefined,
      subject: raw.subject,
      date: raw.date,
      bodyMarkdown: purified.content,
      truncated: purified.truncated,
      messageId: raw.messageId,
      inReplyTo: raw.inReplyTo,
      references: raw.references,
      attachments,
    };

    // 仅在显式开启 includeRaw 时按需返回受 100KB 上限保护的原始 text/html
    if (options.includeRaw) {
      const cappedText = truncateRawBody(raw.text, MAX_RAW_BODY_BYTES);
      const cappedHtml = truncateRawBody(raw.html, MAX_RAW_BODY_BYTES);
      detail.text = cappedText.content;
      detail.html = cappedHtml.content;
      detail.rawTruncated = cappedText.truncated || cappedHtml.truncated;
    }

    return detail;
  }

  /**
   * 根据 UID 获取邮件正文及附件明细（默认仅返回 30KB 提纯 Markdown，includeRaw 时返回 100KB 上限原文）
   *
   * @param uid 邮件唯一标识符
   * @param mailbox 所处邮箱文件夹或别名，默认 INBOX
   * @param options 读取选项（includeRaw 默认 false）
   * @returns 邮件详情数据
   */
  async getEmailDetail(
    uid: number,
    mailbox = "INBOX",
    options: { includeRaw?: boolean } = {}
  ): Promise<EmailDetail> {
    return this.withClient(async (client) => {
      const mailboxes = await this.getCachedMailboxes(client);
      const targetMailbox = resolveSpecialMailbox(mailbox, mailboxes);
      const raw = await this.fetchAndParseRawEmail(client, uid, targetMailbox);
      return this.toEmailDetail(raw, options);
    });
  }

  /**
   * 在内存中提取完整邮件与附件 Buffer（供转发邮件、草稿更新与草稿发送使用，不触碰本地磁盘）
   *
   * @param uid 邮件 UID
   * @param mailbox 邮箱文件夹别名或物理路径
   * @returns 完整内存邮件载荷
   */
  async getRawMessageWithAttachments(uid: number, mailbox = "INBOX"): Promise<RawParsedEmail> {
    return this.withClient(async (client) => {
      const mailboxes = await this.getCachedMailboxes(client);
      const targetMailbox = resolveSpecialMailbox(mailbox, mailboxes);
      return this.fetchAndParseRawEmail(client, uid, targetMailbox);
    });
  }

  /**
   * 从指定邮件中提取附件并下载保存至三维隔离的受管本地沙箱
   *
   * @param uid 邮件唯一标识符
   * @param attachmentIdentifier 附件唯一标识（ID 序号或文件名）
   * @param mailbox 所在邮箱文件夹，默认 INBOX
   * @returns 下载落盘结果
   */
  async downloadAttachment(
    uid: number,
    attachmentIdentifier: string,
    mailbox = "INBOX"
  ): Promise<DownloadAttachmentResult> {
    return this.withClient(async (client) => {
      const mailboxes = await this.getCachedMailboxes(client);
      const targetMailbox = resolveSpecialMailbox(mailbox, mailboxes);
      const raw = await this.fetchAndParseRawEmail(client, uid, targetMailbox);

      const targetIndex = raw.attachments.findIndex(
        (att, idx) =>
          String(idx) === String(attachmentIdentifier) ||
          att.filename === attachmentIdentifier
      );

      if (targetIndex === -1) {
        throw new Error(
          `未在邮件 (UID: ${uid}) 中找到标识为 "${attachmentIdentifier}" 的附件`
        );
      }

      const targetAttachment = raw.attachments[targetIndex];
      if (!targetAttachment.content || targetAttachment.content.byteLength === 0) {
        throw new Error(
          `附件 "${targetAttachment.filename || attachmentIdentifier}" 内容为空或无法提取`
        );
      }

      const saved = await saveAttachmentToSandbox(
        targetAttachment.filename,
        targetAttachment.content,
        {
          accountId: this.accountId,
          mailbox: targetMailbox,
          uid,
          maxBytes: this.maxAttachmentBytes,
          ttlHours: this.attachmentTtlHours,
        }
      );

      return {
        attachmentId: String(targetIndex),
        filename: saved.filename,
        contentType: targetAttachment.contentType,
        size: saved.size,
        filePath: saved.filePath,
        fileUrl: saved.fileUrl,
      };
    });
  }

  /**
   * 验证 IMAP 服务的网络握手与身份认证（使用独立短连接执行真实实时探测）
   *
   * @returns 是否连接成功
   */
  async verifyConnection(): Promise<boolean> {
    const client = this.createClient();
    try {
      await client.connect();
      return true;
    } finally {
      await client.logout().catch(() => {});
    }
  }

  /**
   * 将邮件载荷组装为 RFC 822 MIME 数据并存入草稿箱，自动回填新草稿 UID
   *
   * @param options 邮件选项载荷
   * @param from 发件人地址
   * @returns 存储结果，包含物理草稿箱路径、新草稿 UID 与 Message-ID
   */
  async createDraft(
    options: SendEmailOptions,
    from: string,
    targetMailbox = "drafts"
  ): Promise<CreateDraftResult> {
    return this.withClient(
      async (client) => {
        const mailboxes = await this.getCachedMailboxes(client);
        const draftsPath = resolveSpecialMailbox(targetMailbox, mailboxes);

        const { raw, messageId } = await buildRawMimeMessage(
          options,
          from,
          this.outboundGuard
        );

        const appendResult = await client.append(draftsPath, raw, ["\\Draft", "\\Seen"]);

        let draftUid: number | undefined;
        if (
          appendResult &&
          typeof appendResult === "object" &&
          "uid" in appendResult &&
          typeof (appendResult as { uid?: unknown }).uid === "number" &&
          (appendResult as { uid: number }).uid > 0
        ) {
          draftUid = (appendResult as { uid: number }).uid;
        }

        // 若服务器不支持 UIDPLUS 未返回 uid，按刚生成的唯一 Message-ID 在草稿箱中反查回填
        if (!draftUid && typeof client.getMailboxLock === "function" && typeof client.search === "function") {
          try {
            const lock = await client.getMailboxLock(draftsPath);
            try {
              const found = await client.search(
                { header: { "message-id": messageId } },
                { uid: true }
              );
              if (Array.isArray(found) && found.length > 0) {
                draftUid = Math.max(...found);
              }
            } finally {
              lock.release();
            }
          } catch {
            // 反查失败不影响草稿已落库事实
          }
        }

        return {
          success: true,
          mailbox: draftsPath,
          uid: draftUid,
          messageId,
          inReplyTo: options.inReplyTo,
        };
      },
      { retryOnReconnect: false }
    );
  }

  /**
   * 更新草稿箱中的既有草稿（写入新版本草稿后，将旧草稿软移至 Trash，严守 ADR-0003/ADR-0014 零 EXPUNGE）
   *
   * @param draftUid 原草稿 UID
   * @param patch 需要覆盖的草稿字段（未提供的字段保留原草稿内容）
   * @param from 发件人地址
   * @param mailbox 草稿箱别名或路径，默认 drafts
   * @returns 更新结果，包含新草稿 UID 与旧草稿归档状态
   */
  async updateDraft(
    draftUid: number,
    patch: Partial<SendEmailOptions>,
    from: string,
    mailbox = "drafts"
  ): Promise<UpdateDraftResult> {
    const existing = await this.getRawMessageWithAttachments(draftUid, mailbox);

    const preservedAttachments: OutboundAttachment[] | undefined =
      patch.attachments !== undefined
        ? patch.attachments
        : existing.attachments.length > 0
          ? existing.attachments.map((att) => ({
              filename: att.filename,
              content: att.content,
              contentType: att.contentType,
            }))
          : undefined;

    const mergedOptions: SendEmailOptions = {
      to: patch.to !== undefined ? patch.to : existing.to,
      cc: patch.cc !== undefined ? patch.cc : existing.cc.length > 0 ? existing.cc : undefined,
      bcc: patch.bcc !== undefined ? patch.bcc : existing.bcc.length > 0 ? existing.bcc : undefined,
      subject: patch.subject !== undefined ? patch.subject : existing.subject,
      text: patch.text !== undefined ? patch.text : existing.text,
      html: patch.html !== undefined ? patch.html : existing.html,
      attachments: preservedAttachments,
      inReplyTo: patch.inReplyTo !== undefined ? patch.inReplyTo : existing.inReplyTo,
      references: patch.references !== undefined ? patch.references : existing.references,
    };

    const created = await this.createDraft(mergedOptions, from, existing.mailbox);

    // 严守零 EXPUNGE：将旧草稿软移至 Trash
    let archivedToTrash = false;
    let warning: string | undefined;
    try {
      await this.moveEmail(draftUid, "trash", existing.mailbox);
      archivedToTrash = true;
    } catch (err: unknown) {
      warning = `新草稿已创建，但将旧草稿 (UID: ${draftUid}) 移入回收站失败: ${formatSafeError(err)}`;
      logger.warn(warning, { accountId: this.accountId, draftUid });
    }

    return {
      success: true,
      mailbox: created.mailbox,
      uid: created.uid,
      replacedUid: draftUid,
      archivedToTrash,
      messageId: created.messageId,
      warning,
    };
  }

  /**
   * 将已发出的原始 MIME 邮件追加归档至 Sent 文件夹
   *
   * @param rawMime 完整 RFC 822 MIME Buffer
   * @returns 物理已发送文件夹路径
   */
  async appendToSent(rawMime: Buffer): Promise<string> {
    return this.withClient(
      async (client) => {
        const mailboxes = await this.getCachedMailboxes(client);
        const sentPath = resolveSpecialMailbox("sent", mailboxes);
        await client.append(sentPath, rawMime, ["\\Seen"]);
        return sentPath;
      },
      { retryOnReconnect: false }
    );
  }

  /**
   * 从原始 RFC 5322 头部缓冲区提取 message-id、in-reply-to 与 references 标识
   */
  private parseThreadHeaderFields(headersBuf?: Buffer): {
    messageId?: string;
    inReplyTo?: string;
    references: string[];
  } {
    if (!headersBuf || headersBuf.byteLength === 0) {
      return { references: [] };
    }
    // 展开 RFC 5322 折叠头（CRLF + 空白）
    const unfolded = headersBuf
      .toString("utf-8")
      .replace(/\r?\n[ \t]+/g, " ");

    const extractIds = (headerName: string): string[] => {
      const re = new RegExp(`^${headerName}\\s*:\\s*(.+)$`, "gim");
      const ids: string[] = [];
      for (const match of unfolded.matchAll(re)) {
        const angleIds = match[1].match(/<[^<>\s]+>/g);
        if (angleIds) {
          for (const id of angleIds) {
            const norm = normalizeMessageId(id);
            if (norm) ids.push(norm);
          }
        } else {
          const fallback = normalizeMessageId(match[1]);
          if (fallback) ids.push(fallback);
        }
      }
      return Array.from(new Set(ids));
    };

    const msgIds = extractIds("message-id");
    const inReplyTos = extractIds("in-reply-to");
    const references = extractIds("references");

    return {
      messageId: msgIds[0],
      inReplyTo: inReplyTos[0],
      references,
    };
  }

  /**
   * 跨当前邮箱与 Sent 目录重构完整会话线程 (Thread Reconstruction, ADR-0014)
   *
   * 先探测服务商是否真实支持 HEADER In-Reply-To 检索（规避 QQ 等邮局静默退化为全量返回），
   * 并采用“轻量头部批拉 + 精确 RFC 线程图连通性校验 + 仅对确认命中邮件按需拉正文”策略，
   * 兼顾零误报与毫秒级响应。
   *
   * @param uid 锚点邮件 UID
   * @param mailbox 锚点邮件所在邮箱别名或路径，默认 INBOX
   * @param options 线程条数与 Token 预算控制选项
   * @returns 按时间正序排布的会话线程结果
   */
  async getThread(
    uid: number,
    mailbox = "INBOX",
    options: { maxMessages?: number; maxTotalBodyBytes?: number } = {}
  ): Promise<EmailThreadResult> {
    const maxMessages = Math.min(
      Math.max(Math.floor(options.maxMessages ?? DEFAULT_THREAD_MAX_MESSAGES), 1),
      50
    );
    const maxTotalBodyBytes = Math.max(
      Math.floor(options.maxTotalBodyBytes ?? DEFAULT_THREAD_MAX_TOTAL_BODY_BYTES),
      4096
    );

    interface LightweightHeaderNode {
      uid: number;
      mailbox: string;
      from: string;
      subject: string;
      date: string;
      messageId?: string;
      inReplyTo?: string;
      references: string[];
      raw?: RawParsedEmail;
    }

    return this.withClient(async (client) => {
      const mailboxes = await this.getCachedMailboxes(client);
      const anchorMailbox = resolveSpecialMailbox(mailbox, mailboxes);
      const anchorRaw = await this.fetchAndParseRawEmail(client, uid, anchorMailbox);

      // 确定联合扫描范围：当前 Mailbox + Sent（若 Sent 存在且不同）
      const sentPath = resolveSpecialMailbox("sent", mailboxes);
      const sentExists = mailboxes.some(
        (m) => m.path.toLowerCase() === sentPath.toLowerCase()
      );
      const scanMailboxes =
        sentExists && sentPath.toLowerCase() !== anchorMailbox.toLowerCase()
          ? [anchorMailbox, sentPath]
          : [anchorMailbox];

      const anchorIds = new Set<string>();
      const addAnchorId = (val?: string) => {
        const norm = normalizeMessageId(val);
        if (norm) anchorIds.add(norm);
      };
      addAnchorId(anchorRaw.messageId);
      addAnchorId(anchorRaw.inReplyTo);
      for (const ref of anchorRaw.references || []) {
        addAnchorId(ref);
      }

      const normalizedAnchorSubject = normalizeSubjectForThread(anchorRaw.subject);
      const strategy: "headers" | "subject_fallback" =
        anchorIds.size > 0 ? "headers" : "subject_fallback";

      const nodesByKey = new Map<string, LightweightHeaderNode>();
      nodesByKey.set(`${anchorMailbox}:${anchorRaw.uid}`, {
        uid: anchorRaw.uid,
        mailbox: anchorMailbox,
        from: anchorRaw.from,
        subject: anchorRaw.subject,
        date: anchorRaw.date,
        messageId: normalizeMessageId(anchorRaw.messageId),
        inReplyTo: normalizeMessageId(anchorRaw.inReplyTo),
        references: (anchorRaw.references || [])
          .map((r) => normalizeMessageId(r))
          .filter((r): r is string => Boolean(r)),
        raw: anchorRaw,
      });

      // 批量拉取候选 UID 的轻量头信息（单次 FETCH 往返，绝不盲目全量下载无关邮件）
      const hydrateLightweightNodes = async (
        boxPath: string,
        candidateUids: number[]
      ): Promise<void> => {
        const missing = candidateUids.filter((u) => !nodesByKey.has(`${boxPath}:${u}`));
        if (missing.length === 0) return;

        if (typeof client.fetch === "function") {
          const lock = await client.getMailboxLock(boxPath);
          try {
            for await (const msg of client.fetch(
              missing,
              {
                uid: true,
                envelope: true,
                headers: ["message-id", "in-reply-to", "references"],
              },
              { uid: true }
            )) {
              const parsedHdrs = this.parseThreadHeaderFields(msg.headers);
              const envMsgId = normalizeMessageId(msg.envelope?.messageId);
              const envInReplyTo = normalizeMessageId(msg.envelope?.inReplyTo);
              const fromAddr = msg.envelope?.from?.[0]
                ? `${msg.envelope.from[0].name || ""} <${msg.envelope.from[0].address || ""}>`.trim()
                : "未知发件人";

              nodesByKey.set(`${boxPath}:${msg.uid}`, {
                uid: msg.uid,
                mailbox: boxPath,
                from: fromAddr,
                subject: msg.envelope?.subject || "(无主题)",
                date: msg.envelope?.date?.toISOString() || new Date().toISOString(),
                messageId: parsedHdrs.messageId || envMsgId,
                inReplyTo: parsedHdrs.inReplyTo || envInReplyTo,
                references: parsedHdrs.references,
              });
            }
          } finally {
            lock.release();
          }
          return;
        }

        // 兼容仅实现 download 的精简 Mock 客户端
        for (const u of missing) {
          try {
            const rawMsg = await this.fetchAndParseRawEmail(client, u, boxPath);
            nodesByKey.set(`${boxPath}:${u}`, {
              uid: rawMsg.uid,
              mailbox: boxPath,
              from: rawMsg.from,
              subject: rawMsg.subject,
              date: rawMsg.date,
              messageId: normalizeMessageId(rawMsg.messageId),
              inReplyTo: normalizeMessageId(rawMsg.inReplyTo),
              references: (rawMsg.references || [])
                .map((r) => normalizeMessageId(r))
                .filter((r): r is string => Boolean(r)),
              raw: rawMsg,
            });
          } catch {
            // 忽略单封读取异常
          }
        }
      };

      // 探测服务商是否真正支持 HEADER In-Reply-To 精确检索（缓存于 ImapService 实例）
      const ensureReplyHeaderSupport = async (boxPath: string): Promise<boolean> => {
        if (this.supportsReplyHeaderSearch !== null) {
          return this.supportsReplyHeaderSearch;
        }
        const lock = await client.getMailboxLock(boxPath);
        try {
          const probe = await client.search(
            { header: { "in-reply-to": "<__mcp_thread_probe_nonexistent__@invalid>" } },
            { uid: true }
          );
          this.supportsReplyHeaderSearch = Array.isArray(probe) && probe.length === 0;
        } catch {
          this.supportsReplyHeaderSearch = false;
        } finally {
          lock.release();
        }
        if (!this.supportsReplyHeaderSearch) {
          logger.debug("当前 IMAP 服务商忽略 HEADER In-Reply-To 过滤，线程重构已启用轻量头部精准过滤模式", {
            accountId: this.accountId,
          });
        }
        return this.supportsReplyHeaderSearch;
      };

      if (strategy === "headers") {
        const replyHeaderSupported = await ensureReplyHeaderSupport(anchorMailbox);
        const searchHeaderFields = replyHeaderSupported
          ? ["message-id", "in-reply-to", "references"]
          : ["message-id"];

        const queriedIds = new Set<string>();
        const candidateUidsByBox = new Map<string, Set<number>>();
        for (const boxPath of scanMailboxes) {
          candidateUidsByBox.set(boxPath, new Set<number>());
        }

        // 若服务商不支持 HEADER In-Reply-To，先按归一化主题收集同主题候选池（上限 80 封）用于精准头图匹配
        if (!replyHeaderSupported && normalizedAnchorSubject.length > 0) {
          for (const boxPath of scanMailboxes) {
            const lock = await client.getMailboxLock(boxPath);
            try {
              const res = await client.search(
                { subject: normalizedAnchorSubject },
                { uid: true }
              );
              if (Array.isArray(res)) {
                const top = [...res].sort((a, b) => b - a).slice(0, 80);
                for (const u of top) candidateUidsByBox.get(boxPath)!.add(u);
              }
            } catch {
              // 忽略降级主题检索异常
            } finally {
              lock.release();
            }
          }
        }

        // 最多两跳 RFC 头部检索扩展，收集所有潜在候选 UID 并批量拉取轻量头部
        const expandedIds = new Set<string>(anchorIds);
        for (let hop = 0; hop < 2; hop++) {
          const pendingIds = Array.from(expandedIds).filter((id) => !queriedIds.has(id));
          if (pendingIds.length === 0 && hop > 0) break;
          for (const id of pendingIds) queriedIds.add(id);

          for (const boxPath of scanMailboxes) {
            const boxSet = candidateUidsByBox.get(boxPath)!;
            if (pendingIds.length > 0) {
              const lock = await client.getMailboxLock(boxPath);
              try {
                for (const msgId of pendingIds) {
                  for (const headerName of searchHeaderFields) {
                    try {
                      const res = await client.search(
                        { header: { [headerName]: msgId } },
                        { uid: true }
                      );
                      if (Array.isArray(res)) {
                        for (const foundUid of [...res].sort((a, b) => b - a).slice(0, 50)) {
                          boxSet.add(foundUid);
                        }
                      }
                    } catch {
                      // 跳过不支持的头部键
                    }
                  }
                }
              } finally {
                lock.release();
              }
            }

            await hydrateLightweightNodes(
              boxPath,
              Array.from(boxSet).sort((a, b) => b - a).slice(0, 80)
            );
          }

          // 基于真实拉回的轻量头部执行精确连通图闭包，绝不混入任何无关邮件
          let grew = true;
          while (grew) {
            grew = false;
            for (const node of nodesByKey.values()) {
              const nodeIds = [
                ...(node.messageId ? [node.messageId] : []),
                ...(node.inReplyTo ? [node.inReplyTo] : []),
                ...node.references,
              ];
              if (nodeIds.some((id) => expandedIds.has(id))) {
                for (const id of nodeIds) {
                  if (!expandedIds.has(id)) {
                    expandedIds.add(id);
                    grew = true;
                  }
                }
              }
            }
          }
        }

        // 严格剔除任何未与锚点线程图连通的候选节点（彻底杜绝服务商误报）
        for (const [key, node] of nodesByKey.entries()) {
          if (key === `${anchorMailbox}:${anchorRaw.uid}`) continue;
          const nodeIds = [
            ...(node.messageId ? [node.messageId] : []),
            ...(node.inReplyTo ? [node.inReplyTo] : []),
            ...node.references,
          ];
          if (!nodeIds.some((id) => expandedIds.has(id))) {
            nodesByKey.delete(key);
          }
        }
      } else if (normalizedAnchorSubject.length > 0) {
        // 锚点邮件完全缺失 RFC 线程头时降级按归一化主题检索
        for (const boxPath of scanMailboxes) {
          const lock = await client.getMailboxLock(boxPath);
          let candidateUids: number[] = [];
          try {
            const res = await client.search(
              { subject: normalizedAnchorSubject },
              { uid: true }
            );
            if (Array.isArray(res)) {
              candidateUids = [...res].sort((a, b) => b - a).slice(0, 60);
            }
          } catch {
            candidateUids = [];
          } finally {
            lock.release();
          }
          await hydrateLightweightNodes(boxPath, candidateUids);
        }

        for (const [key, node] of nodesByKey.entries()) {
          if (key === `${anchorMailbox}:${anchorRaw.uid}`) continue;
          if (normalizeSubjectForThread(node.subject) !== normalizedAnchorSubject) {
            nodesByKey.delete(key);
          }
        }
      }

      // 按 Message-ID 去重（跨目录同封邮件优先保留锚点目录副本）
      const dedupedNodes: LightweightHeaderNode[] = [];
      const seenMsgIds = new Set<string>();
      const allNodes = Array.from(nodesByKey.values()).sort((a, b) => {
        const aIsAnchorBox = a.mailbox === anchorMailbox ? 0 : 1;
        const bIsAnchorBox = b.mailbox === anchorMailbox ? 0 : 1;
        if (aIsAnchorBox !== bIsAnchorBox) return aIsAnchorBox - bIsAnchorBox;
        return a.uid - b.uid;
      });

      for (const node of allNodes) {
        if (node.messageId) {
          if (seenMsgIds.has(node.messageId)) continue;
          seenMsgIds.add(node.messageId);
        }
        dedupedNodes.push(node);
      }

      // 按时间正序排布
      dedupedNodes.sort((a, b) => {
        const diff = new Date(a.date).getTime() - new Date(b.date).getTime();
        return diff !== 0 ? diff : a.uid - b.uid;
      });

      // 先按 maxMessages 剪枝，仅对最新 <= maxMessages 封真正下载完整正文，避免无谓全量下载
      const omittedByCountNodes =
        dedupedNodes.length > maxMessages
          ? dedupedNodes.slice(0, dedupedNodes.length - maxMessages)
          : [];
      const downloadTargets =
        dedupedNodes.length > maxMessages
          ? dedupedNodes.slice(dedupedNodes.length - maxMessages)
          : dedupedNodes;

      const purifiedTargets: Array<{ item: ThreadMessageItem; bodyBytes: number }> = [];
      for (const node of downloadTargets) {
        const rawMsg =
          node.raw || (await this.fetchAndParseRawEmail(client, node.uid, node.mailbox));
        const purified = purifyEmailBody(rawMsg.text, rawMsg.html);
        const item: ThreadMessageItem = {
          uid: rawMsg.uid,
          mailbox: rawMsg.mailbox,
          from: rawMsg.from,
          to: rawMsg.to,
          cc: rawMsg.cc.length > 0 ? rawMsg.cc : undefined,
          subject: rawMsg.subject,
          date: rawMsg.date,
          messageId: rawMsg.messageId,
          inReplyTo: rawMsg.inReplyTo,
          references: rawMsg.references,
          bodyMarkdown: purified.content,
          truncated: purified.truncated,
          attachments: rawMsg.attachments.map((att) => ({
            id: att.id,
            filename: att.filename,
            contentType: att.contentType,
            size: att.size,
          })),
        };
        purifiedTargets.push({
          item,
          bodyBytes: Buffer.byteLength(purified.content, "utf-8"),
        });
      }

      const keptReversed: ThreadMessageItem[] = [];
      const omittedByBudgetReversed: ThreadOmittedItem[] = [];
      let usedBytes = 0;
      let budgetExhausted = false;

      // 从最新邮件倒序纳入；一旦触发 60KB 预算上限立即停止纳入更早邮件，保证连续最新尾部无断层
      for (let i = purifiedTargets.length - 1; i >= 0; i--) {
        const { item, bodyBytes } = purifiedTargets[i];
        const withinBytes =
          keptReversed.length === 0 || usedBytes + bodyBytes <= maxTotalBodyBytes;

        if (!budgetExhausted && withinBytes) {
          keptReversed.push(item);
          usedBytes += bodyBytes;
        } else {
          budgetExhausted = true;
          omittedByBudgetReversed.push({
            uid: item.uid,
            mailbox: item.mailbox,
            from: item.from,
            subject: item.subject,
            date: item.date,
          });
        }
      }

      const messages = keptReversed.reverse();
      const omittedMessages: ThreadOmittedItem[] = [
        ...omittedByCountNodes.map((n) => ({
          uid: n.uid,
          mailbox: n.mailbox,
          from: n.from,
          subject: n.subject,
          date: n.date,
        })),
        ...omittedByBudgetReversed.reverse(),
      ];

      return {
        anchorUid: uid,
        mailbox: anchorMailbox,
        subject: normalizedAnchorSubject || anchorRaw.subject,
        strategy,
        totalMessages: dedupedNodes.length,
        returnedCount: messages.length,
        omittedCount: omittedMessages.length,
        truncatedByBudget: omittedMessages.length > 0,
        omittedMessages: omittedMessages.length > 0 ? omittedMessages : undefined,
        messages,
      };
    });
  }

  /**
   * 极速获取邮箱文件夹状态与未读统计看板
   *
   * @param mailboxAlias 可选指定文件夹别名或物理路径，缺省时查询全部可用文件夹
   * @returns 邮箱状态看板概览报告
   */
  async getMailboxStatus(mailboxAlias?: string): Promise<MailboxStatusReport> {
    return this.withClient(async (client) => {
      const allMailboxes = await this.getCachedMailboxes(client);

      if (mailboxAlias && mailboxAlias.toUpperCase() !== "ALL") {
        const resolvedPath = resolveSpecialMailbox(mailboxAlias, allMailboxes);
        const status = await client.status(resolvedPath, {
          messages: true,
          unseen: true,
          recent: true,
        });

        const item: MailboxStatus = {
          mailbox: resolvedPath,
          total: status.messages || 0,
          unseen: status.unseen || 0,
          recent: status.recent || 0,
        };

        return {
          mailboxes: [item],
          totalUnseen: item.unseen,
          totalMessages: item.total,
        };
      }

      const statusPromises = allMailboxes.map(async (box) => {
        try {
          const status = await client.status(box.path, {
            messages: true,
            unseen: true,
            recent: true,
          });

          return {
            mailbox: box.path,
            total: status.messages || 0,
            unseen: status.unseen || 0,
            recent: status.recent || 0,
          };
        } catch {
          return {
            mailbox: box.path,
            total: 0,
            unseen: 0,
            recent: 0,
          };
        }
      });

      const items = await Promise.all(statusPromises);
      let totalUnseen = 0;
      let totalMessages = 0;

      for (const item of items) {
        totalUnseen += item.unseen;
        totalMessages += item.total;
      }

      return {
        mailboxes: items,
        totalUnseen,
        totalMessages,
      };
    });
  }

  /**
   * 将邮件 UID 或 UID 列表格式化为 IMAP SequenceSet 字符串并执行有效性校验
   */
  private formatUidRange(uids: number | number[]): { range: string; count: number } {
    const list = Array.isArray(uids) ? uids : [uids];
    const valid = list.filter(
      (u) => typeof u === "number" && Number.isInteger(u) && u > 0
    );
    if (valid.length === 0) {
      throw new Error("请提供至少一个有效的邮件 UID 标识符");
    }
    const sorted = Array.from(new Set(valid)).sort((a, b) => a - b);
    return {
      range: sorted.join(","),
      count: sorted.length,
    };
  }

  /**
   * 修改邮件的已读/未读状态标记 (\Seen)
   */
  async markEmailRead(
    uids: number | number[],
    read = true,
    mailbox = "INBOX"
  ): Promise<MarkEmailReadResult> {
    const { range, count } = this.formatUidRange(uids);
    return this.withClient(async (client) => {
      const mailboxes = await this.getCachedMailboxes(client);
      const resolvedMailbox = resolveSpecialMailbox(mailbox, mailboxes);

      const lock = await client.getMailboxLock(resolvedMailbox);
      try {
        if (read) {
          await client.messageFlagsAdd(range, ["\\Seen"], { uid: true });
        } else {
          await client.messageFlagsRemove(range, ["\\Seen"], { uid: true });
        }

        return {
          success: true,
          count,
          read,
        };
      } finally {
        lock.release();
      }
    });
  }

  /**
   * 修改邮件的星标/置顶标记 (\Flagged)
   */
  async flagEmail(
    uids: number | number[],
    flagged = true,
    mailbox = "INBOX"
  ): Promise<FlagEmailResult> {
    const { range, count } = this.formatUidRange(uids);
    return this.withClient(async (client) => {
      const mailboxes = await this.getCachedMailboxes(client);
      const resolvedMailbox = resolveSpecialMailbox(mailbox, mailboxes);

      const lock = await client.getMailboxLock(resolvedMailbox);
      try {
        if (flagged) {
          await client.messageFlagsAdd(range, ["\\Flagged"], { uid: true });
        } else {
          await client.messageFlagsRemove(range, ["\\Flagged"], { uid: true });
        }

        return {
          success: true,
          count,
          flagged,
        };
      } finally {
        lock.release();
      }
    });
  }

  /**
   * 将邮件跨文件夹移动或转移至回收站进行安全软删除（彻底杜绝物理硬删除 EXPUNGE）
   */
  async moveEmail(
    uids: number | number[],
    targetMailbox: string,
    sourceMailbox = "INBOX"
  ): Promise<MoveEmailResult> {
    const { range, count } = this.formatUidRange(uids);
    return this.withClient(
      async (client) => {
        const mailboxes = await this.getCachedMailboxes(client);
        const resolvedSource = resolveSpecialMailbox(sourceMailbox, mailboxes);
        const resolvedTarget = resolveSpecialMailbox(targetMailbox, mailboxes);

        const lock = await client.getMailboxLock(resolvedSource);
        try {
          await client.messageMove(range, resolvedTarget, { uid: true });

          return {
            success: true,
            count,
            sourceMailbox: resolvedSource,
            targetMailbox: resolvedTarget,
          };
        } finally {
          lock.release();
        }
      },
      { retryOnReconnect: false }
    );
  }
}

export const imapService = new ImapService();
