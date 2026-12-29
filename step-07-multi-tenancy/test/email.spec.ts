import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { EmailNotConfigured, emailSender, testOutboxKey, verificationEmail, type EmailConfig } from "../src/email";

// Which email service sends the verification link is configuration. These checks make sure a
// deployed server can never pretend to have sent one: no service means a clear refusal.
const base = (over: Partial<EmailConfig>): EmailConfig => ({ baseUrl: "https://learn-mcp-step-07.example.workers.dev", outbox: env.TENANT_CACHE, ...over });

describe("email sender configuration (src/email.ts)", () => {
  it("refuses when no service is set up, or the name is unknown", () => {
    expect(() => emailSender(base({}))).toThrow(EmailNotConfigured);
    expect(() => emailSender(base({ provider: "none" }))).toThrow(/EMAIL_PROVIDER is not set/);
    expect(() => emailSender(base({ provider: "smtp" }))).toThrow(/unknown EMAIL_PROVIDER/);
  });

  it("never uses the test outbox on a deployed (non-localhost) address", () => {
    expect(() => emailSender(base({ provider: "test" }))).toThrow(/only works on localhost/);
  });

  it("refuses a provider whose binding, key or sender is missing", () => {
    expect(() => emailSender(base({ provider: "cloudflare", from: "noreply@example.test" }))).toThrow(/EMAIL binding/);
    expect(() => emailSender(base({ provider: "brevo", from: "noreply@example.test" }))).toThrow(/BREVO_API_KEY/);
    expect(() => emailSender(base({ provider: "brevo", brevoApiKey: "x" }))).toThrow(/EMAIL_FROM/);
  });

  it("sends through the Cloudflare binding with the configured sender", async () => {
    const sent: unknown[] = [];
    const send = emailSender(base({ provider: "cloudflare", from: "noreply@example.test", binding: { send: async (m) => void sent.push(m) } }));
    await send(verificationEmail("ayesha@example.test", "https://x.example.test/api/auth/verify-email?token=t"));
    expect(sent).toEqual([expect.objectContaining({ from: "noreply@example.test", to: "ayesha@example.test", subject: "Verify your email address for Stockroom" })]);
  });

  it("sends a verification link through Brevo with the configured sender", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 201 }));
    try {
      const message = verificationEmail("ayesha@example.test", "https://x.example.test/api/auth/verify-email?token=t");
      await emailSender(base({ provider: "brevo", from: "noreply@example.test", brevoApiKey: "test-only-key" }))(message);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("https://api.brevo.com/v3/smtp/email");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({ "api-key": "test-only-key", "content-type": "application/json" });
      const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(payload).toMatchObject({
        sender: { email: "noreply@example.test", name: "Stockroom" },
        to: [{ email: "ayesha@example.test" }],
        subject: message.subject,
        textContent: message.text,
      });
      expect(payload).not.toHaveProperty("htmlContent");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("does not reveal Brevo's response body when sending fails", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("sensitive recipient detail", { status: 400 }));
    try {
      const send = emailSender(base({ provider: "brevo", from: "noreply@example.test", brevoApiKey: "test-only-key" }));
      const error = await send(verificationEmail("ayesha@example.test", "https://x.example.test/verify")).then(() => null, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("HTTP 400");
      expect(String(error)).not.toContain("sensitive recipient detail");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("the test outbox works on localhost, and the email holds the link once in text and HTML-escaped", async () => {
    const to = `outbox-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const url = "http://localhost:8787/api/auth/verify-email?token=abc&callbackURL=%2Faccept-invitation";
    await emailSender(base({ baseUrl: "http://localhost:8787", provider: "test" }))(verificationEmail(to, url));
    const stored = JSON.parse((await env.TENANT_CACHE.get(testOutboxKey(to))) ?? "{}") as { text: string; html: string };
    expect(stored.text).toContain(url);
    expect(stored.html).toContain("token=abc&#38;callbackURL");
    expect(stored.html).not.toContain("<script");
  });
});
