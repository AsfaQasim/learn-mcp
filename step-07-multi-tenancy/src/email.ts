/**
 * Sending the few emails the server needs: today only the "verify your email address" link,
 * which an invited user must open before they can accept an invitation (TENANCY.md).
 *
 * Which service sends them is configuration (EMAIL_PROVIDER), not code:
 *   - "cloudflare": Cloudflare Email Sending through a `send_email` binding named EMAIL. Free plan:
 *     only to destination addresses verified in the Cloudflare dashboard; any address on Workers Paid.
 *     The sender (EMAIL_FROM) must be on a domain onboarded to Email Sending.
 *   - "brevo": Brevo's transactional API over HTTPS, with the BREVO_API_KEY secret. EMAIL_FROM must
 *     be a sender verified in Brevo. Reaches any address.
 *   - "test": the Vitest suite's outbox in KV. Allowed only when the server runs on localhost, so a
 *     deployed Worker can never "send" an email that nobody receives.
 *   - "none" (the default): nothing is sent and the request fails with a clear message. An address
 *     is never marked verified without its owner opening the link.
 */

/** One email. Text and HTML carry the same words. */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type SendEmail = (message: EmailMessage) => Promise<void>;

/** The Workers `send_email` binding, as far as this file uses it. */
interface SendEmailBinding {
  send(message: { from: string; to: string; subject: string; text: string; html: string }): Promise<unknown>;
}

/**
 * The optional bindings of an email setup. They are not in the generated Env type, because they
 * exist only once a provider is set up (EMAIL_FROM as a text binding, BREVO_API_KEY as a secret,
 * EMAIL as a send_email binding); src/app.ts reads them through this type.
 */
export interface EmailBindings {
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  BREVO_API_KEY?: string;
  EMAIL?: SendEmailBinding;
}

/**
 * What the sender needs, read from env by src/app.ts and passed in (only app.ts reads a secret).
 * binding and brevoApiKey exist only when that provider is set up.
 */
export interface EmailConfig {
  /** The server's public origin (BETTER_AUTH_URL). */
  baseUrl: string;
  /** EMAIL_PROVIDER: cloudflare, brevo, test or none. */
  provider?: string;
  /** EMAIL_FROM: the verified sender address. */
  from?: string;
  /** The BREVO_API_KEY secret. */
  brevoApiKey?: string;
  /** The EMAIL send_email binding. */
  binding?: SendEmailBinding;
  /** The KV namespace that holds the test outbox (tests only). */
  outbox?: KVNamespace;
}

/** Thrown when no working email service is configured: the caller shows the message as is. */
export class EmailNotConfigured extends Error {
  constructor(detail: string) {
    super(`Email is not set up on this server, so the verification link could not be sent (${detail}).`);
    this.name = "EmailNotConfigured";
  }
}

/** The KV key of the test outbox for one address (tests read it; nothing else does). */
export const testOutboxKey = (to: string) => `test-outbox:${to.trim().toLowerCase()}`;

const isLocal = (baseUrl: string) => {
  const host = new URL(baseUrl).hostname;
  return host === "localhost" || host === "127.0.0.1";
};

export function emailSender(config: EmailConfig): SendEmail {
  const provider = (config.provider ?? "none").trim().toLowerCase();
  const from = config.from?.trim();

  if (provider === "cloudflare") {
    const binding = config.binding;
    if (!binding || !from) throw new EmailNotConfigured("EMAIL_PROVIDER is cloudflare, but the EMAIL binding or EMAIL_FROM is missing");
    return async (m) => {
      await binding.send({ from, to: m.to, subject: m.subject, text: m.text, html: m.html });
    };
  }

  if (provider === "brevo") {
    const key = config.brevoApiKey;
    if (!key || !from) throw new EmailNotConfigured("EMAIL_PROVIDER is brevo, but BREVO_API_KEY or EMAIL_FROM is missing");
    return async (m) => {
      const res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": key, "content-type": "application/json", accept: "application/json" },
        // Brevo accepts one body type per request. The plain text includes the full
        // signed verification URL, so it stays usable in every mail client.
        body: JSON.stringify({ sender: { email: from, name: "Stockroom" }, to: [{ email: m.to }], subject: m.subject, textContent: m.text }),
      });
      // The status only: Brevo's error body can echo the address, which must not reach the logs.
      if (!res.ok) throw new Error(`The email service refused the message (HTTP ${res.status}).`);
    };
  }

  if (provider === "test") {
    if (!isLocal(config.baseUrl)) throw new EmailNotConfigured("the test outbox only works on localhost");
    const outbox = config.outbox;
    if (!outbox) throw new EmailNotConfigured("EMAIL_PROVIDER is test, but no outbox is bound");
    return async (m) => {
      await outbox.put(testOutboxKey(m.to), JSON.stringify(m), { expirationTtl: 600 });
    };
  }

  throw new EmailNotConfigured(provider === "none" ? "EMAIL_PROVIDER is not set" : `unknown EMAIL_PROVIDER "${provider}"`);
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The verification email. The link is Better Auth's own signed, expiring verify-email URL. */
export function verificationEmail(to: string, url: string): EmailMessage {
  const text = [
    "Someone (we hope you) asked to verify this email address on Stockroom, to accept an invitation to a company.",
    "",
    `Open this link to verify it (it expires in one hour): ${url}`,
    "",
    "If this wasn't you, ignore this email: nothing changes until the link is opened.",
  ].join("\n");
  const html = `<p>Someone (we hope you) asked to verify this email address on Stockroom, to accept an invitation to a company.</p>
<p><a href="${escapeHtml(url)}">Verify my email address</a> (the link expires in one hour).</p>
<p>If this wasn't you, ignore this email: nothing changes until the link is opened.</p>`;
  return { to, subject: "Verify your email address for Stockroom", text, html };
}
