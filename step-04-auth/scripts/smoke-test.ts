/**
 * End-to-end check of a running step 4 server over real HTTP, outside Vitest.
 *
 *   node scripts/smoke-test.ts http://localhost:8787
 *   node scripts/smoke-test.ts https://learn-mcp-step-04.<subdomain>.workers.dev
 *
 * It runs the real OAuth flow (DCR client, PKCE, sign-up page, consent, token)
 * for two NEW synthetic users, Alice and Bob (random @example.test emails and a
 * random password that is never printed), then checks:
 *   - anonymous /mcp gets 401 with a protected-resource challenge, and discovery works
 *   - Alice's notes tools, resource and prompt work
 *   - Bob cannot read, delete or attach Alice's note, even with its exact ID
 *   - Alice (admin) invites Bob into her company; Bob reconnects choosing it,
 *     is refused list_company_members (member), Alice sees exactly 2 members
 *   - Alice promotes Bob to admin (his same token now lists members), demotes him
 *     again (refused again), then removes him (his token is refused with 403)
 *   - a "notes changed" notification never reaches the other user's listen stream
 * It deletes the notes it created. The two synthetic accounts stay in D1.
 * KV is eventually consistent on Cloudflare, so list checks retry for up to 70 s.
 * Tokens, cookies and passwords are never printed.
 *
 * Plain TypeScript that Node 24 runs directly (type stripping): no build step.
 */
import { connect, type Connection, type FetchFn } from "../test/oauth-flow.ts";

const base = (process.argv[2] ?? "").replace(/\/+$/, "").replace(/\/mcp$/, "");
if (!base) {
  console.error("Usage: node scripts/smoke-test.ts <server-origin>");
  process.exit(2);
}
const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base);

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "smoke-test", version: "1.0.0" },
};

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const http: FetchFn = (input, init) => fetch(input, init);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Reply {
  result?: { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; tools?: { name: string }[]; resources?: { uri: string }[]; contents?: { text?: string }[]; messages?: unknown[] };
  error?: { code: number; message: string };
}

async function rpc(token: string | undefined, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; reply?: Reply; headers: Headers }> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      ...(method === "resources/read" && typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }),
  });
  const text = await res.text();
  let reply: Reply | undefined;
  try {
    reply = JSON.parse(text) as Reply;
  } catch {
    reply = undefined;
  }
  return { status: res.status, reply, headers: res.headers };
}

const tool = (token: string, name: string, args: Record<string, unknown> = {}) => rpc(token, "tools/call", { name, arguments: args });
const text = (r: { reply?: Reply }) => r.reply?.result?.content?.[0]?.text ?? r.reply?.error?.message ?? "";
const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;

async function eventually(fn: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + (isLocal ? 2_000 : 70_000);
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) return false;
    await sleep(3_000);
  }
}

function account(label: string) {
  const id = crypto.randomUUID().slice(0, 8);
  return { email: `smoke-${label}-${id}@example.test`, password: `pw-${crypto.randomUUID()}`, name: `Smoke ${label} ${id}` };
}

async function orgPost(conn: Connection, path: string, body: Record<string, unknown>) {
  const res = await fetch(`${base}/api/auth/organization${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, cookie: conn.cookie },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}


/** Opens a subscriptions/listen stream and collects its messages for `ms` milliseconds. */
async function listenFor(token: string, ms: number, during: () => Promise<void>): Promise<string[]> {
  const controller = new AbortController();
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    signal: controller.signal,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "subscriptions/listen",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: "listen", method: "subscriptions/listen", params: { notifications: { resourcesListChanged: true }, _meta: ENVELOPE } }),
  });
  const methods: string[] = [];
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += value;
        for (const m of buffer.matchAll(/"method":"([^"]+)"/g)) methods.push(m[1]!);
        buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
      }
    } catch {
      // aborted below
    }
  })();
  await sleep(1_500);
  await during();
  await sleep(ms);
  controller.abort();
  await pump;
  return methods;
}

async function memberIdOf(admin: Connection, orgId: unknown, email: string): Promise<string | undefined> {
  const res = await fetch(`${base}/api/auth/organization/list-members?organizationId=${encodeURIComponent(String(orgId))}`, {
    headers: { origin: base, cookie: admin.cookie },
  });
  const body = (await res.json()) as { members?: { id: string; user?: { email?: string } }[] };
  return body.members?.find((m) => m.user?.email === email)?.id;
}

async function main() {
  console.log(`Server: ${base}`);

  // 1. Anonymous request and discovery.
  const anon = await rpc(undefined, "tools/list");
  const challenge = anon.headers.get("www-authenticate") ?? "";
  check("anonymous /mcp is 401", anon.status === 401, `HTTP ${anon.status}`);
  check("401 names the protected-resource metadata", challenge.includes(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`));
  const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as { resource?: string; authorization_servers?: string[] };
  check("protected-resource metadata", prm.resource === `${base}/mcp` && prm.authorization_servers?.[0] === `${base}/api/auth`);
  const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`)).json()) as Record<string, unknown>;
  check("authorization-server metadata (PKCE S256, CIMD, DCR)", JSON.stringify(as.code_challenge_methods_supported) === '["S256"]' && as.client_id_metadata_document_supported === true && typeof as.registration_endpoint === "string");

  // 2. Two new users through the real OAuth flow (spaced out for the sign-in rate limit).
  const a = account("alice");
  const b = account("bob");
  const alice = await connect(http, base, a, { mode: "sign-up" });
  check("Alice signed up through OAuth", !!alice.accessToken, alice.pages.join(" -> "));
  await sleep(4_000);
  const bob = await connect(http, base, b, { mode: "sign-up" });
  check("Bob signed up through OAuth", !!bob.accessToken, bob.pages.join(" -> "));
  const ac = claims(alice.accessToken);
  check("token audience is this /mcp", [ac.aud].flat().includes(`${base}/mcp`));
  check("Alice and Bob each got their own company", claims(bob.accessToken).org_id !== ac.org_id);

  // 3. Alice's own notes.
  const tools = await rpc(alice.accessToken, "tools/list");
  check("tools/list has the 5 tools", (tools.reply?.result?.tools ?? []).map((t) => t.name).sort().join(",") === "create_note,delete_note,get_note,list_company_members,list_notes");
  const created = await tool(alice.accessToken, "create_note", { account: `TEST-${crypto.randomUUID().slice(0, 6)}`, text: "Smoke test note: synthetic data.", category: "general" });
  const noteId = (created.reply?.result?.structuredContent as { id?: string } | undefined)?.id ?? "";
  check("Alice create_note", !!noteId && !created.reply?.result?.isError, text(created).slice(0, 60));
  const got = await tool(alice.accessToken, "get_note", { id: noteId });
  check("Alice get_note", (got.reply?.result?.structuredContent as { id?: string } | undefined)?.id === noteId);
  check(
    "Alice list_notes shows it",
    await eventually(async () => JSON.stringify((await tool(alice.accessToken, "list_notes", {})).reply?.result?.structuredContent ?? {}).includes(noteId)),
  );
  const res = await rpc(alice.accessToken, "resources/read", { uri: `note://${noteId}` });
  check("Alice resources/read", res.reply?.result?.contents?.[0]?.text === "Smoke test note: synthetic data.");
  const prompt = await rpc(alice.accessToken, "prompts/get", { name: "summarize_notes" });
  check("summarize_notes prompt", (prompt.reply?.result?.messages ?? []).length === 1);
  const adminList = await tool(alice.accessToken, "list_company_members");
  check("Alice (admin of her personal company) can list members", !adminList.reply?.result?.isError, text(adminList).split("\n")[0]);

  // 4. Bob cannot reach Alice's note.
  const bobGet = await tool(bob.accessToken, "get_note", { id: noteId });
  check("Bob get_note on Alice's ID is refused", bobGet.reply?.result?.isError === true && !JSON.stringify(bobGet.reply).includes("Smoke test note"));
  const bobDel = await tool(bob.accessToken, "delete_note", { id: noteId });
  check("Bob delete_note on Alice's ID deletes nothing", bobDel.reply?.result?.isError === true);
  const bobRes = await rpc(bob.accessToken, "resources/read", { uri: `note://${noteId}` });
  check("Bob resources/read of Alice's URI is not found", bobRes.reply?.error?.code === -32602);
  const bobList = await tool(bob.accessToken, "list_notes", {});
  check("Bob list_notes is empty", JSON.stringify(bobList.reply?.result?.structuredContent) === '{"notes":[],"nextCursor":null}');
  check("Alice's note survived Bob's delete", (await tool(alice.accessToken, "get_note", { id: noteId })).reply?.result?.isError !== true);

  // 5. Roles: Alice invites Bob as a member of her company.
  const invite = await orgPost(alice, "/invite-member", { email: b.email, role: "member", organizationId: ac.org_id });
  check("Alice invites Bob as member", invite.ok, `HTTP ${invite.status}`);
  const accept = await orgPost(bob, "/accept-invitation", { invitationId: invite.body.id });
  check("Bob accepts the invitation", accept.ok, `HTTP ${accept.status}`);
  await sleep(4_000);
  const bobInA = await connect(http, base, b, { mode: "sign-in", companyId: String(ac.org_id), clientId: bob.clientId });
  check("Bob reconnects and chooses Alice's company", claims(bobInA.accessToken).org_id === ac.org_id, bobInA.pages.join(" -> "));
  const refused = await tool(bobInA.accessToken, "list_company_members");
  check("member Bob is refused list_company_members (403-style)", refused.reply?.result?.isError === true && text(refused).includes("403"));
  const bobInANotes = await tool(bobInA.accessToken, "list_notes", {});
  check("same company, Bob still sees none of Alice's notes", !JSON.stringify(bobInANotes.reply ?? {}).includes(noteId));
  const listed = await tool(alice.accessToken, "list_company_members");
  check("admin Alice sees exactly 2 members", (listed.reply?.result?.structuredContent as { total?: number } | undefined)?.total === 2);

  // 6. Role changes take effect on Bob's next request, with the same token.
  const bobMemberId = await memberIdOf(alice, ac.org_id, b.email);
  const promote = await orgPost(alice, "/update-member-role", { memberId: bobMemberId, role: "admin", organizationId: ac.org_id });
  check("Alice promotes Bob to admin", promote.ok, `HTTP ${promote.status}`);
  const asAdmin = await tool(bobInA.accessToken, "list_company_members");
  check("promoted Bob's SAME token can now list members", asAdmin.reply?.result?.isError !== true);
  const demote = await orgPost(alice, "/update-member-role", { memberId: bobMemberId, role: "member", organizationId: ac.org_id });
  check("Alice demotes Bob to member", demote.ok, `HTTP ${demote.status}`);
  const again = await tool(bobInA.accessToken, "list_company_members");
  check("demoted Bob is refused again", again.reply?.result?.isError === true);
  const selfPromote = await orgPost(bobInA, "/update-member-role", { memberId: bobMemberId, role: "admin", organizationId: ac.org_id });
  check("member Bob cannot promote himself", !selfPromote.ok, `HTTP ${selfPromote.status}`);

  // Notifications: Bob listens while Alice saves a note. Bob must hear nothing.
  let tempId = "";
  const heardByBob = await listenFor(bob.accessToken, 3_000, async () => {
    const r = await tool(alice.accessToken, "create_note", { account: "TEST-notify", text: "Notification isolation check." });
    tempId = (r.reply?.result?.structuredContent as { id?: string } | undefined)?.id ?? "";
  });
  check("Bob's listen stream was acknowledged", heardByBob.includes("notifications/subscriptions/acknowledged"));
  check("Bob hears no notification for Alice's note", !heardByBob.includes("notifications/resources/list_changed"));
  const heardByAlice = await listenFor(alice.accessToken, 3_000, async () => {
    await tool(alice.accessToken, "delete_note", { id: tempId });
  });
  // Information only: on Cloudflare the stream and the delete can land on
  // different isolates, and the notification bus is per isolate (see NOTES.md).
  console.log(`INFO  Alice's own stream ${heardByAlice.includes("notifications/resources/list_changed") ? "received" : "did not receive"} her list_changed notification`);

  // 7. Removal takes effect on Bob's next request, with the same token.
  const removed = await orgPost(alice, "/remove-member", { memberIdOrEmail: b.email, organizationId: ac.org_id });
  check("Alice removes Bob", removed.ok, `HTTP ${removed.status}`);
  const after = await rpc(bobInA.accessToken, "tools/list");
  check("removed Bob's token is refused with 403", after.status === 403, `HTTP ${after.status}`);

  // 8. Clean up the synthetic note.
  const del = await tool(alice.accessToken, "delete_note", { id: noteId });
  check("Alice deletes her note", !del.reply?.result?.isError);

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  // Error messages from the helper name endpoints and statuses, never secrets.
  console.error("Smoke test stopped:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
