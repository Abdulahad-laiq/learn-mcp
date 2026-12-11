import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { env } from "cloudflare:workers";
import { AUTH_BASE_PATH, PAGES, type Auth } from "./create-auth";

// The three small pages Better Auth sends a person to while Claude or ChatGPT
// connects: sign in (or create an account), pick a company if they have more
// than one, and approve the app. Plain HTML with a little script, no React
// (widgets arrive in step 9).
//
// Each page is opened with a query string that Better Auth signed. The script
// sends it back unchanged as `oauth_query`, which is how Better Auth knows
// which authorization request to continue after each step.

/** Returns the page for this path, or null if the path isn't one of ours. */
export async function servePage(request: Request, auth: Auth): Promise<Response | null> {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  switch (url.pathname) {
    case PAGES.signIn:
      return html("Sign in", signInBody());
    case PAGES.consent:
      return consentPage(url, auth);
    case PAGES.selectCompany:
      return selectCompanyPage(request, auth);
    case PAGES.acceptInvitation:
      return acceptInvitationPage(request, url, auth);
    default:
      return null;
  }
}

function signInBody(): string {
  return `
<h1>Sign in to Stockroom notes</h1>
<form id="form">
  <label id="name-row" hidden>Name <input name="name" autocomplete="name"></label>
  <label>Email <input name="email" type="email" required autocomplete="email"></label>
  <label>Password <input name="password" type="password" required minlength="8" autocomplete="current-password"></label>
  <button type="submit" id="submit">Sign in</button>
</form>
<p><a href="#" id="toggle">New here? Create an account</a></p>
<p id="error" role="alert"></p>
<script>
  let signingUp = false;
  const form = document.getElementById("form");
  document.getElementById("toggle").onclick = (event) => {
    event.preventDefault();
    signingUp = !signingUp;
    document.getElementById("name-row").hidden = !signingUp;
    form.name.required = signingUp;
    document.getElementById("submit").textContent = signingUp ? "Create account" : "Sign in";
    event.target.textContent = signingUp ? "Have an account? Sign in" : "New here? Create an account";
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const body = { email: form.email.value, password: form.password.value };
    if (signingUp) body.name = form.name.value;
    await post(signingUp ? "/sign-up/email" : "/sign-in/email", body);
  };
</script>`;
}

/**
 * The consent page. It says who is asking in a way the person can check, so
 * an app someone else registered can't pass itself off as Claude or ChatGPT:
 * - the query must carry Better Auth's signature (a forged link is refused);
 * - the app's name comes from our database, not from the link;
 * - an app identified by a Client ID Metadata Document shows the website that
 *   vouches for it, and a self-registered (DCR) app gets a warning;
 * - the page shows where the person will be sent back to after Allow.
 */
async function consentPage(url: URL, auth: Auth): Promise<Response> {
  const query = url.search.slice(1);
  if (!(await verifyOAuthQueryParams(query, env.BETTER_AUTH_SECRET))) {
    return html("Link expired", "<h1>This link has expired or is not valid</h1><p>Start connecting again from Claude or ChatGPT.</p>", 400);
  }
  const clientId = url.searchParams.get("client_id") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const scopes = (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean);

  const ctx = await auth.$context;
  const client = await ctx.adapter.findOne<{ name: string | null; clientDiscoveryId: string | null }>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
  if (!client) {
    return html("Unknown app", "<h1>This app is not registered</h1><p>Start connecting again from Claude or ChatGPT.</p>", 400);
  }
  const name = client.name || "An app with no name";
  const verified = client.clientDiscoveryId === "cimd";
  const who = verified
    ? `<p>Identified by its website <strong>${escapeHtml(hostOf(clientId))}</strong>.</p>`
    : `<p class="warn">⚠ This app registered itself and its name is not verified. Only allow it if you just started connecting it yourself.</p>`;

  return html(
    "Allow access",
    `
<h1>Allow access?</h1>
<p><strong>${escapeHtml(name)}</strong> wants to use your Stockroom notes on your behalf.</p>
${who}
<p>It asks for: ${scopes.length ? scopes.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ") : "no extra permissions"}.</p>
<p>After you allow, you will be sent back to <strong>${escapeHtml(hostOf(redirectUri))}</strong>.</p>
<button id="allow">Allow</button> <button id="deny">Deny</button>
<p id="error" role="alert"></p>
<script>
  document.getElementById("allow").onclick = () => post("/oauth2/consent", { accept: true });
  document.getElementById("deny").onclick = () => post("/oauth2/consent", { accept: false });
</script>`,
  );
}

/** The host part of a URL, or the text itself if it isn't a URL. */
function hostOf(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

async function selectCompanyPage(request: Request, auth: Auth): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return html("Sign in first", `<h1>Please sign in first</h1><p>Start again from Claude or ChatGPT.</p>`, 401);
  }
  const companies = await auth.api.listOrganizations({ headers: request.headers });
  const options = companies
    .map(
      (c, i) =>
        `<label><input type="radio" name="org" value="${escapeHtml(c.id)}"${i === 0 ? " checked" : ""}> ${escapeHtml(c.name)}</label>`,
    )
    .join("");
  return html(
    "Choose a company",
    `
<h1>Which company is this connection for?</h1>
<p>The app will only see this company's data. To use another company, connect again.</p>
<form id="form">${options}<button type="submit">Continue</button></form>
<p id="error" role="alert"></p>
<script>
  const form = document.getElementById("form");
  form.onsubmit = async (event) => {
    event.preventDefault();
    const organizationId = new FormData(form).get("org");
    const ok = await post("/organization/set-active", { organizationId }, false);
    if (ok) await post("/oauth2/continue", { postLogin: true });
  };
</script>`,
  );
}

/**
 * Where an invitee accepts an invitation (step 07). An admin created it with
 * the invite_member tool and passed the link on; the server sends no email.
 *
 * The page only offers Accept to someone who is signed in here with a
 * VERIFIED email that matches the invitation (TENANCY.md, "Invitations").
 * Accepting calls the organization plugin's own endpoint with the browser
 * session, and the plugin and our hook in create-auth.ts check both again,
 * so this page is a convenience, not the guard.
 */
async function acceptInvitationPage(request: Request, url: URL, auth: Auth): Promise<Response> {
  const id = url.searchParams.get("id") ?? "";
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return html(
      "Sign in to accept",
      `
<h1>Sign in to accept your invitation</h1>
<p>Sign in with the email address the invitation was sent to.</p>
<form id="form">
  <label>Email <input name="email" type="email" required autocomplete="email"></label>
  <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
  <button type="submit">Sign in</button>
</form>
<p>No account yet? <a href="${PAGES.signIn}">Create one</a> with that email address, then open your invitation link again.</p>
<p id="error" role="alert"></p>
<script>
  const form = document.getElementById("form");
  form.onsubmit = async (event) => {
    event.preventDefault();
    const response = await fetch("${AUTH_BASE_PATH}/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: form.email.value, password: form.password.value }),
    });
    if (response.ok) location.reload();
    else document.getElementById("error").textContent = "Those details didn't work. Please try again.";
  };
</script>`,
      401,
    );
  }

  const ctx = await auth.$context;
  const invitation = id
    ? await ctx.adapter.findOne<{ organizationId: string; email: string; role: string; status: string; expiresAt: Date | string }>({
        model: "invitation",
        where: [{ field: "id", value: id }],
      })
    : null;
  if (!invitation || invitation.status !== "pending" || new Date(invitation.expiresAt) <= new Date()) {
    return html("Invitation closed", "<h1>This invitation is no longer open</h1><p>It may have expired, been used or been withdrawn. Ask the company's admin for a new one.</p>", 404);
  }
  // Say nothing about the invitation (not even the company) to the wrong person.
  if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) {
    return html("Wrong account", "<h1>This invitation is for a different email address</h1><p>Sign out, then sign in with the address the invitation was sent to.</p>", 403);
  }
  if (!session.user.emailVerified) {
    return html(
      "Email not verified",
      "<h1>Your email address isn't verified yet</h1><p>This server sends no email, so it can only accept invitations for verified addresses. Ask the company's admin to have your address verified, then open this link again.</p>",
      403,
    );
  }
  const company = await ctx.adapter.findOne<{ name: string }>({ model: "organization", where: [{ field: "id", value: invitation.organizationId }] });
  const name = escapeHtml(company?.name ?? "the company");
  return html(
    "Accept invitation",
    `
<h1>Join ${name}?</h1>
<p>You have been invited as <strong>${escapeHtml(invitation.role)}</strong>.</p>
<button id="accept">Accept</button>
<p id="error" role="alert"></p>
<script>
  document.getElementById("accept").onclick = async () => {
    const response = await fetch("${AUTH_BASE_PATH}/organization/accept-invitation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invitationId: ${jsString(id)} }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      document.getElementById("error").textContent = data.message || "Something went wrong. Please try again.";
      return;
    }
    document.body.innerHTML = ${jsString(`<h1>You're in</h1><p>You are now a member of ${name}. In Claude or ChatGPT, connect this server again and choose ${name} to work there.</p>`)};
  };
</script>`,
  );
}

/** Wraps a page body in the shared layout and the post() helper. */
function html(title: string, body: string, status = 200): Response {
  const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  label { display: block; margin: 0.75rem 0; }
  input:not([type=radio]) { display: block; width: 100%; padding: 0.4rem; box-sizing: border-box; }
  button { padding: 0.5rem 1rem; margin-top: 0.5rem; }
  #error, .warn { color: #b00020; }
</style>
</head>
<body>
<script>
  // Sends a JSON POST to Better Auth with this page's signed OAuth query, then
  // follows the redirect Better Auth answers with (back to the app, or on to
  // the next page). Returns false and shows the error if it failed.
  async function post(path, body, follow = true) {
    const error = document.getElementById("error");
    error.textContent = "";
    const response = await fetch("${AUTH_BASE_PATH}" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, oauth_query: location.search.slice(1) }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      error.textContent = data.message || data.error_description || "Something went wrong. Please try again.";
      return false;
    }
    if (follow && data.url) location.href = data.url;
    else if (follow) error.textContent = "Done. You can close this tab.";
    return true;
  }
</script>
${body}
</body>
</html>`;
  return new Response(page, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Never let another site frame these pages (clickjacking the Allow button).
      "content-security-policy": "frame-ancestors 'none'",
      "x-frame-options": "DENY",
    },
  });
}

/** A value as a JavaScript string literal that is safe inside a <script> block. */
function jsString(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
