/**
 * 执行策略 (Execution Policy)、收件人护栏、头注入防御、Tool Annotations 与全域凭据脱敏测试
 *
 * @author Ateng
 * @since 2026-12-23
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { AccountManager } from "../src/services/account-manager.js";
import {
  clearRegisteredSecrets,
  formatSafeError,
  redactSecrets,
  registerSecrets,
} from "../src/services/logger.js";
import {
  assertNoHeaderInjection,
  validateOutboundAttachmentsSize,
  validateRecipients,
} from "../src/services/policy-guard.js";
import { SmtpService } from "../src/services/smtp.service.js";
import { registerEmailTools } from "../src/tools/index.js";
import type { AccountProfile } from "../src/types/index.js";

async function createLinkedClientServer(manager: AccountManager) {
  const server = new McpServer({ name: "policy-test-server", version: "2.0.0" });
  registerEmailTools(server, manager);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "policy-test-client", version: "2.0.0" });
  await client.connect(clientTransport);

  return {
    server,
    client,
    close: async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    },
  };
}

describe("Execution Policy, Recipient Guard, Annotations & Redaction", () => {
  afterEach(() => {
    clearRegisteredSecrets();
  });

  const baseAccount: AccountProfile = {
    id: "work",
    email: "me@company.com",
    smtp: {
      host: "smtp.company.com",
      port: 465,
      secure: true,
      user: "me@company.com",
      pass: "SuperSecretSmtpPass999",
    },
    imap: {
      host: "imap.company.com",
      port: 993,
      secure: true,
      user: "me@company.com",
      pass: "SuperSecretImapPass888",
    },
  };

  it("full 模式下应暴露全部 17 个工具并携带准确的 MCP Tool Annotations", async () => {
    const cfg = loadConfig({ MCP_POLICY_MODE: "full" });
    const manager = new AccountManager([baseAccount], "work", cfg);
    const pair = await createLinkedClientServer(manager);

    try {
      const { tools } = await pair.client.listTools();
      expect(tools).toHaveLength(17);

      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get("search_emails")?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("get_thread")?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("send_email")?.annotations?.destructiveHint).toBe(true);
      expect(byName.get("send_email")?.annotations?.openWorldHint).toBe(true);
      expect(byName.get("reply_email")?.annotations?.destructiveHint).toBe(true);
      expect(byName.get("forward_email")?.annotations?.destructiveHint).toBe(true);
      expect(byName.get("send_draft")?.annotations?.destructiveHint).toBe(true);
      expect(byName.get("create_draft")?.annotations?.destructiveHint).toBe(false);
      expect(byName.get("update_draft")?.annotations?.destructiveHint).toBe(false);
    } finally {
      await pair.close();
    }
  });

  it("read_only 模式应从 tools/list 隐藏所有写/发工具，仅保留只读与下载工具", async () => {
    const cfg = loadConfig({ MCP_POLICY_MODE: "read_only" });
    const manager = new AccountManager([baseAccount], "work", cfg);
    const pair = await createLinkedClientServer(manager);

    try {
      const { tools } = await pair.client.listTools();
      const names = tools.map((t) => t.name);

      expect(names).toContain("list_accounts");
      expect(names).toContain("search_emails");
      expect(names).toContain("get_email_detail");
      expect(names).toContain("get_thread");
      expect(names).toContain("download_attachment");

      expect(names).not.toContain("send_email");
      expect(names).not.toContain("reply_email");
      expect(names).not.toContain("forward_email");
      expect(names).not.toContain("send_draft");
      expect(names).not.toContain("create_draft");
      expect(names).not.toContain("update_draft");
      expect(names).not.toContain("mark_email_read");
      expect(names).not.toContain("flag_email");
      expect(names).not.toContain("move_email");
    } finally {
      await pair.close();
    }
  });

  it("draft_only 模式应隐藏全部直发工具但保留草稿与状态流转工具", async () => {
    const cfg = loadConfig({ MCP_POLICY_MODE: "draft_only" });
    const manager = new AccountManager([baseAccount], "work", cfg);
    const pair = await createLinkedClientServer(manager);

    try {
      const { tools } = await pair.client.listTools();
      const names = tools.map((t) => t.name);

      expect(names).toContain("create_draft");
      expect(names).toContain("update_draft");
      expect(names).toContain("move_email");
      expect(names).not.toContain("send_email");
      expect(names).not.toContain("reply_email");
      expect(names).not.toContain("forward_email");
      expect(names).not.toContain("send_draft");
    } finally {
      await pair.close();
    }
  });

  it("多账户模式下支持单账户策略覆写并在执行层按目标账户精准硬拦截", async () => {
    const personalAcc: AccountProfile = { ...baseAccount, id: "personal", policyMode: "full" };
    const corpAcc: AccountProfile = { ...baseAccount, id: "corp", policyMode: "draft_only" };
    const cfg = loadConfig({ MCP_POLICY_MODE: "full" });
    const manager = new AccountManager([personalAcc, corpAcc], "personal", cfg);
    const pair = await createLinkedClientServer(manager);

    try {
      // personal 为 full，故 send_email 在 tools/list 中保持可见
      const { tools } = await pair.client.listTools();
      expect(tools.map((t) => t.name)).toContain("send_email");

      // 对 corp（draft_only）调用 send_email 时必须在执行层被拦截
      const blocked = await pair.client.callTool({
        name: "send_email",
        arguments: {
          account: "corp",
          to: "anyone@example.com",
          subject: "Attempt",
          text: "Should be blocked",
        },
      });
      expect(blocked.isError).toBe(true);
      const errText = (blocked.content as Array<{ text: string }>)[0].text;
      expect(errText).toContain("处于草稿模式 (draft_only)");
    } finally {
      await pair.close();
    }
  });

  it("Recipient Guard、Header Injection 防护与附件总大小上限应全面生效", async () => {
    // 1. 域名白名单（精确与子域名通配）
    expect(
      validateRecipients(
        { to: "Alice <alice@company.com>", cc: "bob@dept.partner.org" },
        { maxRecipients: 10, allowedDomains: ["company.com", ".partner.org"] }
      )
    ).toEqual(["alice@company.com", "bob@dept.partner.org"]);

    expect(() =>
      validateRecipients(
        { to: "hacker@evil.com" },
        { maxRecipients: 10, allowedDomains: ["company.com"] }
      )
    ).toThrow("不在允许的外发域名白名单");

    // 2. 收件人总数上限
    expect(() =>
      validateRecipients(
        { to: ["a@x.com", "b@x.com"], cc: "c@x.com" },
        { maxRecipients: 2, allowedDomains: [] }
      )
    ).toThrow("超出最大允许上限");

    // 3. SMTP 与 MIME 附件头换行注入拦截
    expect(() => assertNoHeaderInjection("subject", "Hi\r\nBcc: spy@evil.com")).toThrow(
      "Header Injection"
    );

    // 3b. 防范引号内伪造尖括号绕过收件人域名白名单攻击
    expect(() =>
      validateRecipients(
        { to: '"<ok@company.com>" <evil@attacker.com>' },
        { maxRecipients: 10, allowedDomains: ["company.com"] }
      )
    ).toThrow("不在允许的外发域名白名单");

    expect(() =>
      validateRecipients(
        { to: "<ok@company.com> <evil@attacker.com>" },
        { maxRecipients: 10, allowedDomains: ["company.com"] }
      )
    ).toThrow("多个尖括号");

    // 4. 内存附件总大小上限
    expect(() =>
      validateOutboundAttachmentsSize(
        [{ filename: "big.bin", content: Buffer.alloc(1024) }],
        512
      )
    ).toThrow("外发附件总大小超出单封最大限制");

    // 5. SmtpService 集成校验（含引号伪造地址与附件 contentType/filename 头注入）
    const smtp = new SmtpService(baseAccount.smtp, {
      allowedRecipientDomains: ["company.com"],
      maxRecipients: 2,
    });
    const sendMailSpy = vi.fn();
    (smtp as any).getTransporter = () => ({ sendMail: sendMailSpy });

    await expect(
      smtp.sendEmail({ to: "ext@other.com", subject: "test", text: "hi" })
    ).rejects.toThrow("白名单");
    await expect(
      smtp.sendEmail({ to: '"<ok@company.com>" <evil@attacker.com>', subject: "test", text: "hi" })
    ).rejects.toThrow("白名单");
    await expect(
      smtp.sendEmail({ to: "a@company.com", subject: "Bad\nHeader", text: "hi" })
    ).rejects.toThrow("Header Injection");
    await expect(
      smtp.sendEmail({
        to: "a@company.com",
        subject: "ok",
        text: "hi",
        attachments: [
          {
            filename: "note.txt",
            content: "hello",
            contentType: "text/plain\r\nX-Injected: evil",
          },
        ],
      })
    ).rejects.toThrow("Header Injection");
    expect(sendMailSpy).not.toHaveBeenCalled();
  });

  it("全局错误脱敏应剥离所有已注册账户密码与 Bearer Token，绝不泄露给 LLM", async () => {
    registerSecrets(["MyTopSecretAuthCode123", "BearerTokXYZ98765"]);

    const safe = formatSafeError(
      new Error("AUTH failed for pass=MyTopSecretAuthCode123 with Authorization: Bearer BearerTokXYZ98765")
    );
    expect(safe).not.toContain("MyTopSecretAuthCode123");
    expect(safe).not.toContain("BearerTokXYZ98765");
    expect(safe).toContain("[REDACTED]");

    expect(redactSecrets("raw MyTopSecretAuthCode123 here")).toBe("raw [REDACTED] here");

    // 验证工具异常出口也会自动脱敏
    const cfg = loadConfig({ MCP_POLICY_MODE: "full" });
    const manager = new AccountManager([baseAccount], "work", cfg);
    registerSecrets([baseAccount.imap!.pass]);
    vi.spyOn(manager, "getImapService").mockReturnValue({
      listMailboxes: vi
        .fn()
        .mockRejectedValue(new Error(`IMAP login failed with ${baseAccount.imap!.pass}`)),
    } as any);

    const pair = await createLinkedClientServer(manager);
    try {
      const res = await pair.client.callTool({ name: "list_mailboxes", arguments: {} });
      expect(res.isError).toBe(true);
      const msg = (res.content as Array<{ text: string }>)[0].text;
      expect(msg).not.toContain(baseAccount.imap!.pass);
      expect(msg).toContain("[REDACTED]");
    } finally {
      await pair.close();
    }
  });
});
