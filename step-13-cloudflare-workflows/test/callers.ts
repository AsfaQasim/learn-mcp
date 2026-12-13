import { connect, type Connection, type ConnectOptions } from "./oauth-flow";
import { BASE, workerFetch } from "./mcp";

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

/** Signs a brand-new user up through the real OAuth flow and returns their tokens. */
export async function newCaller(label = "user", name = "Test User"): Promise<Caller> {
  const email = testEmail(label);
  const conn = await connect(flowFetch, BASE, { email, password: TEST_PASSWORD, name }, { mode: "sign-up", clientIp: testIp() });
  return { ...conn, email };
}

/** Signs an existing user in again (a new connection, e.g. to choose another company). */
export async function reconnect(email: string, options: Omit<ConnectOptions, "mode"> = {}): Promise<Connection> {
  return connect(flowFetch, BASE, { email, password: TEST_PASSWORD }, { mode: "sign-in", clientIp: testIp(), ...options });
}
