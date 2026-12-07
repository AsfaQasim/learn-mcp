import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { ensurePersonalCompany } from "../src/auth";
import { assertSafeMetadataUrl, createCimdFetch } from "../src/cimd-fetch";
import worker from "../src/index";
import { flowFetch, newCaller, reconnect, testIp, type Caller } from "./callers";
import { asCaller, BASE, callTool, listen, readResource, rpc, textOf, workerFetch, type Fetcher } from "./mcp";
import { connect, peekClaims, REDIRECT_URI } from "./oauth-flow";

/**
 * Authentication, authorization and tenant isolation, through the real Worker.
 * Every caller here signs up through the REAL OAuth flow (test/oauth-flow.ts):
 * client registration, authorize with PKCE, sign-in page, consent, token.
 * Tokens that a real flow cannot produce (expired, wrong audience) are signed
 * with the server's own key, so only the property under test is wrong.
 */

const RESOURCE = `${BASE}/mcp`;
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};
const ISSUER = `${BASE}/api/auth`;

/** A second app instance on the same D1, for server-only Better Auth APIs (signing test tokens, adding members). */
const testApp = createApp(env);

const rawMcp = (headers: Record<string, string> = {}, path = "/mcp") =>
  workerFetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: {
        host: "localhost:8787",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: ENVELOPE },
      }),
    }),
  );

const claimsOf = (c: { accessToken: string }) => peekClaims(c.accessToken) as { sub: string; org_id: string; azp: string };
const scopeOf = (c: { accessToken: string }) => `org:${claimsOf(c).org_id}:user:${claimsOf(c).sub}`;

async function signTestToken(payload: Record<string, unknown>): Promise<string> {
  const { token } = await testApp.auth.api.signJWT({ body: { payload } });
  return token;
}

async function create(caller: { accessToken: string }, account: string, text = `Note for ${account}`) {
  const reply = await callTool(1, "create_note", { account, text }, asCaller(caller.accessToken));
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  return reply.result?.structuredContent as { id: string; account: string };
}

/** Adds an existing user to a company with Better Auth's server API (what an admin's invite results in). */
async function addMember(userId: string, organizationId: string, role: "member" | "admin" = "member") {
  await testApp.auth.api.addMember({ body: { userId, organizationId, role } });
}

async function orgName(orgId: string) {
  const row = await env.AUTH_DB.prepare('SELECT "name" FROM "organization" WHERE "id" = ?1').bind(orgId).first<{ name: string }>();
  return row?.name;
}

async function memberRow(orgId: string, userId: string) {
  return env.AUTH_DB.prepare('SELECT "id", "role" FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2')
    .bind(orgId, userId)
    .first<{ id: string; role: string }>();
}

/** An admin's browser call to Better Auth's organization API, with their session cookie. */
async function orgApi(caller: Caller | { cookie: string }, path: string, body: Record<string, unknown>) {
  return flowFetch(`${BASE}/api/auth/organization${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: caller.cookie, "cf-connecting-ip": testIp() },
    body: JSON.stringify(body),
  });
}

describe("1-3. discovery and the 401 challenge", () => {
  it("1. an anonymous MCP request gets 401 with a WWW-Authenticate header pointing at the resource metadata", async () => {
    const res = await rawMcp();
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("2. the protected-resource metadata names this /mcp resource and its authorization server", async () => {
    const res = await workerFetch(new Request(`${BASE}/.well-known/oauth-protected-resource/mcp`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resource: string; authorization_servers: string[]; bearer_methods_supported: string[] };
    expect(body.resource).toBe(RESOURCE);
    expect(body.authorization_servers).toEqual([ISSUER]);
    expect(body.bearer_methods_supported).toEqual(["header"]);
  });

  it("3. the authorization-server metadata advertises PKCE S256, CIMD and the DCR fallback", async () => {
    const res = await workerFetch(new Request(`${BASE}/.well-known/oauth-authorization-server/api/auth`));
    expect(res.status).toBe(200);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta.issuer).toBe(ISSUER);
    expect(meta.authorization_endpoint).toBe(`${ISSUER}/oauth2/authorize`);
    expect(meta.token_endpoint).toBe(`${ISSUER}/oauth2/token`);
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
    const oidc = await workerFetch(new Request(`${ISSUER}/.well-known/openid-configuration`));
    expect(oidc.status).toBe(200);
  });
});

describe("4-7. token validation", () => {
  it("4. an invalid token is rejected with 401 invalid_token", async () => {
    const res = await rawMcp({ authorization: "Bearer not.a.jwt" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("4a. no HTTP route can mint a token: session-JWT and signing endpoints are not exposed", async () => {
    const caller = await newCaller("mint");
    const headers = { "content-type": "application/json", origin: BASE, cookie: caller.cookie, "cf-connecting-ip": testIp() };
    const token = await flowFetch(`${ISSUER}/token`, { headers });
    expect(token.status).toBe(404);
    for (const path of ["/sign-jwt", "/signJWT", "/verify-jwt"]) {
      const res = await flowFetch(`${ISSUER}${path}`, { method: "POST", headers, body: JSON.stringify({ payload: { sub: "x" } }) });
      expect(res.status, path).toBe(404);
    }
  });

  it("4c. an admin cannot delete their company", async () => {
    const caller = await newCaller("nodelete");
    const res = await orgApi(caller, "/delete", { organizationId: claimsOf(caller).org_id });
    expect(res.ok).toBe(false);
    expect(await orgName(claimsOf(caller).org_id)).toBeTruthy();
  });

  it("4b. a well-formed token signed by some other key is rejected", async () => {
    const header = btoa(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "attacker" })).replace(/=+$/, "");
    const body = btoa(JSON.stringify({ sub: "x", aud: RESOURCE, iss: ISSUER, azp: "c", org_id: "o", exp: 9999999999 })).replace(/=+$/, "");
    const res = await rawMcp({ authorization: `Bearer ${header}.${body}.c2lnbmF0dXJl` });
    expect(res.status).toBe(401);
  });

  it("5-6. an expired token and a wrong-audience token are rejected, while the same token made correctly is accepted", async () => {
    const caller = await newCaller("tokens");
    const { sub, org_id, azp } = claimsOf(caller);
    const now = Math.floor(Date.now() / 1000);
    const base = { sub, org_id, azp, iss: ISSUER, iat: now - 30 };

    const control = await signTestToken({ ...base, aud: RESOURCE, exp: now + 300 });
    const expired = await signTestToken({ ...base, aud: RESOURCE, iat: now - 7200, exp: now - 3600 });
    const wrongAud = await signTestToken({ ...base, aud: "https://another-server.example.com/mcp", exp: now + 300 });

    // Make sure the signer kept the claims under test (it must not have reset them).
    expect(peekClaims(expired).exp).toBe(now - 3600);
    expect(peekClaims(wrongAud).aud).toBe("https://another-server.example.com/mcp");

    expect((await rawMcp({ authorization: `Bearer ${control}` })).status).toBe(200);
    expect((await rawMcp({ authorization: `Bearer ${expired}` })).status).toBe(401);
    expect((await rawMcp({ authorization: `Bearer ${wrongAud}` })).status).toBe(401);
  });

  it("7. a token from the real flow is audience-bound to /mcp and carries the user, client and chosen company", async () => {
    const caller = await newCaller("valid");
    const claims = peekClaims(caller.accessToken);
    // The audience includes this /mcp resource (Better Auth also adds its userinfo endpoint for openid).
    expect([claims.aud].flat()).toContain(RESOURCE);
    expect(claims.iss).toBe(ISSUER);
    expect(claims.azp).toBe(caller.clientId);
    expect(typeof claims.org_id).toBe("string");
    expect(caller.pages).toEqual(["/sign-in", "/consent", "/oauth/callback"]);

    const tools = await rpc(1, "tools/list", {}, asCaller(caller.accessToken));
    expect(tools.result?.tools?.map((t) => t.name)).toContain("create_note");
  });

  it("7b. a token without a company claim is refused with 401, so the client signs in again", async () => {
    const caller = await newCaller("noorg");
    const { sub, azp } = claimsOf(caller);
    const now = Math.floor(Date.now() / 1000);
    const token = await signTestToken({ sub, azp, iss: ISSUER, aud: RESOURCE, iat: now, exp: now + 300 });
    const res = await rawMcp({ authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});

describe("8-9. personal company on first sign-in", () => {
  it("8. the first sign-up creates exactly one personal company, with the user as its admin", async () => {
    const caller = await newCaller("first");
    const { sub, org_id } = claimsOf(caller);
    const rows = await env.AUTH_DB.prepare(
      'SELECT m."role", o."slug" FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ?1',
    )
      .bind(sub)
      .all<{ role: string; slug: string }>();
    expect(rows.results).toEqual([{ role: "admin", slug: `personal-${sub.toLowerCase()}` }]);
    expect((await memberRow(org_id, sub))?.role).toBe("admin");
  });

  it("9. signing in again, and concurrent provisioning, never create a second company", async () => {
    const caller = await newCaller("again");
    const { sub, org_id } = claimsOf(caller);
    const again = await reconnect(caller.email);
    expect(claimsOf(again).org_id).toBe(org_id);

    // Five concurrent provisioning calls for the same user (as if five first
    // sign-ins raced): still one company, one membership.
    const adapter = (await testApp.auth.$context).adapter as unknown as Parameters<typeof ensurePersonalCompany>[0];
    const ids = await Promise.all(Array.from({ length: 5 }, () => ensurePersonalCompany(adapter, { id: sub })));
    expect(new Set(ids)).toEqual(new Set([org_id]));
    const count = await env.AUTH_DB.prepare('SELECT COUNT(*) AS n FROM "member" WHERE "userId" = ?1').bind(sub).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });
});

describe("10-15, 19-20. every note belongs to one user in one company", () => {
  it("10-13. users create and read their own notes, and cannot read or delete another user's note by its exact ID", async () => {
    const alice = await newCaller("alice");
    const bob = await newCaller("bob");
    expect(claimsOf(alice).org_id).not.toBe(claimsOf(bob).org_id);

    const note = await create(alice, "Karachi Foods", "Alice's private note");
    const own = await callTool(2, "get_note", { id: note.id }, asCaller(alice.accessToken));
    expect(own.result?.structuredContent).toMatchObject({ id: note.id, text: "Alice's private note" });

    const peek = await callTool(3, "get_note", { id: note.id }, asCaller(bob.accessToken));
    expect(peek.result?.isError).toBe(true);
    expect(textOf(peek)).toContain(`No note has the ID ${note.id}`);
    expect(JSON.stringify(peek)).not.toContain("Alice's private note");

    const del = await callTool(4, "delete_note", { id: note.id }, asCaller(bob.accessToken));
    expect(del.result?.isError).toBe(true);
    expect(textOf(del)).toContain("nothing was deleted");
    // Still there for Alice.
    const after = await callTool(5, "get_note", { id: note.id }, asCaller(alice.accessToken));
    expect(after.result?.structuredContent).toMatchObject({ id: note.id });

    const bobList = await callTool(6, "list_notes", {}, asCaller(bob.accessToken));
    expect(bobList.result?.structuredContent).toEqual({ notes: [], nextCursor: null });
  });

  it("14. people in the same company still see only their own notes", async () => {
    const admin = await newCaller("admin");
    const member = await newCaller("member");
    const orgA = claimsOf(admin).org_id;
    await addMember(claimsOf(member).sub, orgA);

    // The member now belongs to two companies, so the flow asks which one.
    const inA = await reconnect(member.email, { companyId: orgA });
    expect(inA.pages).toContain("/select-company");
    expect(claimsOf(inA).org_id).toBe(orgA);

    const adminNote = await create(admin, "Shared Customer", "Admin's note");
    const memberNote = await create(inA, "Shared Customer", "Member's note");

    const memberIds = ((await callTool(1, "list_notes", {}, asCaller(inA.accessToken))).result?.structuredContent as { notes: { id: string }[] }).notes.map((n) => n.id);
    const adminIds = ((await callTool(2, "list_notes", {}, asCaller(admin.accessToken))).result?.structuredContent as { notes: { id: string }[] }).notes.map((n) => n.id);
    expect(memberIds).toEqual([memberNote.id]);
    expect(adminIds).toEqual([adminNote.id]);
    expect((await callTool(3, "get_note", { id: adminNote.id }, asCaller(inA.accessToken))).result?.isError).toBe(true);
  });

  it("15. resources/list and resources/read follow the same rules: a guessed note:// URI is not found", async () => {
    const alice = await newCaller("ralice");
    const bob = await newCaller("rbob");
    const note = await create(alice, "Resource Owner", "Only Alice may read this");

    const bobList = await rpc(1, "resources/list", {}, asCaller(bob.accessToken));
    expect(bobList.result?.resources).toEqual([]);
    const aliceList = await rpc(2, "resources/list", {}, asCaller(alice.accessToken));
    expect(aliceList.result?.resources?.map((r) => r.uri)).toEqual([`note://${note.id}`]);

    const guessed = await readResource(3, `note://${note.id}`, asCaller(bob.accessToken));
    expect(guessed.error?.code).toBe(-32602);
    expect(JSON.stringify(guessed)).not.toContain("Only Alice may read this");
    const read = await readResource(4, `note://${note.id}`, asCaller(alice.accessToken));
    expect(read.result?.contents?.[0]?.text).toBe("Only Alice may read this");
  });

  it("19. identity values sent by the caller (arguments, headers, query) are ignored", async () => {
    const alice = await newCaller("spoof-a");
    const bob = await newCaller("spoof-b");
    const bobClaims = claimsOf(bob);

    // Extra arguments naming Bob are not part of the schema and change nothing.
    const reply = await callTool(
      1,
      "create_note",
      { account: "Spoof Test", text: "Who owns me?", userId: bobClaims.sub, orgId: bobClaims.org_id },
      (request) => {
        const r = new Request(request);
        r.headers.set("x-user-id", bobClaims.sub);
        r.headers.set("x-org-id", bobClaims.org_id);
        return asCaller(alice.accessToken)(new Request(`${BASE}/mcp?orgId=${bobClaims.org_id}&userId=${bobClaims.sub}`, r));
      },
    );
    const id = (reply.result?.structuredContent as { id: string } | undefined)?.id;
    if (id) {
      // Saved, but under Alice's own key, never Bob's.
      expect(await env.NOTES.get(`${scopeOf(alice)}:note:${id}`)).not.toBeNull();
      expect(await env.NOTES.get(`${scopeOf(bob)}:note:${id}`)).toBeNull();
    } else {
      // Or refused outright: either way nothing reaches Bob.
      expect(reply.result?.isError ?? reply.error).toBeTruthy();
    }
    expect((await env.NOTES.list({ prefix: `${scopeOf(bob)}:` })).keys).toEqual([]);
  });

  it("20. a pagination cursor cannot cross from one user to another", async () => {
    const alice = await newCaller("page-a");
    const bob = await newCaller("page-b");
    for (let i = 0; i < 3; i++) await create(alice, `Account ${i}`);
    const page = await callTool(1, "list_notes", { limit: 1 }, asCaller(alice.accessToken));
    const cursor = (page.result?.structuredContent as { nextCursor: string }).nextCursor;
    expect(cursor).toBeTruthy();

    const stolen = await callTool(2, "list_notes", { limit: 1, cursor }, asCaller(bob.accessToken));
    expect(stolen.result?.isError).toBe(true);
    expect(textOf(stolen)).toContain("cursor is not valid");
    // Alice can still use her own cursor.
    const next = await callTool(3, "list_notes", { limit: 1, cursor }, asCaller(alice.accessToken));
    expect((next.result?.structuredContent as { notes: unknown[] }).notes).toHaveLength(1);

    const resStolen = await rpc(4, "resources/list", { cursor }, asCaller(bob.accessToken));
    expect(resStolen.error?.code).toBe(-32602);
  });
});

describe("16-18. roles: list_company_members is for admins only", () => {
  it("16-17. a member is refused with a 403-style error; an admin sees only their own company", async () => {
    const admin = await newCaller("boss", "Ayesha Admin");
    const member = await newCaller("staff", "Bilal Member");
    const outsider = await newCaller("outsider", "Omar Outsider");
    const orgA = claimsOf(admin).org_id;
    await addMember(claimsOf(member).sub, orgA);
    const memberInA = await reconnect(member.email, { companyId: orgA });

    const refused = await callTool(1, "list_company_members", {}, asCaller(memberInA.accessToken));
    expect(refused.result?.isError).toBe(true);
    expect(textOf(refused)).toContain("Forbidden (403)");
    expect(JSON.stringify(refused)).not.toContain("Ayesha");

    // An orgId argument naming another company is not part of the schema: the
    // result is still the caller's own company.
    const listed = await callTool(2, "list_company_members", { orgId: claimsOf(outsider).org_id }, asCaller(admin.accessToken));
    expect(listed.result?.isError, textOf(listed)).toBeFalsy();
    const list = listed.result?.structuredContent as { members: { name: string; role: string; isYou: boolean }[]; total: number };
    expect(list.total).toBe(2);
    expect(list.members.map((m) => [m.name, m.role, m.isYou]).sort()).toEqual([
      ["Ayesha Admin", "admin", true],
      ["Bilal Member", "member", false],
    ]);
    expect(JSON.stringify(list)).not.toContain("Omar");
    expect(JSON.stringify(list)).not.toMatch(/@example\.test/);
  });

  it("18. promotion, demotion and removal take effect on the next request with the SAME token", async () => {
    const admin = await newCaller("lead");
    const member = await newCaller("crew");
    const orgA = claimsOf(admin).org_id;
    const memberId = claimsOf(member).sub;
    await addMember(memberId, orgA);
    const conn = await reconnect(member.email, { companyId: orgA });
    const asMember: Fetcher = asCaller(conn.accessToken);
    const row = (await memberRow(orgA, memberId))!;

    // The member cannot promote themselves (role escalation).
    const escalate = await orgApi(conn, "/update-member-role", { memberId: row.id, role: "admin", organizationId: orgA });
    expect(escalate.ok).toBe(false);
    expect((await memberRow(orgA, memberId))?.role).toBe("member");
    expect((await callTool(1, "list_company_members", {}, asMember)).result?.isError).toBe(true);

    // The admin promotes them: the member's existing token now works for the admin tool.
    const promote = await orgApi(admin, "/update-member-role", { memberId: row.id, role: "admin", organizationId: orgA });
    expect(promote.ok, await promote.clone().text()).toBe(true);
    expect((await callTool(2, "list_company_members", {}, asMember)).result?.isError).toBeFalsy();

    // Demoted again: refused again.
    await orgApi(admin, "/update-member-role", { memberId: row.id, role: "member", organizationId: orgA });
    expect((await callTool(3, "list_company_members", {}, asMember)).result?.isError).toBe(true);

    // Removed from the company: every request with that token is now refused with 403.
    const remove = await orgApi(admin, "/remove-member", { memberIdOrEmail: row.id, organizationId: orgA });
    expect(remove.ok, await remove.clone().text()).toBe(true);
    const res = await asMember(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { host: "localhost:8787", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: { _meta: ENVELOPE } }),
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("not a member");
  });

  it("a user cannot make a company they don't belong to the active one for a connection", async () => {
    const alice = await newCaller("sa");
    const bob = await newCaller("sb");
    const res = await orgApi(alice, "/set-active", { organizationId: claimsOf(bob).org_id });
    expect(res.ok).toBe(false);
  });
});

describe("21. secrets never appear in errors or logs", () => {
  it("errors and logs carry no secret, token, password or session cookie", async () => {
    const logs: string[] = [];
    const capture = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
    const spies = [vi.spyOn(console, "log").mockImplementation(capture), vi.spyOn(console, "error").mockImplementation(capture), vi.spyOn(console, "warn").mockImplementation(capture)];
    try {
      const caller = await newCaller("logs");
      const bodies = [
        await (await rawMcp()).text(),
        await (await rawMcp({ authorization: `Bearer ${caller.accessToken}x` })).text(),
        textOf(await callTool(1, "get_note", { id: "note_8000000000000_abcdefabcdef" }, asCaller(caller.accessToken))),
        await (await flowFetch(`${BASE}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: BASE, "cf-connecting-ip": testIp() }, body: JSON.stringify({ email: caller.email, password: "wrong-password-123" }) })).text(),
      ];
      const sessionValue = caller.cookie.split(";")[0]?.split("=")[1] ?? "";
      for (const text of [...bodies, ...logs]) {
        expect(text).not.toContain(env.BETTER_AUTH_SECRET);
        expect(text).not.toContain(caller.accessToken);
        expect(text).not.toContain("correct-horse-battery-staple");
        if (sessionValue) expect(text).not.toContain(sessionValue);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("22. notes tools, resources and the prompt still work behind sign-in", () => {
  it("runs the step 3 features end to end for a signed-in user", async () => {
    const caller = await newCaller("regress");
    const as = asCaller(caller.accessToken);
    const note = await create(caller, "Lahore Traders", "Wants a price list on Friday");
    expect((await callTool(1, "list_notes", {}, as)).result?.structuredContent).toMatchObject({ notes: [{ id: note.id }] });
    expect((await readResource(2, `note://${note.id}`, as)).result?.contents?.[0]?.text).toBe("Wants a price list on Friday");
    const prompt = await rpc(3, "prompts/get", { name: "summarize_notes" }, as);
    expect(prompt.result?.messages?.[0]?.content.text).toContain("list_notes");
    expect((await callTool(4, "delete_note", { id: note.id }, as)).result?.isError).toBeFalsy();
  });
});

describe("notifications reach only the user whose notes changed", () => {
  // Same direct-fetch approach as notifications.spec.ts (one request context).
  const direct = (token: string): Fetcher => (request) => {
    const authed = new Request(request);
    authed.headers.set("Authorization", `Bearer ${token}`);
    return worker.fetch(authed as Parameters<typeof worker.fetch>[0], env, createExecutionContext());
  };

  it("Bob's listen stream hears nothing when Alice saves a note, and hears his own", async () => {
    const alice = await newCaller("na");
    const bob = await newCaller("nb");
    const stream = await listen("s1", { resourcesListChanged: true }, direct(bob.accessToken));
    try {
      expect((await stream.next())?.method).toBe("notifications/subscriptions/acknowledged");
      await callTool(1, "create_note", { account: "Alice Co", text: "Alice only" }, direct(alice.accessToken));
      const heard = await stream.next(500);
      expect(heard, JSON.stringify(heard)).toBeNull();
      await callTool(2, "create_note", { account: "Bob Co", text: "Bob only" }, direct(bob.accessToken));
      expect((await stream.next())?.method).toBe("notifications/resources/list_changed");
    } finally {
      await stream.close();
    }
  });
});

describe("Client ID Metadata Documents", () => {
  it("refuses unsafe client_id URLs (SSRF guard)", () => {
    for (const url of [
      "http://client.example.com/client.json",
      "https://127.0.0.1/client.json",
      "https://[::1]/client.json",
      "https://localhost/client.json",
      "https://metadata.internal/client.json",
      "https://intranet/client.json",
      "https://client.example.com:8443/client.json",
      "https://user:pass@client.example.com/client.json",
      "not a url",
    ]) {
      expect(() => assertSafeMetadataUrl(url), url).toThrow();
    }
    expect(assertSafeMetadataUrl("https://chatgpt.com/oauth/client.json").hostname).toBe("chatgpt.com");
  });

  it.each([301, 302, 303, 307, 308])("refuses a %i redirect instead of following it", async (status) => {
    let seenRedirectMode: RequestInit["redirect"];
    const fetcher = (async (_url: string, init?: RequestInit) => {
      seenRedirectMode = init?.redirect;
      return new Response(null, { status, headers: { location: "https://169.254.169.254/latest" } });
    }) as unknown as typeof fetch;
    await expect(createCimdFetch(fetcher)("https://client.example.com/client.json")).rejects.toThrow(/redirect/);
    expect(seenRedirectMode).toBe("manual");
  });

  it("lets 304 Not Modified through for cache revalidation, and 200 as it is", async () => {
    const fetcher = (async (_url: string, init?: RequestInit) =>
      new Headers(init?.headers).get("if-none-match") ? new Response(null, { status: 304 }) : new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const cimdFetch = createCimdFetch(fetcher);
    expect((await cimdFetch("https://client.example.com/client.json", { headers: { "If-None-Match": '"v1"' } })).status).toBe(304);
    expect((await cimdFetch("https://client.example.com/client.json")).status).toBe(200);
  });

  it("completes the real OAuth flow for a client identified by a metadata document URL", async () => {
    const clientId = "https://client.example.com/oauth/client.json";
    const document = {
      client_id: clientId,
      client_name: "Example CIMD Client",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    const fetched: string[] = [];
    const cimdApp = createApp(env, {
      cimdFetch: (async (url: string) => {
        fetched.push(url);
        return new Response(JSON.stringify(document), { headers: { "content-type": "application/json", "cache-control": "max-age=300" } });
      }) as unknown as typeof fetch,
    });
    const appFetch = (input: string, init?: RequestInit) => cimdApp.fetch(new Request(input, init), createExecutionContext());
    const email = `cimd-${crypto.randomUUID()}@example.test`;
    const conn = await connect(appFetch, BASE, { email, password: "correct-horse-battery-staple-42", name: "Cimd User" }, { mode: "sign-up", clientId, clientIp: testIp() });
    expect(fetched[0]).toBe(clientId);
    const claims = peekClaims(conn.accessToken);
    expect(claims.azp, JSON.stringify(claims)).toBe(clientId);
    expect([claims.aud].flat()).toContain(RESOURCE);
  });
});
