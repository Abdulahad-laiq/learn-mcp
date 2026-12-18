import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Auth } from "../auth/create-auth";
import { AUTH_BASE_PATH, PAGES } from "../auth/create-auth";
import { safeErrorSummary } from "../safe-error";
import { recheckEnvelope, strongestRole, type Role } from "../tenant";
import { PAID_PLAN_IDS, PaidPlanId, PLAN_IDS, PLANS, priceLabel, type Plan } from "./plans";
import { openCheckout } from "./checkout";
import { BILLING_PATHS } from "./paths";
import { currentPlan } from "./store";
import { StripeError } from "./stripe";

// Step 20: the billing pages, on this Worker's own site, outside the chat.
//
//   GET  /billing            your companies' plans, and a Checkout button per plan
//   POST /billing/checkout   creates the Stripe Checkout session, then sends you to Stripe
//   GET  /billing/done       where Stripe sends you back
//
// The chat (an upgrade link in a tool error, or a URL-mode elicitation) only
// ever opens /billing. Card details are typed on Stripe's page, never here and
// never in the chat. Who may buy: the company's owner or admin, checked
// against the membership table on the server when the button is pressed, not
// only when the page was drawn.

export { BILLING_PATHS };

export async function serveBilling(request: Request, auth: Auth): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname === BILLING_PATHS.page && request.method === "GET") return billingPage(request, auth);
  if (pathname === BILLING_PATHS.checkout && request.method === "POST") return startCheckout(request, auth);
  if (pathname === BILLING_PATHS.done && request.method === "GET") {
    return page(
      "Thank you",
      `<h1>Thank you</h1>
<p>Stripe has your payment. Your company's new plan starts as soon as Stripe confirms it to us, usually within a few seconds.</p>
<p>Back in Claude or ChatGPT, ask "What plan are we on?" to check. <a href="${BILLING_PATHS.page}">See your plans</a></p>`,
    );
  }
  return null;
}

/** The signed-in user's companies with their role, strongest first. */
async function companiesOf(userId: string): Promise<{ id: string; name: string; role: Role }[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ? ORDER BY o.name LIMIT 50`,
  )
    .bind(userId)
    .all<{ id: string; name: string; role: string }>();
  return (results ?? []).flatMap((c) => {
    const role = strongestRole(c.role);
    return role ? [{ id: c.id, name: c.name, role }] : [];
  });
}

async function billingPage(request: Request, auth: Auth): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInPage();

  const companies = await companiesOf(session.user.id);
  if (companies.length === 0) return page("No company", "<h1>You're not in a company yet</h1><p>Connect Stockroom in Claude or ChatGPT first.</p>");

  // Which company to show: ?org= if the user is in it, else the one they last
  // connected with, else the first. Only a heading choice: the button below
  // is checked again on the server.
  const wanted = new URL(request.url).searchParams.get("org") ?? (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  const company = companies.find((c) => c.id === wanted) ?? companies[0]!;
  let plan: Plan;
  let status: string | null = null;
  try {
    const current = await currentPlan(company.id);
    plan = current.plan;
    status = current.row?.status ?? null;
  } catch (error) {
    console.error("Billing page plan lookup failed:", safeErrorSummary(error));
    return page("Try again", "<h1>We couldn't load your plan just now</h1><p>Please reload the page in a moment.</p>", 503);
  }
  const canBuy = company.role === "owner" || company.role === "admin";
  // A company that already pays changes plan by cancelling first, so it never
  // gets a second subscription (src/billing/checkout.ts).
  const sells = canBuy && plan.id === "free";

  const switcher =
    companies.length > 1
      ? `<p>Company: ${companies
          .map((c) => (c.id === company.id ? `<strong>${esc(c.name)}</strong>` : `<a href="${BILLING_PATHS.page}?org=${encodeURIComponent(c.id)}">${esc(c.name)}</a>`))
          .join(" · ")}</p>`
      : "";
  const rows = PLAN_IDS.map((id) => {
    const p = PLANS[id];
    const isCurrent = p.id === plan.id;
    const button =
      isCurrent || !sells || !(PAID_PLAN_IDS as readonly string[]).includes(p.id)
        ? isCurrent
          ? "<em>Current plan</em>"
          : ""
        : `<form method="post" action="${BILLING_PATHS.checkout}">
             <input type="hidden" name="org" value="${esc(company.id)}">
             <input type="hidden" name="plan" value="${p.id}">
             <input type="hidden" name="attempt" value="${crypto.randomUUID()}">
             <button type="submit">Choose ${esc(p.name)}</button>
           </form>`;
    return `<tr><th>${esc(p.name)}</th><td>${priceLabel(p)}</td><td>${p.monthlyToolCalls.toLocaleString("en-US")}</td><td>${p.monthlyPurchaseOrders.toLocaleString("en-US")}</td><td>${p.monthlySearches.toLocaleString("en-US")}</td><td>${p.maxMembers}</td><td>${button}</td></tr>`;
  }).join("");

  return page(
    "Plans",
    `<h1>Plans for ${esc(company.name)}</h1>
${switcher}
<p>Current plan: <strong>${esc(plan.name)}</strong>${status && plan.id !== "free" ? ` (${esc(status)})` : ""}. Limits reset on the 1st of each month (UTC).</p>
<table>
<thead><tr><th>Plan</th><th>Price</th><th>Tool calls</th><th>Purchase orders</th><th>Searches</th><th>Members</th><th></th></tr></thead>
<tbody>${rows}</tbody>
</table>
${canBuy ? "<p>You'll pay on Stripe's secure page. This is a test-mode store: use Stripe's test card 4242 4242 4242 4242.</p>" : `<p class="warn">Only an owner or admin of ${esc(company.name)} can change its plan. Your role is ${company.role}.</p>`}`,
  );
}

const CheckoutForm = z.object({
  org: z.string().min(1).max(200),
  plan: PaidPlanId,
  attempt: z.uuid(),
});

async function startCheckout(request: Request, auth: Auth): Promise<Response> {
  // A form on another site can't start a checkout in your name: the browser
  // sends our cookie only to same-site requests (SameSite=Lax), and we also
  // require our own Origin.
  const origin = request.headers.get("origin");
  if (origin !== new URL(env.BETTER_AUTH_URL).origin) return page("Refused", "<h1>This request didn't come from this site</h1>", 403);

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInPage();

  const parsed = CheckoutForm.safeParse(Object.fromEntries(await request.formData()));
  if (!parsed.success) return page("Not valid", `<h1>That plan isn't one we sell</h1><p><a href="${BILLING_PATHS.page}">Back to plans</a></p>`, 400);
  const { org, plan, attempt } = parsed.data;

  // THE CHECK: the user's role in that company right now, from the membership
  // table (the same re-check background work uses). The company in the form
  // only says which of the user's companies they mean; this decides if they may.
  const tenant = await recheckEnvelope({ orgId: org, userId: session.user.id, requestId: attempt }, "billing-page");
  if (tenant === "not_a_member" || (tenant.role !== "owner" && tenant.role !== "admin")) {
    console.warn(JSON.stringify({ event: "billing_checkout", org_id: org, user_id: session.user.id, outcome: "refused_role" }));
    return page("Not allowed", "<h1>Only an owner or admin can change the company's plan</h1><p>Ask one of them to upgrade.</p>", 403);
  }

  try {
    const checkout = await openCheckout({ orgId: tenant.orgId, userId: tenant.userId, planId: plan, email: session.user.email, attempt });
    if (!checkout.ok) {
      return page("Already paying", `<h1>This company is already on ${esc(checkout.planName)}</h1><p>A second subscription would charge twice. Cancel the current one first, then choose the new plan.</p>`, 409);
    }
    console.log(JSON.stringify({ event: "billing_checkout", org_id: tenant.orgId, user_id: tenant.userId, plan, outcome: "created" }));
    return new Response(null, { status: 303, headers: { location: checkout.url, "cache-control": "no-store" } });
  } catch (error) {
    console.error("Checkout failed:", error instanceof StripeError ? error.message : safeErrorSummary(error));
    return page("Try again", `<h1>We couldn't open the payment page just now</h1><p><a href="${BILLING_PATHS.page}">Try again</a> in a moment.</p>`, 502);
  }
}

function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to see your plan</h1>
<form id="form">
  <label>Email <input name="email" type="email" required autocomplete="email"></label>
  <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
  <button type="submit">Sign in</button>
</form>
<p>Use the account you connected Stockroom with. <a href="${PAGES.signIn}">Create an account</a></p>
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

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Stockroom</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  table { border-collapse: collapse; width: 100%; } th, td { text-align: left; padding: 0.4rem; border-bottom: 1px solid #ddd; }
  label { display: block; margin: 0.75rem 0; } input { display: block; width: 100%; padding: 0.4rem; box-sizing: border-box; }
  button { padding: 0.4rem 0.9rem; } .warn, #error { color: #b00020; }
</style></head><body>${body}</body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "frame-ancestors 'none'",
        "x-frame-options": "DENY",
      },
    },
  );
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
