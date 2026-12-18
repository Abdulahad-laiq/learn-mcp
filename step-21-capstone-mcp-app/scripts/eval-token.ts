// npm run eval:token: gets an access token for `npm run evals` and saves it in
// .dev.vars as EVAL_MCP_TOKEN, without the token ever being shown or copied.
//
// It does what Claude or ChatGPT do when they connect, as a small "native app":
//   1. reads the server's OAuth metadata (/.well-known/...)
//   2. registers itself as a client with a http://127.0.0.1 callback
//   3. prints the sign-in link; you sign in and pick the company in your browser
//   4. catches the redirect on 127.0.0.1, swaps the code for a token (PKCE)
//   5. writes EVAL_MCP_TOKEN=... into .dev.vars (git-ignored)
//
// Least privilege: it asks only for stockroom:read, so the eval token can list
// and call read-only tools and nothing else, whatever a model tries.
// The token expires (about an hour); run this again before the next eval run.

import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const MCP_URL = process.env.EVAL_MCP_URL ?? "https://learn-mcp-step-20.bispeerconsultants.workers.dev/mcp";
const PORT = 8976;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;
const SCOPE = "openid stockroom:read";

const b64url = (buf: Buffer) => buf.toString("base64url");

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${new URL(url).pathname} answered ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

// 1. Where the authorization server is, and its endpoints.
const origin = new URL(MCP_URL).origin;
const resource = await getJson<{ authorization_servers: string[] }>(`${origin}/.well-known/oauth-protected-resource/mcp`);
const issuer = resource.authorization_servers[0]!;
const issuerPath = new URL(issuer).pathname.replace(/\/$/, "");
const as = await getJson<{ authorization_endpoint: string; token_endpoint: string; registration_endpoint: string }>(
  `${origin}/.well-known/oauth-authorization-server${issuerPath}`,
);

// 2. Register this script as a public client (no client secret: it uses PKCE).
const client = await getJson<{ client_id: string }>(as.registration_endpoint, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    client_name: "learn-mcp step 18 evals",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
    scope: SCOPE,
  }),
});

// 3. The sign-in link, with a PKCE challenge and a state to match the reply.
const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash("sha256").update(verifier).digest());
const state = b64url(randomBytes(16));
const authorize = new URL(as.authorization_endpoint);
for (const [k, v] of Object.entries({
  response_type: "code",
  client_id: client.client_id,
  redirect_uri: REDIRECT,
  scope: SCOPE,
  state,
  code_challenge: challenge,
  code_challenge_method: "S256",
  resource: MCP_URL,
})) authorize.searchParams.set(k, v);

console.log("\nOpen this link in your browser, sign in with a test account and pick its company:\n");
console.log(authorize.toString());
console.log(`\nWaiting for the browser to come back to ${REDIRECT} ...`);
console.log("If the browser shows 'can't connect' after you approve, copy the WHOLE address from its address bar and paste it here (in this terminal only), then press Enter.\n");

// 4. The code comes back on 127.0.0.1 or, if the browser can't reach it, pasted here.
const code = await new Promise<string>((resolve, reject) => {
  const take = (raw: string): boolean => {
    let url: URL;
    try {
      url = new URL(raw.trim(), REDIRECT);
    } catch {
      return false;
    }
    if (url.searchParams.get("error")) {
      reject(new Error(`Sign-in was refused: ${url.searchParams.get("error")}`));
      return true;
    }
    const got = url.searchParams.get("code");
    if (!got) return false;
    if (url.searchParams.get("state") !== state) {
      reject(new Error("The reply's state doesn't match this sign-in. Run npm run eval:token again."));
      return true;
    }
    resolve(got);
    return true;
  };
  const server = createServer((req, res) => {
    const done = take(req.url ?? "");
    res.writeHead(done ? 200 : 400, { "content-type": "text/plain; charset=utf-8" });
    res.end(done ? "Done. You can close this tab and go back to the terminal." : "Waiting for the sign-in reply.");
    if (done) server.close();
  });
  server.listen(PORT, "127.0.0.1");
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (take(line)) {
      rl.close();
      server.close();
    }
  });
});

// 5. Swap the code for a token, and save it without printing it.
const token = await getJson<{ access_token: string; expires_in?: number }>(as.token_endpoint, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: client.client_id,
    code_verifier: verifier,
    resource: MCP_URL,
  }),
});

let vars = "";
try {
  vars = readFileSync(".dev.vars", "utf8");
} catch {
  // No .dev.vars yet: this creates it.
}
const line = `EVAL_MCP_TOKEN=${token.access_token}`;
vars = /^EVAL_MCP_TOKEN=.*$/m.test(vars) ? vars.replace(/^EVAL_MCP_TOKEN=.*$/m, () => line) : `${vars.replace(/\n?$/, "\n")}${line}\n`;
writeFileSync(".dev.vars", vars);
const minutes = token.expires_in ? Math.round(token.expires_in / 60) : undefined;
console.log(`Saved EVAL_MCP_TOKEN in .dev.vars (scope: ${SCOPE}${minutes ? `, expires in about ${minutes} minutes` : ""}). Now run: npm run evals`);
process.exit(0);
