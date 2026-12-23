/**
 * 外发附件敏感路径拦截与大小上限看门狗单元测试
 *
 * @author Ateng
 * @since 2026-10-08
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SmtpService } from "../src/services/smtp.service.js";
import type { SmtpConfig } from "../src/types/index.js";

describe("Outbound Attachment Guard", () => {
  const mockConfig: SmtpConfig = {
    host: "smtp.example.com",
    port: 465,
    secure: true,
    user: "test@example.com",
    pass: "secret",
  };

  it("当外发附件包含敏感路径或未授权目录时应拦截，仅允许沙箱或显式授权目录文件", async () => {
    const tempDir = path.join(os.tmpdir(), `smtp-guard-test-${Date.now()}`);
    await fs.mkdir(tempDir, { recursive: true });
    const safeFile = path.join(tempDir, "report.txt");
    await fs.writeFile(safeFile, "quarterly-report");

    try {
      const service = new SmtpService(mockConfig, {
        outboundGuard: {
          sandboxDir: tempDir,
          allowedDirs: [],
        },
      });
      const mockTransporter = {
        sendMail: vi.fn().mockResolvedValue({ messageId: "msg-1", accepted: ["target@example.com"] }),
      };
      (service as any).getTransporter = () => mockTransporter;

      // 1. 尝试外发 .env 文件
      await expect(
        service.sendEmail({
          to: "target@example.com",
          subject: "敏感测试",
          attachments: [{ filename: "env.txt", path: "./.env" }],
        })
      ).rejects.toThrow("严禁外发系统关键敏感凭据");

      // 2. 尝试外发私钥
      await expect(
        service.sendEmail({
          to: "target@example.com",
          subject: "私钥测试",
          attachments: [{ filename: "key.pem", path: "/path/to/server.key" }],
        })
      ).rejects.toThrow("严禁外发系统关键敏感凭据");

      // 3. 未显式授权的工作区文件应被拒绝
      await expect(
        service.sendEmail({
          to: "target@example.com",
          subject: "工作区文件测试",
          attachments: [{ filename: "package.json", path: "./package.json" }],
        })
      ).rejects.toThrow("超出允许的安全目录边界");

      // 4. 沙箱/授权目录内合法文件允许发送
      const result = await service.sendEmail({
        to: "target@example.com",
        subject: "正常文件",
        attachments: [{ filename: "report.txt", path: safeFile }],
      });

      expect(result.messageId).toBe("msg-1");
      expect(mockTransporter.sendMail).toHaveBeenCalled();
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
