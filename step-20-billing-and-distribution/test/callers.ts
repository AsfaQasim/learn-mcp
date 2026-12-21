import { env } from "cloudflare:workers";
import { testOutboxKey } from "../src/email";
import { connect, type Connection, type ConnectOptions } from "./oauth-flow";
import { BASE, workerFetch } from "./mcp";
import { givePlan, orgOf } from "./pg";

/** The Worker's fetch in the shape the OAuth helper expects. */
export const flowFetch = (input: string, init?: RequestInit) => workerFetch(new Request(input, init));

let counter = 0;

/** A unique synthetic email for one test user. */
export function testEmail(label = "user"): string {
  counter += 1;
  return `${label}-${Date.now().toString(36)}-${counter}-${crypto.randomUUID().slice(0, 8)}@example.test`;
}

export const TEST_PASSWORD = "correct-horse-battery-staple-42";

/** A random documentation-range address (RFC 5737), one per simulated browser. */
export function testIp(): string {
  const b = crypto.getRandomValues(new Uint8Array(2));
  return `198.51.${b[0]}.${b[1] % 254 + 1}`;
}

export interface Caller extends Connection {
  email: string;
}

/** Signs a brand-new user up through the real OAuth flow and returns their tokens. Their company gets this plan. */
export async function newCaller(label = "user", name = "Test User", plan: "free" | "pro" | "team" = "team"): Promise<Caller> {
  const email = testEmail(label);
  const conn = await connect(flowFetch, BASE, { email, password: TEST_PASSWORD, name }, { mode: "sign-up", clientIp: testIp() });
  if (plan !== "free") await givePlan(orgOf(conn), plan);
  return { ...conn, email };
}

/** Signs an existing user in again (a new connection, e.g. to choose another company). */
export async function reconnect(email: string, options: Omit<ConnectOptions, "mode"> = {}): Promise<Connection> {
  return connect(flowFetch, BASE, { email, password: TEST_PASSWORD }, { mode: "sign-in", clientIp: testIp(), ...options });
}

/**
 * Verifies a user's email the only way the server allows: asks for the verification email
 * (signed in, as the browser page does), reads it from the test outbox (EMAIL_PROVIDER "test",
 * localhost only), and opens the link in it. Returns the link, so a test can try it again.
 */
export async function verifyEmail(who: { email: string; cookie: string }): Promise<string> {
  const sent = await flowFetch(`${BASE}/api/auth/send-verification-email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: who.cookie, "cf-connecting-ip": testIp() },
    body: JSON.stringify({ email: who.email, callbackURL: "/accept-invitation" }),
  });
  if (sent.status !== 200) throw new Error(`send-verification-email answered ${sent.status}: ${await sent.text()}`);
  const link = await outboxLink(who.email);
  const opened = await flowFetch(link, { redirect: "manual", headers: { "cf-connecting-ip": testIp() } });
  if (opened.status !== 302) throw new Error(`the verification link answered ${opened.status}`);
  return link;
}

/** The link in the last email sent to this address (test outbox). */
export async function outboxLink(email: string): Promise<string> {
  const raw = await env.TENANT_CACHE.get(testOutboxKey(email));
  if (!raw) throw new Error(`no email was sent to ${email}`);
  const { text } = JSON.parse(raw) as { text: string };
  const link = text.match(/https?:\/\/\S+/)?.[0];
  if (!link) throw new Error("the email has no link");
  return link;
}
