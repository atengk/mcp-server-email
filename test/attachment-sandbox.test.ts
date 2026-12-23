/**
 * 附件受管沙箱存储与外发看门狗单元测试
 *
 * @author Ateng
 * @since 2026-10-08
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cleanupExpiredSandboxFiles,
  getAttachmentSandboxDir,
  sanitizeFileName,
  saveAttachmentToSandbox,
  validateOutboundAttachmentPath,
} from "../src/services/attachment-sandbox.js";

describe("Attachment Sandbox & Guard Service", () => {
  it("应支持从环境变量 MCP_ATTACHMENT_DIR 获取沙箱目录或回退至临时目录", () => {
    const originalEnv = process.env.MCP_ATTACHMENT_DIR;
    try {
      delete process.env.MCP_ATTACHMENT_DIR;
      const defaultDir = getAttachmentSandboxDir();
      expect(defaultDir).toContain("mcp-email-attachments");

      process.env.MCP_ATTACHMENT_DIR = "./custom-sandbox-dir";
      const customDir = getAttachmentSandboxDir();
      expect(customDir).toBe(path.resolve("./custom-sandbox-dir"));
    } finally {
      if (originalEnv) {
        process.env.MCP_ATTACHMENT_DIR = originalEnv;
      } else {
        delete process.env.MCP_ATTACHMENT_DIR;
      }
    }
  });

  it("应正确净化文件名、拦截路径穿越、转义 Windows 保留设备名并截断超长文件名", () => {
    expect(sanitizeFileName("report.pdf")).toBe("report.pdf");
    expect(sanitizeFileName("季度业绩总结_2026.docx")).toBe("季度业绩总结_2026.docx");
    expect(sanitizeFileName("test<bad>:file*?.png")).toBe("test_bad__file__.png");

    // Windows 保留设备名安全转义
    expect(sanitizeFileName("CON.txt")).toBe("_CON.txt");
    expect(sanitizeFileName("nul")).toBe("_nul");
    expect(sanitizeFileName("COM1.log")).toBe("_COM1.log");

    // 超长文件名截断并保留扩展名
    const longName = `${"a".repeat(250)}.pdf`;
    const safeLong = sanitizeFileName(longName);
    expect(safeLong.length).toBeLessThanOrEqual(200);
    expect(safeLong.endsWith(".pdf")).toBe(true);

    // 拦截显式路径穿越与空字节
    expect(() => sanitizeFileName("../../etc/passwd")).toThrow("拒绝处理");
    expect(() => sanitizeFileName("..\\..\\Windows\\system32\\cmd.exe")).toThrow("拒绝处理");
    expect(() => sanitizeFileName("folder/sub/../../../file.txt")).toThrow("拒绝处理");
    expect(() => sanitizeFileName("evil\0.txt")).toThrow("拒绝处理");
  });

  it("应成功将附件保存至沙箱、校验单文件上限并返回物理绝对路径与 file:/// 直达 URI", async () => {
    const testDir = path.join(os.tmpdir(), `test-sandbox-${Date.now()}`);
    try {
      const buffer = Buffer.from("Hello MCP Email Attachment Sandbox!");
      const result = await saveAttachmentToSandbox("test-doc.txt", buffer, {
        customSandboxDir: testDir,
      });

      expect(result.filename).toBe("test-doc.txt");
      expect(result.size).toBe(buffer.length);
      expect(result.filePath).toBe(path.join(await fs.realpath(testDir), "test-doc.txt"));
      expect(result.fileUrl.startsWith("file:///")).toBe(true);

      const readContent = await fs.readFile(result.filePath, "utf-8");
      expect(readContent).toBe("Hello MCP Email Attachment Sandbox!");

      // 超出单文件最大上限应被拦截
      await expect(
        saveAttachmentToSandbox("huge.bin", Buffer.alloc(1024), {
          customSandboxDir: testDir,
          maxBytes: 100,
        })
      ).rejects.toThrow("超过单文件最大下载上限");
    } finally {
      await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("应支持按 accountId / mailbox / uid 三维子目录隔离，杜绝跨账户跨文件夹同名覆写 (ADR-0015)", async () => {
    const testDir = path.join(os.tmpdir(), `test-sandbox-3d-${Date.now()}`);
    try {
      const res1 = await saveAttachmentToSandbox("invoice.pdf", Buffer.from("Work Inbox 100"), {
        customSandboxDir: testDir,
        accountId: "work",
        mailbox: "INBOX",
        uid: 100,
      });
      const res2 = await saveAttachmentToSandbox("invoice.pdf", Buffer.from("Personal Sent 100"), {
        customSandboxDir: testDir,
        accountId: "personal",
        mailbox: "[Gmail]/Sent Mail",
        uid: 100,
      });

      const realRoot = await fs.realpath(testDir);
      expect(res1.filePath).toBe(path.join(realRoot, "work", "INBOX", "100", "invoice.pdf"));
      expect(res2.filePath).not.toBe(res1.filePath);
      expect(res2.filePath).toContain(path.join(realRoot, "personal"));
      expect(res2.filePath.endsWith(path.join("100", "invoice.pdf"))).toBe(true);

      expect(await fs.readFile(res1.filePath, "utf-8")).toBe("Work Inbox 100");
      expect(await fs.readFile(res2.filePath, "utf-8")).toBe("Personal Sent 100");
    } finally {
      await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("应支持按 TTL 自动惰性清理过期沙箱文件并保留未过期文件", async () => {
    const testDir = path.join(os.tmpdir(), `test-sandbox-ttl-${Date.now()}`);
    try {
      const oldRes = await saveAttachmentToSandbox("old.txt", Buffer.from("old"), {
        customSandboxDir: testDir,
        accountId: "default",
        mailbox: "INBOX",
        uid: 1,
        ttlHours: 0,
      });
      const freshRes = await saveAttachmentToSandbox("fresh.txt", Buffer.from("fresh"), {
        customSandboxDir: testDir,
        accountId: "default",
        mailbox: "INBOX",
        uid: 2,
        ttlHours: 0,
      });

      // 将 old.txt 的修改时间回拨至 48 小时前
      const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
      await fs.utimes(oldRes.filePath, twoDaysAgo, twoDaysAgo);

      const removed = await cleanupExpiredSandboxFiles(testDir, 24, true);
      expect(removed).toBe(1);

      await expect(fs.access(oldRes.filePath)).rejects.toThrow();
      expect(await fs.readFile(freshRes.filePath, "utf-8")).toBe("fresh");
    } finally {
      await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("validateOutboundAttachmentPath 应严格拦截敏感凭据、拒绝隐式 cwd 放行并仅放行沙箱或显式授权目录 (ADR-0013)", async () => {
    const tempRoot = path.join(os.tmpdir(), `test-guard-${Date.now()}`);
    const sandboxDir = path.join(tempRoot, "sandbox");
    const allowedDir = path.join(tempRoot, "allowed");
    const secretDir = path.join(tempRoot, "secret");

    try {
      await fs.mkdir(sandboxDir, { recursive: true });
      await fs.mkdir(allowedDir, { recursive: true });
      await fs.mkdir(secretDir, { recursive: true });

      const sandboxFile = path.join(sandboxDir, "report.pdf");
      const allowedFile = path.join(allowedDir, "summary.txt");
      const customAccountsFile = path.join(allowedDir, "my-creds.json");
      const outsideFile = path.join(secretDir, "outside.txt");

      await fs.writeFile(sandboxFile, "sandbox-data");
      await fs.writeFile(allowedFile, "allowed-data");
      await fs.writeFile(customAccountsFile, '{"work":{}}');
      await fs.writeFile(outsideFile, "outside-secret");

      // 1. 拦截敏感系统与密钥文件
      expect(() => validateOutboundAttachmentPath(".env")).toThrow("严禁外发系统关键敏感凭据");
      expect(() => validateOutboundAttachmentPath(".env.production")).toThrow("严禁外发系统关键敏感凭据");
      expect(() => validateOutboundAttachmentPath("id_rsa")).toThrow("严禁外发系统关键敏感凭据");
      expect(() => validateOutboundAttachmentPath("/etc/passwd")).toThrow("严禁外发系统关键敏感凭据");
      expect(() => validateOutboundAttachmentPath("server.key")).toThrow("严禁外发系统关键敏感凭据");
      expect(() => validateOutboundAttachmentPath("accounts.json")).toThrow("严禁外发系统关键敏感凭据");

      // 2. 不再隐式放行当前工作目录 process.cwd()
      expect(() =>
        validateOutboundAttachmentPath("./package.json", { sandboxDir, allowedDirs: [] })
      ).toThrow("超出允许的安全目录边界");

      // 3. 拦截被列为 MCP_ACCOUNTS_FILE 的自定义配置文件（即使位于白名单目录内）
      expect(() =>
        validateOutboundAttachmentPath(customAccountsFile, {
          sandboxDir,
          allowedDirs: [allowedDir],
          blockedFiles: [customAccountsFile],
        })
      ).toThrow("严禁外发系统关键敏感凭据");

      // 4. 放行沙箱内与显式授权目录内的合法文件
      expect(
        validateOutboundAttachmentPath(sandboxFile, { sandboxDir, allowedDirs: [] })
      ).toBe(await fs.realpath(sandboxFile));
      expect(
        validateOutboundAttachmentPath(allowedFile, { sandboxDir, allowedDirs: [allowedDir] })
      ).toBe(await fs.realpath(allowedFile));

      // 5. 拦截通过符号链接逃逸白名单目录（在支持 symlink 权限的环境下验证）
      const symlinkPath = path.join(allowedDir, "sneaky-link.txt");
      let symlinkCreated = false;
      try {
        await fs.symlink(outsideFile, symlinkPath);
        symlinkCreated = true;
      } catch {
        // Windows 非管理员且未开启开发者模式时可能无法创建文件 symlink，跳过创建
      }
      if (symlinkCreated) {
        expect(() =>
          validateOutboundAttachmentPath(symlinkPath, {
            sandboxDir,
            allowedDirs: [allowedDir],
          })
        ).toThrow("超出允许的安全目录边界");
      }
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
});
