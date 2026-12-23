/**
 * v2.0.0 核心工作流与 IMAP 复用单元测试：转发、回复草稿、更新/发送草稿、跨目录线程重构与会话复用
 *
 * @author Ateng
 * @since 2026-12-23
 */
import { describe, expect, it, vi } from "vitest";
import { ImapService } from "../src/services/imap.service.js";
import {
  createReplyDraft,
  forwardEmail,
  sendDraft,
} from "../src/services/workflow.service.js";
import type { AccountProfile, ImapConfig, RawParsedEmail } from "../src/types/index.js";

describe("v2.0.0 Workflows & IMAP Session Reuse", () => {
  const mockImapConfig: ImapConfig = {
    host: "imap.example.com",
    port: 993,
    secure: true,
    user: "me@company.com",
    pass: "secret",
  };

  const mockAccount: AccountProfile = {
    id: "work",
    email: "me@company.com",
    smtp: {
      host: "smtp.company.com",
      port: 465,
      secure: true,
      user: "me@company.com",
      pass: "secret",
      from: "Me <me@company.com>",
    },
    imap: mockImapConfig,
  };

  it("forwardEmail 应默认内存流携带原邮件正文与全部附件，并支持关闭或按 ID 子集筛选", async () => {
    const originalRaw: RawParsedEmail = {
      uid: 77,
      mailbox: "INBOX",
      from: "Alice <alice@partner.com>",
      fromAddress: "alice@partner.com",
      to: ["me@company.com"],
      cc: ["lead@company.com"],
      bcc: [],
      subject: "项目合同终稿",
      date: "2026-12-20T10:00:00.000Z",
      text: "请查收合同与附件清单。",
      attachments: [
        {
          id: "0",
          filename: "contract.pdf",
          contentType: "application/pdf",
          size: 12,
          content: Buffer.from("PDF-DATA-001"),
        },
        {
          id: "1",
          filename: "budget.xlsx",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: 12,
          content: Buffer.from("XLS-DATA-002"),
        },
      ],
    };

    let sentPayload: any = null;
    const mockImap = {
      getRawMessageWithAttachments: vi.fn().mockResolvedValue(originalRaw),
      appendToSent: vi.fn().mockResolvedValue("Sent"),
    };
    const mockSmtp = {
      sendEmail: vi.fn().mockImplementation(async (opts) => {
        sentPayload = opts;
        return { messageId: "<fwd-1@company.com>", accepted: ["bob@company.com"] };
      }),
    };

    // 1. 默认转发携带全部 2 个原附件（内存 Buffer）
    const res1 = await forwardEmail(
      {
        originalUid: 77,
        to: "bob@company.com",
        text: "请法务同事协助审阅。",
      },
      mockAccount,
      mockImap as any,
      mockSmtp as any
    );

    expect(res1.subject).toBe("Fwd: 项目合同终稿");
    expect(res1.forwardedAttachments).toEqual(["contract.pdf", "budget.xlsx"]);
    expect(sentPayload.attachments).toHaveLength(2);
    expect(Buffer.isBuffer(sentPayload.attachments[0].content)).toBe(true);
    expect(sentPayload.text).toContain("请法务同事协助审阅。");
    expect(sentPayload.text).toContain("---------- 转发邮件 ----------");

    // 2. 按 attachmentIds 仅转发第 1 个附件
    const res2 = await forwardEmail(
      {
        originalUid: 77,
        to: "bob@company.com",
        attachmentIds: ["1"],
      },
      mockAccount,
      mockImap as any,
      mockSmtp as any
    );
    expect(res2.forwardedAttachments).toEqual(["budget.xlsx"]);
    expect(sentPayload.attachments).toHaveLength(1);

    // 3. includeAttachments: false 不携带任何原附件
    const res3 = await forwardEmail(
      {
        originalUid: 77,
        to: "bob@company.com",
        includeAttachments: false,
      },
      mockAccount,
      mockImap as any,
      mockSmtp as any
    );
    expect(res3.forwardedAttachments).toEqual([]);
    expect(sentPayload.attachments).toBeUndefined();

    // 4. 转发仅含 HTML 的原信且只传纯文本附言时，纯文本不得含 ###/** 且自动生成保留原 HTML 排版的富文本
    const htmlOnlyOriginal: RawParsedEmail = {
      ...originalRaw,
      text: undefined,
      html: "<!DOCTYPE html><html><body><h3>重要财务报表</h3><p>总额 <strong>100万</strong></p></body></html>",
      attachments: [],
    };
    mockImap.getRawMessageWithAttachments.mockResolvedValueOnce(htmlOnlyOriginal);

    await forwardEmail(
      {
        originalUid: 78,
        to: "bob@company.com",
        text: "请查收下面转发的富文本报表。",
      },
      mockAccount,
      mockImap as any,
      mockSmtp as any
    );

    expect(sentPayload.text).not.toContain("###");
    expect(sentPayload.text).not.toContain("**");
    expect(sentPayload.text).toContain("重要财务报表");
    expect(sentPayload.html).toContain("请查收下面转发的富文本报表。");
    expect(sentPayload.html).toContain("<h3>重要财务报表</h3>");
    expect(sentPayload.html).toContain("&lt;alice@partner.com&gt;");
  });

  it("createReplyDraft 应自动拉取原信并注入 RFC 线程头生成回复草稿", async () => {
    const mockImap = {
      getEmailDetail: vi.fn().mockResolvedValue({
        uid: 300,
        from: "Client <client@external.com>",
        fromAddress: "client@external.com",
        to: ["me@company.com", "pm@company.com"],
        cc: ["ops@company.com"],
        subject: "版本排期确认",
        date: "2026-12-21T00:00:00.000Z",
        messageId: "<client-300@external.com>",
        references: ["<root-1@external.com>"],
        attachments: [],
      }),
      createDraft: vi.fn().mockResolvedValue({
        success: true,
        mailbox: "Drafts",
        uid: 501,
        messageId: "<draft-501@company.com>",
        inReplyTo: "<client-300@external.com>",
      }),
    };

    const res = await createReplyDraft(
      { replyToUid: 300, replyAll: true, text: "已收到，草案如下。" },
      mockAccount,
      mockImap as any
    );

    expect(res.uid).toBe(501);
    expect(mockImap.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "client@external.com",
        cc: ["pm@company.com", "ops@company.com"],
        subject: "Re: 版本排期确认",
        inReplyTo: "<client-300@external.com>",
        references: ["<root-1@external.com>", "<client-300@external.com>"],
      }),
      "Me <me@company.com>"
    );
  });

  it("updateDraft 与 sendDraft 应严守 ADR-0014 零 EXPUNGE 原则，自动将旧草稿软移至 Trash", async () => {
    const rawDraftEml = [
      "From: Me <me@company.com>",
      "To: target@partner.com",
      "Subject: 合作方案草案",
      "In-Reply-To: <orig-1@partner.com>",
      "",
      "旧正文内容",
    ].join("\r\n");

    const mockLock = { release: vi.fn() };
    const mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([
        { path: "INBOX" },
        { path: "Drafts", specialUse: "\\Drafts" },
        { path: "Trash", specialUse: "\\Trash" },
      ]),
      getMailboxLock: vi.fn().mockResolvedValue(mockLock),
      download: vi.fn().mockResolvedValue({ content: Buffer.from(rawDraftEml) }),
      append: vi.fn().mockResolvedValue({ uid: 602 }),
      messageMove: vi.fn().mockResolvedValue(true),
    };

    const imap = new ImapService(mockImapConfig);
    (imap as any).createClient = () => mockClient;

    // 1. updateDraft：更新正文同时保留原收件人与 In-Reply-To，并将旧草稿 601 软移至 Trash
    const updateRes = await imap.updateDraft(
      601,
      { text: "更新后的正式内容" },
      "Me <me@company.com>"
    );

    expect(updateRes.uid).toBe(602);
    expect(updateRes.replacedUid).toBe(601);
    expect(updateRes.archivedToTrash).toBe(true);
    expect(mockClient.messageMove).toHaveBeenCalledWith("601", "Trash", { uid: true });

    // 2. sendDraft：经 SMTP 发出草稿 602 后将其软移至 Trash
    const mockSmtp = {
      sendEmail: vi.fn().mockResolvedValue({
        messageId: "<sent-602@company.com>",
        accepted: ["target@partner.com"],
      }),
    };

    const sendRes = await sendDraft(
      { uid: 602 },
      mockAccount,
      imap,
      mockSmtp as any,
      false
    );

    expect(sendRes.success).toBe(true);
    expect(sendRes.messageId).toBe("<sent-602@company.com>");
    expect(sendRes.archivedToTrash).toBe(true);
    expect(mockClient.messageMove).toHaveBeenCalledWith("602", "Trash", { uid: true });

    await imap.close();
  });

  it("getThread 应跨 INBOX 与 Sent 基于 RFC 线程头重构正序会话，并在超预算时优先保新附省略索引", async () => {
    const emlMap: Record<string, string> = {
      "INBOX:10": [
        "From: alice@external.com",
        "To: me@company.com",
        "Subject: 架构评审",
        "Date: Mon, 21 Dec 2026 08:00:00 GMT",
        "Message-ID: <m1@external.com>",
        "",
        "第一封邮件内容 " + "A".repeat(2500),
      ].join("\r\n"),
      "Sent:20": [
        "From: me@company.com",
        "To: alice@external.com",
        "Subject: Re: 架构评审",
        "Date: Mon, 21 Dec 2026 09:00:00 GMT",
        "Message-ID: <m2@company.com>",
        "In-Reply-To: <m1@external.com>",
        "References: <m1@external.com>",
        "",
        "第二封回复内容 " + "B".repeat(2500),
      ].join("\r\n"),
      "INBOX:30": [
        "From: alice@external.com",
        "To: me@company.com",
        "Subject: Re: 架构评审",
        "Date: Mon, 21 Dec 2026 10:00:00 GMT",
        "Message-ID: <m3@external.com>",
        "In-Reply-To: <m2@company.com>",
        "References: <m1@external.com> <m2@company.com>",
        "",
        "第三封最新结论内容",
      ].join("\r\n"),
    };

    let currentBox = "INBOX";
    const mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([
        { path: "INBOX", specialUse: "\\Inbox" },
        { path: "Sent", specialUse: "\\Sent" },
      ]),
      getMailboxLock: vi.fn().mockImplementation(async (box: string) => {
        currentBox = box;
        return { release: vi.fn() };
      }),
      search: vi.fn().mockImplementation(async (criteria: any) => {
        const hdr = criteria?.header || {};
        const target = Object.values(hdr)[0] as string;
        if (currentBox === "INBOX") {
          if (target === "<m1@external.com>" || target === "<m2@company.com>" || target === "<m3@external.com>") {
            return [10, 30];
          }
        }
        if (currentBox === "Sent") {
          if (target === "<m1@external.com>" || target === "<m2@company.com>") {
            return [20];
          }
        }
        return [];
      }),
      download: vi.fn().mockImplementation(async (uidStr: string) => {
        const raw = emlMap[`${currentBox}:${uidStr}`];
        return raw ? { content: Buffer.from(raw) } : null;
      }),
    };

    const imap = new ImapService(mockImapConfig);
    (imap as any).createClient = () => mockClient;

    // 1. 正常预算内返回完整 3 封时间正序会话（跨 INBOX + Sent）
    const fullThread = await imap.getThread(30, "INBOX");
    expect(fullThread.strategy).toBe("headers");
    expect(fullThread.totalMessages).toBe(3);
    expect(fullThread.returnedCount).toBe(3);
    expect(fullThread.omittedCount).toBe(0);
    expect(fullThread.messages.map((m) => m.messageId)).toEqual([
      "<m1@external.com>",
      "<m2@company.com>",
      "<m3@external.com>",
    ]);
    expect(fullThread.messages[1].mailbox).toBe("Sent");

    // 2. 紧缩总正文预算时应优先保留连续最新往来（绝不跳过中间大信再拉入更早小信造成线程断层）
    const emlMapWithGapRisk: Record<string, string> = {
      "INBOX:10": [
        "From: alice@external.com",
        "To: me@company.com",
        "Subject: 架构评审",
        "Date: Mon, 21 Dec 2026 08:00:00 GMT",
        "Message-ID: <m1@external.com>",
        "",
        "短早期邮件",
      ].join("\r\n"),
      "Sent:20": [
        "From: me@company.com",
        "To: alice@external.com",
        "Subject: Re: 架构评审",
        "Date: Mon, 21 Dec 2026 09:00:00 GMT",
        "Message-ID: <m2@company.com>",
        "In-Reply-To: <m1@external.com>",
        "References: <m1@external.com>",
        "",
        "超大中间邮件 " + "B".repeat(5000),
      ].join("\r\n"),
      "INBOX:30": [
        "From: alice@external.com",
        "To: me@company.com",
        "Subject: Re: 架构评审",
        "Date: Mon, 21 Dec 2026 10:00:00 GMT",
        "Message-ID: <m3@external.com>",
        "In-Reply-To: <m2@company.com>",
        "References: <m1@external.com> <m2@company.com>",
        "",
        "第三封最新结论内容",
      ].join("\r\n"),
    };
    mockClient.download.mockImplementation(async (uidStr: string) => {
      const raw = emlMapWithGapRisk[`${currentBox}:${uidStr}`];
      return raw ? { content: Buffer.from(raw) } : null;
    });

    const cappedThread = await imap.getThread(30, "INBOX", { maxTotalBodyBytes: 4096 });
    expect(cappedThread.truncatedByBudget).toBe(true);
    expect(cappedThread.returnedCount).toBe(1);
    expect(cappedThread.omittedCount).toBe(2);
    expect(cappedThread.messages.map((m) => m.uid)).toEqual([30]);
    expect(cappedThread.omittedMessages?.map((m) => m.uid)).toEqual([10, 20]);

    await imap.close();
  });

  it("getThread 在服务商静默忽略 HEADER In-Reply-To 返回全量邮箱时（如 QQ 邮箱），应通过轻量头部连通性过滤杜绝误报", async () => {
    const emlByUid: Record<number, string> = {
      100: [
        "From: bob@example.com",
        "To: me@company.com",
        "Subject: 季度规划",
        "Date: Mon, 21 Dec 2026 08:00:00 GMT",
        "Message-ID: <plan-100@example.com>",
        "",
        "原邮件正文",
      ].join("\r\n"),
      101: [
        "From: me@company.com",
        "To: bob@example.com",
        "Subject: Re: 季度规划",
        "Date: Mon, 21 Dec 2026 09:00:00 GMT",
        "Message-ID: <plan-101@company.com>",
        "In-Reply-To: <plan-100@example.com>",
        "References: <plan-100@example.com>",
        "",
        "回复正文",
      ].join("\r\n"),
      999: [
        "From: spam@other.com",
        "To: me@company.com",
        "Subject: 无关广告邮件",
        "Date: Mon, 21 Dec 2026 10:00:00 GMT",
        "Message-ID: <unrelated-999@other.com>",
        "",
        "彻底无关的邮件",
      ].join("\r\n"),
    };

    const mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([{ path: "INBOX", specialUse: "\\Inbox" }]),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      search: vi.fn().mockImplementation(async (criteria: any) => {
        // 模拟 QQ 邮箱：HEADER in-reply-to 总是退化为全量返回（包含无关 UID 999）
        if (criteria?.header?.["in-reply-to"]) {
          return [100, 101, 999];
        }
        if (criteria?.header?.["message-id"] === "<plan-100@example.com>") {
          return [100];
        }
        if (criteria?.subject) {
          return [100, 101, 999];
        }
        return [];
      }),
      fetch: vi.fn().mockImplementation(async function* (uids: number[]) {
        for (const u of uids) {
          const raw = emlByUid[u];
          if (!raw) continue;
          const [hdrPart] = raw.split("\r\n\r\n");
          yield {
            uid: u,
            envelope: {
              from: [{ name: "", address: u === 999 ? "spam@other.com" : "bob@example.com" }],
              subject: u === 999 ? "无关广告邮件" : "季度规划",
              date: new Date("2026-12-21T08:00:00Z"),
            },
            headers: Buffer.from(hdrPart),
          };
        }
      }),
      download: vi.fn().mockImplementation(async (uidStr: string) => {
        const raw = emlByUid[Number(uidStr)];
        return raw ? { content: Buffer.from(raw) } : null;
      }),
    };

    const imap = new ImapService(mockImapConfig);
    (imap as any).createClient = () => mockClient;

    const thread = await imap.getThread(101, "INBOX");
    expect(thread.strategy).toBe("headers");
    expect(thread.totalMessages).toBe(2);
    expect(thread.messages.map((m) => m.uid)).toEqual([100, 101]);
    // 严格断言：绝不会全量下载无关邮件 UID 999
    expect(mockClient.download).not.toHaveBeenCalledWith("999", undefined, { uid: true });

    await imap.close();
  });

  it("ImapService 应复用连接、缓存目录列表、FIFO 串行队列保护，并在连接异常断开时自动重连重试 (ADR-0015)", async () => {
    let connectCount = 0;
    let firstSearchFailed = false;
    const executionOrder: string[] = [];

    const makeMockClient = () => {
      connectCount++;
      const instanceId = connectCount;
      return {
        usable: true,
        connect: vi.fn().mockResolvedValue(undefined),
        logout: vi.fn().mockResolvedValue(undefined),
        list: vi.fn().mockResolvedValue([{ path: "INBOX" }]),
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        status: vi.fn().mockImplementation(async (box: string) => {
          executionOrder.push(`start-${instanceId}-${box}`);
          await new Promise((r) => setTimeout(r, 15));
          executionOrder.push(`end-${instanceId}-${box}`);
          return { messages: 5, unseen: 1, recent: 0 };
        }),
        search: vi.fn().mockImplementation(async () => {
          if (instanceId === 1 && !firstSearchFailed) {
            firstSearchFailed = true;
            throw new Error("Connection not available");
          }
          return [];
        }),
      };
    };

    const imap = new ImapService(mockImapConfig, { idleTtlMs: 5000 });
    (imap as any).createClient = makeMockClient;

    // 并发发起 2 次状态查询：应共用同一连接（connectCount === 1）且严格串行完成
    await Promise.all([imap.getMailboxStatus("INBOX"), imap.getMailboxStatus("INBOX")]);
    expect(connectCount).toBe(1);
    expect(executionOrder).toEqual([
      "start-1-INBOX",
      "end-1-INBOX",
      "start-1-INBOX",
      "end-1-INBOX",
    ]);

    // 复用连接突发断线错误时，应自动重建第 2 个连接并重试成功
    const searchRes = await imap.searchEmails({ mailbox: "INBOX" });
    expect(connectCount).toBe(2);
    expect(searchRes.items).toEqual([]);

    await imap.close();
  });
});
