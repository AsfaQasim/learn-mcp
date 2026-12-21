import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import { promises as dns } from "node:dns";

/**
 * Calling a webhook (step 15): the only place where this server sends a request to an address
 * somebody else chose. Whoever picks the address could try to make the server call an internal
 * one for them (SSRF), or flood a stranger. So, in this order:
 *
 *   checkAddress()  https only, a public DNS name, and every address it resolves to is public.
 *                   Run when the client subscribes AND again before every delivery, because a
 *                   name can point somewhere else later (DNS rebinding).
 *   verify()        the endpoint must repeat a random challenge before anything is sent to it
 *   deliver()       signed (Standard Webhooks), no redirects followed, five seconds at most
 *
 * The caller only ever learns a category such as "timeout", never what the address answered,
 * so this cannot be used to look around inside a network.
 */

export type WebhookError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

/** The two outside calls, in one object so that tests can replace them. */
export const network = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  /** Every IPv4 and IPv6 address of a name. An error means: it has none. */
  resolve: async (host: string): Promise<string[]> => {
    const answers = await Promise.allSettled([dns.resolve4(host), dns.resolve6(host)]);
    return answers.flatMap((a) => (a.status === "fulfilled" ? a.value : []));
  },
};

const TIMEOUT_MS = 5_000;
const URL_MAX = 2_000;

// ------------------------------------------------------------- where it may go

// IANA's special-purpose IPv4 blocks: private, loopback, link-local (cloud metadata lives at
// 169.254.169.254), shared, documentation, benchmarking, multicast and reserved.
const BLOCKED_V4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
];

const v4ToNumber = (ip: string): number => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);

/** True only for an address that is reachable on the public internet. Anything unclear is false. */
export function isPublicAddress(ip: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    if (ip.split(".").some((part) => Number(part) > 255)) return false;
    const n = v4ToNumber(ip);
    return !BLOCKED_V4.some(([base, bits]) => {
      const size = 2 ** (32 - bits);
      return Math.floor(n / size) === Math.floor(v4ToNumber(base) / size);
    });
  }
  // IPv6: only 2000::/3 is public unicast. Inside it, 2001:0000-01ff (Teredo and other special
  // uses), 2001:db8 (documentation) and 2002 (6to4, which can hide a private IPv4) are not.
  const [first = "", second = ""] = ip.toLowerCase().split(":");
  const a = parseInt(first, 16);
  const b = second === "" ? 0 : parseInt(second, 16);
  if (!(a >= 0x2000 && a <= 0x3fff) || Number.isNaN(b)) return false;
  return !(a === 0x2002 || (a === 0x2001 && (b <= 0x01ff || b === 0x0db8)));
}

const PRIVATE_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|arpa|test|invalid|example|onion)$/;

/** The rules a callback URL must meet before any lookup. Returns what is wrong, or null. */
export function urlProblem(raw: string, ownHost: string): string | null {
  if (raw.length > URL_MAX || !URL.canParse(raw)) return "delivery.url is not a valid URL.";
  const url = new URL(raw);
  if (url.protocol !== "https:") return "delivery.url must start with https://.";
  if (url.username || url.password) return "delivery.url must not contain a user name or password.";
  if (url.port !== "") return "delivery.url must use the standard https port.";
  // new URL() already turned tricks such as https://2130706433/ into https://127.0.0.1/.
  const host = url.hostname.replace(/\.$/, "");
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return "delivery.url must use a host name, not an IP address.";
  if (!host.includes(".") || PRIVATE_NAMES.test(host)) return "delivery.url must use a public host name.";
  if (host === ownHost) return "delivery.url must not be this server.";
  return null;
}

/**
 * Looks the name up and checks every address it has. Workers cannot pin the connection to the
 * address that was checked, so a name that changes in the milliseconds between would pass; the
 * Worker runs on Cloudflare's network with global_fetch_strictly_public, where such a request
 * still cannot reach a private network of ours (NOTES.md, Known limits).
 */
async function checkAddress(url: string): Promise<WebhookError | null> {
  const addresses = await network.resolve(new URL(url).hostname).catch(() => []);
  return addresses.length > 0 && addresses.every(isPublicAddress) ? null : "connection_refused";
}

// --------------------------------------------------------------- what is sent

/** The secret the CLIENT chose: whsec_ and the base64 of 24 to 64 random bytes. */
export function secretBytes(secret: string): Buffer | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  const bytes = Buffer.from(match[1]!, "base64");
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

/** A new message ID. One per message and subscription, and the same on every retry of it. */
export const newWebhookId = (kind = "event") => `msg_${kind}_${crypto.randomUUID().replaceAll("-", "")}`;

export interface WebhookMessage {
  url: string;
  /** The current secret first; during a change of secret also the previous one. */
  secrets: string[];
  webhookId: string;
  subscriptionId: string;
  body: string;
}

/** The headers of one attempt. The time is new on every attempt, so a late retry is not refused as old. */
export function signedHeaders(message: WebhookMessage, now = Date.now()): Record<string, string> {
  const timestamp = String(Math.floor(now / 1000));
  const signed = `${message.webhookId}.${timestamp}.${message.body}`;
  const signature = message.secrets
    .map((secret) => `v1,${createHmac("sha256", secretBytes(secret) ?? "").update(signed).digest("base64")}`)
    .join(" ");
  return {
    "content-type": "application/json",
    "webhook-id": message.webhookId,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
    "x-mcp-subscription-id": message.subscriptionId,
  };
}

type Posted = { ok: true; response: Response } | { ok: false; error: WebhookError; status?: number };

async function post(message: WebhookMessage): Promise<Posted> {
  const refused = await checkAddress(message.url);
  if (refused) return { ok: false, error: refused };
  try {
    const response = await network.fetch(message.url, {
      method: "POST",
      headers: signedHeaders(message),
      body: message.body,
      // A redirect could point at an address nobody checked, so it counts as a failure.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status >= 200 && response.status < 300) return { ok: true, response };
    await response.body?.cancel();
    return { ok: false, status: response.status, error: response.status >= 500 ? "http_5xx" : "http_4xx" };
  } catch (error) {
    const text = error instanceof Error ? `${error.name} ${error.message}` : "";
    return { ok: false, error: /timeout|abort/i.test(text) ? "timeout" : /tls|certificate|ssl/i.test(text) ? "tls_error" : "connection_refused" };
  }
}

/** `final`: trying again cannot help (410: "I do not want this one"; 413: too large). */
export type DeliveryResult = { ok: true } | { ok: false; error: WebhookError; final: boolean };

export async function deliver(message: WebhookMessage): Promise<DeliveryResult> {
  const posted = await post(message);
  if (!posted.ok) return { ok: false, error: posted.error, final: posted.status === 410 || posted.status === 413 };
  await posted.response.body?.cancel();
  return { ok: true };
}

/** Reads at most 4 KB of an answer: the endpoint is not trusted to send a short one. */
async function readShort(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 4_096) {
      await reader.cancel();
      return "";
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Does this address WANT our messages? It must repeat a random challenge. Without this, anyone
 * could subscribe a stranger's address and have this server flood it.
 */
export async function verify(target: Pick<WebhookMessage, "url" | "secrets" | "subscriptionId">): Promise<WebhookError | null> {
  const challenge = crypto.randomUUID() + crypto.randomUUID();
  const posted = await post({ ...target, webhookId: newWebhookId("verification"), body: JSON.stringify({ type: "verification", challenge }) });
  if (!posted.ok) return posted.error;
  try {
    const answer: unknown = (JSON.parse(await readShort(posted.response)) as { challenge?: unknown }).challenge;
    const given = Buffer.from(typeof answer === "string" ? answer : "");
    const wanted = Buffer.from(challenge);
    return given.length === wanted.length && timingSafeEqual(given, wanted) ? null : "challenge_failed";
  } catch {
    return "challenge_failed";
  }
}
