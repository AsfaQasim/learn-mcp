/**
 * The three small pages the OAuth flow needs, as plain HTML with one script.
 *
 * Better Auth's /oauth2/authorize redirects the browser here with a SIGNED copy
 * of the authorization request in the query string. Each page sends that query
 * back as `oauth_query`, so the server can continue the same request; a changed
 * or expired query is refused with invalid_signature.
 *
 *   /sign-in         sign in or create a (synthetic test) account
 *   /select-company  pick the company this connection is for (only when the
 *                    user belongs to more than one)
 *   /consent         allow or deny the AI app
 *   /accept-invitation  accept an invitation to a company (step 08), signed in with
 *                    the invited email; Better Auth refuses any other account
 *
 * Everything the browser shows that came from a client or a user (app names,
 * company names) is set with textContent, never as HTML.
 */

export type PageName = "sign-in" | "select-company" | "consent" | "accept-invitation";

const TITLES: Record<PageName, string> = {
  "sign-in": "Sign in to Stockroom",
  "select-company": "Choose a company",
  consent: "Allow access to Stockroom",
  "accept-invitation": "Join a company on Stockroom",
};

const BODIES: Record<PageName, string> = {
  "sign-in": `
    <p class="muted">Sign in to connect your Stockroom Inventory data to an AI app. Use a test account only.</p>
    <form id="form">
      <label id="name-row" hidden>Name <input id="name" name="name" autocomplete="name" maxlength="100"></label>
      <label>Email <input id="email" name="email" type="email" autocomplete="username" required maxlength="254"></label>
      <label>Password <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128"></label>
      <button id="submit" type="submit">Sign in</button>
    </form>
    <p><button id="toggle" type="button" class="link">New here? Create an account</button></p>`,
  "select-company": `
    <p class="muted">You belong to more than one company. Choose the one whose stock this AI app may read.</p>
    <form id="form"><div id="companies">Loading...</div><button type="submit">Continue</button></form>`,
  consent: `
    <p><strong id="client">An app</strong> wants to use your Stockroom Inventory data as you, in your current company.</p>
    <p class="muted">It will be able to:</p>
    <ul id="access"></ul>
    <p class="muted">It can never do more than your own role in the company allows, and it asks you before it overwrites, removes or publishes anything.</p>
    <div class="row"><button id="allow">Allow</button><button id="deny" class="secondary">Deny</button></div>`,
  "accept-invitation": `
    <p class="muted">An admin invited you to their company. Sign in, or create an account, with the exact email address the invitation was sent to, then accept. The first time, we email you a link to verify that address.</p>
    <div class="row" id="signed-in-row" hidden><button id="accept-now" type="button">Accept the invitation</button></div>
    <form id="form">
      <label id="name-row" hidden>Name <input id="name" name="name" autocomplete="name" maxlength="100"></label>
      <label>Email <input id="email" name="email" type="email" autocomplete="username" required maxlength="254"></label>
      <label>Password <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128"></label>
      <div class="row"><button id="submit" type="submit">Sign in and accept</button><button id="create" type="button" class="secondary">Create account and accept</button></div>
    </form>
    <p class="muted">Afterwards, reconnect Stockroom in your AI app and choose this company when asked.</p>`,
};

// One script for all three pages. It talks only to this Worker's own /api/auth.
const SCRIPT = `
const page = document.body.dataset.page;
const msg = document.getElementById("msg");
const show = (text) => { msg.textContent = text; };

// The signed part of this page's query: sig, ba_param and the names it lists.
function oauthQuery() {
  const params = new URLSearchParams(location.search);
  if (!params.has("sig")) return undefined;
  const names = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) signed.append(k, v);
  return signed.toString();
}

async function api(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    credentials: "same-origin",
    body: body === undefined ? undefined : JSON.stringify({ ...body, oauth_query: oauthQuery() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error_description || data.error || ("Request failed (" + res.status + ")"));
    err.code = data.code;
    throw err;
  }
  return data;
}

function follow(data, fallback) {
  const url = data && (data.url || data.redirectURI || data.redirect_uri);
  if (url) { location.assign(url); return; }
  show(fallback);
}

if (page === "sign-in") {
  let creating = false;
  document.getElementById("toggle").onclick = () => {
    creating = !creating;
    document.getElementById("name-row").hidden = !creating;
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    document.getElementById("toggle").textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
    document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
  };
  document.getElementById("form").onsubmit = async (e) => {
    e.preventDefault();
    show("Working...");
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;
    try {
      const data = creating
        ? await api("/sign-up/email", { email, password, name: document.getElementById("name").value.trim() || email.split("@")[0] })
        : await api("/sign-in/email", { email, password });
      follow(data, "You are signed in. You can close this page.");
    } catch (err) { show(err.message); }
  };
}

if (page === "select-company") {
  (async () => {
    const box = document.getElementById("companies");
    try {
      const orgs = await api("/organization/list");
      box.textContent = "";
      orgs.forEach((org, i) => {
        const label = document.createElement("label");
        label.className = "choice";
        const input = document.createElement("input");
        input.type = "radio"; input.name = "org"; input.value = org.id; input.checked = i === 0;
        label.append(input, " " + org.name);
        box.append(label);
      });
    } catch (err) { show(err.message); }
  })();
  document.getElementById("form").onsubmit = async (e) => {
    e.preventDefault();
    const chosen = document.querySelector("input[name=org]:checked");
    if (!chosen) return show("Choose a company first.");
    try {
      // The server checks membership when it sets the active company, and
      // again before it issues the token, so a forged choice gets nowhere.
      await api("/organization/set-active", { organizationId: chosen.value });
      follow(await api("/oauth2/continue", { postLogin: true }), "Done. You can close this page.");
    } catch (err) { show(err.message); }
  };
}

if (page === "accept-invitation") {
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  let creating = false;
  const accept = async (email) => {
    // Better Auth checks that the signed-in user's VERIFIED email is the invited one, and that
    // the invitation is pending and not expired; anyone else is refused.
    try {
      await api("/organization/accept-invitation", { invitationId });
    } catch (err) {
      if (err.code !== "EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION") throw err;
      // Not verified yet: email the owner of this address a link back to this page.
      await api("/send-verification-email", { email, callbackURL: "/accept-invitation?id=" + encodeURIComponent(invitationId) });
      show("We emailed a verification link to " + email + ". Open it (it expires in one hour): you come back here signed in, then press Accept the invitation.");
      return;
    }
    show("You joined the company. Reconnect Stockroom in your AI app and choose it.");
  };
  // Back from the verification link (or already signed in): offer to accept as that user.
  api("/get-session").then((data) => {
    if (!data || !data.user) return;
    const button = document.getElementById("accept-now");
    button.textContent = "Accept the invitation as " + data.user.email;
    document.getElementById("signed-in-row").hidden = false;
    button.onclick = async () => {
      if (!invitationId) return show("This link has no invitation in it. Ask the admin for the link again.");
      show("Working...");
      try { await accept(data.user.email); } catch (err) { show(err.message); }
    };
  }).catch(() => {});
  document.getElementById("create").onclick = () => {
    if (!creating) { creating = true; document.getElementById("name-row").hidden = false; show("Enter your name, then press Create account and accept again."); return; }
    document.getElementById("form").requestSubmit();
  };
  document.getElementById("form").onsubmit = async (e) => {
    e.preventDefault();
    if (!invitationId) return show("This link has no invitation in it. Ask the admin for the link again.");
    show("Working...");
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;
    try {
      if (creating) await api("/sign-up/email", { email, password, name: document.getElementById("name").value.trim() || email.split("@")[0] });
      else await api("/sign-in/email", { email, password });
      await accept(email);
    } catch (err) { show(err.message); }
  };
}

if (page === "consent") {
  const params = new URLSearchParams(location.search);
  const MEANING = {
    "stockroom:read": "read your company's stock, orders and settings",
    "stockroom:write": "record orders, build reports and keep a draft order for you",
    "stockroom:admin": "if you are an admin: manage members, settings, policies and imports",
    email: "see your email address",
    profile: "see your name",
    offline_access: "stay connected until you disconnect it",
  };
  for (const scope of (params.get("scope") || "").split(" ")) {
    if (!MEANING[scope]) continue;
    const item = document.createElement("li");
    item.textContent = MEANING[scope];
    document.getElementById("access").append(item);
  }
  api("/oauth2/public-client?client_id=" + encodeURIComponent(params.get("client_id") || ""))
    .then((c) => { document.getElementById("client").textContent = c.client_name || params.get("client_id"); })
    .catch(() => { document.getElementById("client").textContent = params.get("client_id") || "An app"; });
  const decide = async (accept) => {
    try { follow(await api("/oauth2/consent", { accept }), accept ? "Allowed." : "Denied."); }
    catch (err) { show(err.message); }
  };
  document.getElementById("allow").onclick = () => decide(true);
  document.getElementById("deny").onclick = () => decide(false);
}
`;

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .75rem 0; } .choice { display: flex; gap: .5rem; }
  input:not([type=radio]) { display: block; width: 100%; padding: .5rem; margin-top: .25rem; box-sizing: border-box; }
  button { padding: .6rem 1.2rem; margin-top: .5rem; cursor: pointer; } .secondary { background: #eee; }
  .link { background: none; border: 0; padding: 0; color: #0645ad; text-decoration: underline; }
  .muted { color: #555; } .row { display: flex; gap: .75rem; } #msg { color: #b00020; min-height: 1.5em; }
  @media (prefers-color-scheme: dark) { body { background: #111; color: #eee; } .muted { color: #aaa; } .secondary { background: #333; color: #eee; } .link { color: #8ab4f8; } #msg { color: #ff8a80; } }`;

/** Renders one page with a strict Content-Security-Policy and no framing (clickjacking on consent). */
export function renderPage(name: PageName): Response {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${TITLES[name]}</title><style nonce="${nonce}">${STYLE}</style></head>
<body data-page="${name}"><h1>${TITLES[name]}</h1>${BODIES[name]}
<p id="msg" role="status"></p>
<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}
