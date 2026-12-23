/**
 * 多维检索分页、精准附件识别、MIME Preview 解码与 UID-First 单元测试
 *
 * @author Ateng
 * @since 2026-10-08
 */
import { describe, expect, it, vi } from "vitest";
import { ImapService } from "../src/services/imap.service.js";
import {
  decodePreviewFromSource,
  extractPreviewSnippet,
  hasRealAttachments,
  parseBodyFromRawOrParts,
} from "../src/services/mailbox-resolver.js";
import type { ImapConfig } from "../src/types/index.js";

describe("Inbound Search & Preview Snippet", () => {
  it("extractPreviewSnippet 应净化 HTML/CSS/脚本与数字实体并截断至 150 字符 Preview 摘要", () => {
    const rawHtml = `
      <html>
        <head>
          <style>body { color: red; font-size: 14px; }</style>
          <script>alert('malicious script');</script>
        </head>
        <body>
          <!-- hidden comment -->
          <p>尊敬的客户&nbsp;：&amp;合作伙伴&#65292;</p>
          <div>
            这是关于 2026 年第四季度战略合作规划的备忘录。我们计划在下个月初正式启动联合研发项目，并召开线上评审启动会。请查阅详细日程并于本周五前反馈意见。感谢您的持续支持与配合！期待后续深入沟通交流。为了确保各项工作能够按时保质完成，请相关部门负责人务必于明天下午下班前提交初步人员名单及里程碑时间表。
          </div>
        </body>
      </html>
    `;

    const snippet = extractPreviewSnippet(rawHtml, 150);

    expect(snippet).not.toContain("<style>");
    expect(snippet).not.toContain("alert(");
    expect(snippet).not.toContain("hidden comment");
    expect(snippet).not.toContain("<p>");
    expect(snippet).not.toContain("&nbsp;");
    expect(snippet).toContain("尊敬的客户 ：&合作伙伴，");
    expect(snippet.length).toBe(153); // 150 + '...'
    expect(snippet.endsWith("...")).toBe(true);

    const shortText = "简短邮件通知。";
    expect(extractPreviewSnippet(shortText, 150)).toBe("简短邮件通知。");
  });

  it("decodePreviewFromSource 应正确解码 Base64 与 Quoted-Printable 中文邮件正文", async () => {
    const chineseText = "您好，这是采用 Base64 编码的中文邮件预览摘要测试内容。";
    const base64Mime = Buffer.from(
      [
        "From: alice@example.com",
        "Subject: Base64 Test",
        'Content-Type: text/plain; charset="utf-8"',
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(chineseText, "utf-8").toString("base64"),
      ].join("\r\n")
    );

    const preview = await decodePreviewFromSource(base64Mime, undefined, 150);
    expect(preview).toBe(chineseText);
  });

  it("hasRealAttachments 应避免将 multipart/alternative 与内联 CID 图片误判为附件", () => {
    // 1. 普通 multipart/alternative（text/plain + text/html）：绝非附件
    expect(
      hasRealAttachments({
        type: "multipart/alternative",
        childNodes: [{ type: "text/plain" }, { type: "text/html" }],
      })
    ).toBe(false);

    // 2. 带 Content-ID 的内联签名 Logo：非附件
    expect(
      hasRealAttachments({
        type: "multipart/related",
        childNodes: [
          { type: "text/html" },
          {
            type: "image/png",
            disposition: "inline",
            id: "<logo@company.com>",
            dispositionParameters: { filename: "logo.png" },
          },
        ],
      })
    ).toBe(false);

    // 3. 真实 PDF 附件：必须为 true
    expect(
      hasRealAttachments({
        type: "multipart/mixed",
        childNodes: [
          {
            type: "multipart/alternative",
            childNodes: [{ type: "text/plain" }, { type: "text/html" }],
          },
          {
            type: "application/pdf",
            disposition: "attachment",
            dispositionParameters: { filename: "contract.pdf" },
          },
        ],
      })
    ).toBe(true);

    // 4. 内含 childNodes 的 message/rfc822 (.eml) 转发邮件附件：必须判定为 true
    expect(
      hasRealAttachments({
        type: "multipart/mixed",
        childNodes: [
          { type: "text/plain" },
          {
            type: "message/rfc822",
            disposition: "attachment",
            childNodes: [{ type: "text/plain" }],
          },
        ],
      })
    ).toBe(true);
  });

  it("parseBodyFromRawOrParts 应能从 bodyParts 或 raw source 中提取文本", () => {
    const bodyPartsMap = new Map<string, Buffer>();
    bodyPartsMap.set("1", Buffer.from("这是来自 bodyParts 1 的纯文本正文内容"));
    expect(parseBodyFromRawOrParts(bodyPartsMap)).toBe("这是来自 bodyParts 1 的纯文本正文内容");

    const rawSource = Buffer.from(
      "From: a@b.com\r\nTo: c@d.com\r\n\r\n这是来自 raw source 的正文内容"
    );
    expect(parseBodyFromRawOrParts(undefined, rawSource)).toBe("这是来自 raw source 的正文内容");
  });

  it("searchEmails 应使用 IMAP TEXT 语义、特殊别名解析、page/limit 分页且不暴露瞬态 seq", async () => {
    const mockConfig: ImapConfig = {
      host: "imap.example.com",
      port: 993,
      secure: true,
      user: "user@example.com",
      pass: "mockpass",
    };

    const service = new ImapService(mockConfig);
    const mockUids = Array.from({ length: 25 }, (_, i) => i + 1);
    let searchedCriteria: any = null;

    const mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([
        { path: "INBOX" },
        { path: "[Gmail]/Trash", specialUse: "\\Trash" },
      ]),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      search: vi.fn().mockImplementation(async (criteria) => {
        searchedCriteria = criteria;
        return mockUids;
      }),
      fetch: vi.fn().mockImplementation(async function* (uids: number[]) {
        for (const uid of uids) {
          yield {
            uid,
            seq: uid,
            envelope: {
              from: [{ name: "Alice", address: "alice@example.com" }],
              subject: `测试邮件 #${uid}`,
              date: new Date("2026-10-08T00:00:00Z"),
            },
            flags: new Set(["\\Seen"]),
            bodyStructure: {
              type: "multipart/alternative",
              childNodes: [{ type: "text/plain" }, { type: "text/html" }],
            },
            source: Buffer.from(`From: a@b.com\r\n\r\n正文摘要内容 #${uid}`),
          };
        }
      }),
    };

    (service as any).createClient = () => mockClient;

    const resultPage1 = await service.searchEmails({
      mailbox: "trash",
      unseenOnly: true,
      flaggedOnly: true,
      query: "项目方案",
      page: 1,
      limit: 10,
    });

    expect(searchedCriteria.seen).toBe(false);
    expect(searchedCriteria.flagged).toBe(true);
    expect(searchedCriteria.or).toEqual([
      { from: "项目方案" },
      { or: [{ subject: "项目方案" }, { body: "项目方案" }] },
    ]);

    expect(resultPage1.total).toBe(25);
    expect(resultPage1.page).toBe(1);
    expect(resultPage1.limit).toBe(10);
    expect(resultPage1.hasMore).toBe(true);
    expect(resultPage1.items).toHaveLength(10);
    expect(resultPage1.items[0].uid).toBe(25);
    expect(resultPage1.items[0].hasAttachments).toBe(false);
    expect((resultPage1.items[0] as any).seq).toBeUndefined();
    expect(resultPage1.items[0].preview).toContain("正文摘要内容 #25");

    const resultPage3 = await service.searchEmails({
      mailbox: "trash",
      page: 3,
      limit: 10,
    });

    expect(resultPage3.page).toBe(3);
    expect(resultPage3.hasMore).toBe(false);
    expect(resultPage3.items).toHaveLength(5);
    expect(resultPage3.items[0].uid).toBe(5);

    await service.close();
  });

  it("searchEmails 带有 hasAttachment 过滤时应精准识别附件并诚实披露窗口探测截断元信息", async () => {
    const mockConfig: ImapConfig = {
      host: "imap.example.com",
      port: 993,
      secure: true,
      user: "test@example.com",
      pass: "secret",
    };

    const service = new ImapService(mockConfig);
    const mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([{ path: "INBOX" }]),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      search: vi.fn().mockResolvedValue([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
      fetch: vi.fn().mockImplementation(async function* (uids: number[]) {
        for (const uid of uids) {
          const hasAtt = uid % 2 === 0;
          yield {
            uid,
            seq: uid,
            envelope: {
              subject: `测试主题 #${uid}`,
              from: [{ name: "Sender", address: "sender@example.com" }],
              date: new Date(),
            },
            flags: new Set(),
            bodyStructure: hasAtt
              ? {
                  type: "multipart/mixed",
                  childNodes: [
                    { type: "text/plain" },
                    {
                      type: "application/pdf",
                      disposition: "attachment",
                      dispositionParameters: { filename: `doc-${uid}.pdf` },
                    },
                  ],
                }
              : {
                  type: "multipart/alternative",
                  childNodes: [{ type: "text/plain" }, { type: "text/html" }],
                },
            source: Buffer.from(`From: s@e.com\r\n\r\n内容 #${uid}`),
          };
        }
      }),
    };

    (service as any).createClient = () => mockClient;

    // 1. 全量覆盖窗口（probeLimit 足够大）
    const res = await service.searchEmails({
      mailbox: "inbox",
      hasAttachment: true,
      page: 1,
      limit: 3,
    });

    expect(res.total).toBe(5);
    expect(res.items).toHaveLength(3);
    expect(res.items[0].uid).toBe(10);
    expect(res.items[1].uid).toBe(8);
    expect(res.items[2].uid).toBe(6);
    expect(res.hasMore).toBe(true);
    expect(res.probeTruncated).toBe(false);
    expect(res.scannedCount).toBe(10);

    // 2. 窗口小于总邮件数时应显式返回 probeTruncated: true
    const limitedRes = await service.searchEmails({
      mailbox: "inbox",
      hasAttachment: true,
      probeLimit: 4,
      page: 1,
      limit: 10,
    });
    expect(limitedRes.probeTruncated).toBe(true);
    expect(limitedRes.scannedCount).toBe(4);
    expect(limitedRes.total).toBe(2); // UID 10 与 8

    await service.close();
  });

  it("searchEmails 在历史删信导致邮件 UID 远大于消息总数时，应通过 { uid: true } 正确拉取邮件且不暴露 seq（针对 Issue #8 防御）", async () => {
    const mockConfig: ImapConfig = {
      host: "imap.example.com",
      port: 993,
      secure: true,
      user: "sparse@example.com",
      pass: "secret",
    };

    const service = new ImapService(mockConfig);
    const sparseUids = [3674, 3675];
    const fetchOptionsList: any[] = [];

    const mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([{ path: "INBOX" }]),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      search: vi.fn().mockResolvedValue(sparseUids),
      fetch: vi.fn().mockImplementation(async function* (uids: number[], _query: any, options: any) {
        fetchOptionsList.push(options);
        for (const uid of uids) {
          yield {
            uid,
            seq: uid === 3675 ? 2 : 1,
            envelope: {
              subject: `历史删信后的最新邮件 #${uid}`,
              from: [{ name: "Boss", address: "boss@example.com" }],
              date: new Date("2026-10-08T12:00:00Z"),
            },
            flags: new Set(["\\Seen"]),
            bodyStructure: { type: "text/plain" },
            source: Buffer.from(`From: b@e.com\r\n\r\n正文 #${uid}`),
          };
        }
      }),
    };

    (service as any).createClient = () => mockClient;

    const res = await service.searchEmails({
      mailbox: "INBOX",
      page: 1,
      limit: 10,
    });

    expect(fetchOptionsList).toHaveLength(1);
    expect(fetchOptionsList[0]).toEqual({ uid: true });

    expect(res.total).toBe(2);
    expect(res.items).toHaveLength(2);
    expect(res.items[0].uid).toBe(3675);
    expect(res.items[1].uid).toBe(3674);
    expect((res.items[0] as any).seq).toBeUndefined();
    expect((res.items[1] as any).seq).toBeUndefined();

    await service.close();
  });
});
