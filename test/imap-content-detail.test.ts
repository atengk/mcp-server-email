/**
 * ImapService 邮件正文提纯（默认隐藏原始 html/text）、includeRaw 与三维沙箱附件下载测试
 *
 * @author Ateng
 * @since 2026-10-08
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ImapService } from "../src/services/imap.service.js";
import type { ImapConfig } from "../src/types/index.js";

describe("ImapService Email Detail & Download Attachment", () => {
  const mockConfig: ImapConfig = {
    host: "imap.example.com",
    port: 993,
    secure: true,
    user: "test@example.com",
    pass: "secret",
  };

  it("getEmailDetail 默认应仅返回提纯 Markdown（隐藏未截断原始 html/text），并支持 includeRaw 按需返回", async () => {
    const rawEml = [
      'From: "Sender Name" <sender@example.com>',
      "Reply-To: support@example.com",
      "To: test@example.com",
      "Subject: =?UTF-8?B?5byA5Y+R5LiO5rWL6K+V?= (开发与测试)",
      'Content-Type: multipart/mixed; boundary="boundary-123"',
      "",
      "--boundary-123",
      'Content-Type: text/html; charset="utf-8"',
      "",
      "<h2>重要提醒</h2><p>点击<a href='https://example.com'>链接</a>查看文档。</p>",
      "--boundary-123",
      'Content-Type: application/pdf; name="report.pdf"',
      'Content-Disposition: attachment; filename="report.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("Mock PDF Attachment Data").toString("base64"),
      "--boundary-123--",
    ].join("\r\n");

    const mockLock = { release: vi.fn() };
    const mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([{ path: "INBOX" }, { path: "Drafts" }]),
      getMailboxLock: vi.fn().mockResolvedValue(mockLock),
      download: vi.fn().mockResolvedValue({
        content: Buffer.from(rawEml),
      }),
    };

    const service = new ImapService(mockConfig, { accountId: "work" });
    (service as any).createClient = () => mockClient;

    // 1. 默认模式：落实 ADR-0004，严禁返回冗余原始 html/text
    const detail = await service.getEmailDetail(123, "inbox");

    expect(mockClient.connect).toHaveBeenCalledTimes(1);
    expect(mockClient.getMailboxLock).toHaveBeenCalledWith("INBOX");
    expect(detail.uid).toBe(123);
    expect(detail.replyToAddress).toBe("support@example.com");
    expect(detail.subject).toContain("开发与测试");
    expect(detail.bodyMarkdown).toContain("## 重要提醒");
    expect(detail.bodyMarkdown).toContain("[链接](https://example.com)");
    expect(detail.truncated).toBe(false);
    expect(detail.html).toBeUndefined();
    expect(detail.text).toBeUndefined();

    expect(detail.attachments).toHaveLength(1);
    expect(detail.attachments[0]).toEqual({
      id: "0",
      filename: "report.pdf",
      contentType: "application/pdf",
      size: Buffer.from("Mock PDF Attachment Data").length,
    });
    expect((detail.attachments[0] as any).content).toBeUndefined();
    expect((detail.attachments[0] as any).base64).toBeUndefined();
    expect(mockLock.release).toHaveBeenCalled();

    // 2. 显式开启 includeRaw: true 时返回受 100KB 上限保护的原文，且复用同一 IMAP 连接
    const rawDetail = await service.getEmailDetail(123, "inbox", { includeRaw: true });
    expect(mockClient.connect).toHaveBeenCalledTimes(1); // 确认复用了连接
    expect(rawDetail.html).toContain("<h2>重要提醒</h2>");
    expect(rawDetail.rawTruncated).toBe(false);

    await service.close();
    expect(mockClient.logout).toHaveBeenCalledTimes(1);
  });

  it("downloadAttachment 应按索引或文件名提取附件并保存至三维隔离沙箱 (account/mailbox/uid)", async () => {
    const sandboxDir = path.join(os.tmpdir(), `sandbox-test-${Date.now()}`);
    process.env.MCP_ATTACHMENT_DIR = sandboxDir;

    try {
      const pdfContent = "Mock PDF Binary Content Here!";
      const rawEml = [
        "From: sender@example.com",
        "To: test@example.com",
        "Subject: Attachment Test",
        'Content-Type: multipart/mixed; boundary="b1"',
        "",
        "--b1",
        "Content-Type: text/plain",
        "",
        "Please find attachment.",
        "--b1",
        'Content-Type: text/plain; name="readme.txt"',
        'Content-Disposition: attachment; filename="readme.txt"',
        "",
        pdfContent,
        "--b1--",
      ].join("\r\n");

      const mockLock = { release: vi.fn() };
      const mockClient = {
        connect: vi.fn().mockResolvedValue(undefined),
        logout: vi.fn().mockResolvedValue(undefined),
        list: vi.fn().mockResolvedValue([{ path: "INBOX" }]),
        getMailboxLock: vi.fn().mockResolvedValue(mockLock),
        download: vi.fn().mockResolvedValue({
          content: Buffer.from(rawEml),
        }),
      };

      const service = new ImapService(mockConfig, { accountId: "work" });
      (service as any).createClient = () => mockClient;

      const res = await service.downloadAttachment(50, "readme.txt", "INBOX");
      const realSandboxRoot = await fs.realpath(sandboxDir);
      expect(res.attachmentId).toBe("0");
      expect(res.filename).toBe("readme.txt");
      expect(res.size).toBe(Buffer.byteLength(pdfContent));
      expect(res.filePath).toBe(path.join(realSandboxRoot, "work", "INBOX", "50", "readme.txt"));
      expect(res.fileUrl.startsWith("file:///")).toBe(true);

      const savedData = await fs.readFile(res.filePath, "utf-8");
      expect(savedData).toBe(pdfContent);

      const res2 = await service.downloadAttachment(50, "0", "INBOX");
      expect(res2.filename).toBe("readme.txt");

      await expect(service.downloadAttachment(50, "nonexistent.exe", "INBOX")).rejects.toThrow(
        '未在邮件 (UID: 50) 中找到标识为 "nonexistent.exe" 的附件'
      );

      await service.close();
    } finally {
      delete process.env.MCP_ATTACHMENT_DIR;
      await fs.rm(sandboxDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
