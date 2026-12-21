/**
 * Drives the REAL OAuth 2.1 authorization-code flow against this server, the
 * same requests a browser and an MCP client make, with no shortcuts:
 *
 *   1. register a public client (DCR fallback) or use a CIMD client_id URL
 *   2. GET /oauth2/authorize with PKCE (S256) and resource=<base>/mcp
 *   3. sign up or sign in on /sign-in, sending the signed oauth_query back
 *   4. if asked, choose a company on /select-company
 *   5. allow on /consent
 *   6. exchange the code at /oauth2/token with the PKCE verifier
 *
 * Used by the Vitest suite (through the Worker's fetch) and by
 * scripts/oauth-e2e.ts (over real HTTP, local or deployed). Only erasable
 * TypeScript, so Node can run it directly.
 */

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface Account {
  email: string;
  password: string;
  name?: string;
}

export interface ConnectOptions {
  /** Sign up (first time) or sign in. */
  mode: "sign-up" | "sign-in";
  /** When the user belongs to several companies: which one to choose (by ID, else by name). */
  companyId?: string;
  companyName?: string;
  /** Step 16: what to ask for, space separated. Everything, unless a test wants less. */
  scope?: string;
  /** Reuse an already registered client. */
  clientId?: string;
  /**
   * Sent as cf-connecting-ip, so each simulated browser has its own address for
   * the per-IP rate limiter in tests. Over real HTTP to Cloudflare the edge
   * replaces this header with the true client address, so it changes nothing there.
   */
  clientIp?: string;
}

export interface Connection {
  accessToken: string;
  refreshToken?: string;
  clientId: string;
  /** The session cookie of the browser part of the flow. */
  cookie: string;
  /** The pages the browser was sent to, in order (for evidence). */
  pages: string[];
}

// Never fetched: the flow stops when the server redirects here with the code.
export const REDIRECT_URI = "https://client.example.test/oauth/callback";

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

/** A tiny cookie jar: keeps name=value pairs from Set-Cookie headers. */
class Jar {
  private cookies = new Map<string, string>();
  take(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function signedQuery(pageUrl: string): string {
  const params = new URL(pageUrl, "http://x").searchParams;
  const names = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) signed.append(k, v);
  return signed.toString();
}

export async function registerClient(
  fetchFn: FetchFn,
  base: string,
  name = "Test MCP client",
  ip?: string,
): Promise<string> {
  const res = await fetchFn(`${base}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(ip ? { "cf-connecting-ip": ip } : {}) },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const body = (await res.json()) as { client_id?: string };
  if (!res.ok || !body.client_id) throw new Error(`register failed: ${res.status} ${JSON.stringify(body)}`);
  return body.client_id;
}

export async function connect(fetchFn: FetchFn, base: string, account: Account, options: ConnectOptions): Promise<Connection> {
  const jar = new Jar();
  const pages: string[] = [];
  const ipHeader: Record<string, string> = options.clientIp ? { "cf-connecting-ip": options.clientIp } : {};
  const clientId = options.clientId ?? (await registerClient(fetchFn, base, undefined, options.clientIp));
  const { verifier, challenge } = await pkcePair();
  const state = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const resource = `${base}/mcp`;

  // 2. authorize: no session yet, so the server redirects to /sign-in.
  const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: options.scope ?? "openid profile email offline_access stockroom:read stockroom:write stockroom:admin",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  })) authorize.searchParams.set(k, v);
  // A browser navigation gets a 302; other callers get the same target as JSON
  // ({ redirect: true, url }). Either way it must point at the sign-in page.
  const first = await fetchFn(authorize.href, {
    redirect: "manual",
    headers: { accept: "text/html", "sec-fetch-mode": "navigate", ...ipHeader },
  });
  let next = first.headers.get("location");
  if (!next && first.status === 200) next = ((await first.json()) as { url?: string }).url ?? null;
  if (!next) throw new Error(`authorize did not redirect: ${first.status}`);

  // Each page POSTs JSON with the signed query, like the browser script does.
  const post = async (path: string, body: Record<string, unknown>, pageUrl: string) => {
    const res = await fetchFn(`${base}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        origin: base,
        ...ipHeader,
        ...(jar.header() ? { cookie: jar.header() } : {}),
      },
      body: JSON.stringify({ ...body, oauth_query: signedQuery(pageUrl) }),
    });
    jar.take(res);
    const data = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
    if (!res.ok) throw new Error(`${path} failed: ${res.status} ${JSON.stringify(data)}`);
    return data;
  };

  for (let step = 0; step < 6; step++) {
    const pageUrl = new URL(next, base);
    pages.push(pageUrl.pathname);
    if (pageUrl.origin + pageUrl.pathname === REDIRECT_URI) break;

    if (pageUrl.pathname === "/sign-in") {
      const data =
        options.mode === "sign-up"
          ? await post("/sign-up/email", { email: account.email, password: account.password, name: account.name ?? "Test User" }, pageUrl.href)
          : await post("/sign-in/email", { email: account.email, password: account.password }, pageUrl.href);
      next = data.url ?? null;
    } else if (pageUrl.pathname === "/select-company") {
      const listRes = await fetchFn(`${base}/api/auth/organization/list`, { headers: { cookie: jar.header(), origin: base, ...ipHeader } });
      const orgs = (await listRes.json()) as { id: string; name: string }[];
      const chosen =
        orgs.find((o) => o.id === options.companyId) ?? orgs.find((o) => o.name === options.companyName) ?? orgs[0];
      await post("/organization/set-active", { organizationId: chosen.id }, pageUrl.href);
      next = (await post("/oauth2/continue", { postLogin: true }, pageUrl.href)).url ?? null;
    } else if (pageUrl.pathname === "/consent") {
      next = (await post("/oauth2/consent", { accept: true }, pageUrl.href)).url ?? null;
    } else {
      throw new Error(`unexpected page in the flow: ${pageUrl.pathname}`);
    }
    if (!next) throw new Error(`no redirect after ${pageUrl.pathname}`);
  }

  const callback = new URL(next!, base);
  if (callback.origin + callback.pathname !== REDIRECT_URI) throw new Error(`flow ended at ${callback.href}`);
  if (callback.searchParams.get("state") !== state) throw new Error("state mismatch");
  const code = callback.searchParams.get("code");
  if (!code) throw new Error(`no code: ${callback.search}`);

  // 6. token exchange, proving possession of the PKCE verifier.
  const tokenRes = await fetchFn(`${base}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...ipHeader },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  const tokens = (await tokenRes.json()) as { access_token?: string; refresh_token?: string };
  if (!tokenRes.ok || !tokens.access_token) throw new Error(`token failed: ${tokenRes.status} ${JSON.stringify(tokens)}`);

  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, clientId, cookie: jar.header(), pages };
}

/** Reads a JWT's payload WITHOUT verifying it: for test assertions only, never for auth. */
export function peekClaims(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1] ?? "";
  const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(json) as Record<string, unknown>;
}
