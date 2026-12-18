// Creates Stockroom's two paid plans in YOUR Stripe account, in TEST mode:
// one product and one monthly price per plan, each price with a lookup key
// (stockroom_team_monthly, stockroom_business_monthly). The Worker finds a
// price by that key (src/billing/stripe.ts), so no price ID is written down.
//
//   npm run stripe:setup
//
// Reads STRIPE_SECRET_KEY from .dev.vars and refuses anything but a test key
// (sk_test_...). Safe to run again: a plan whose lookup key already exists is
// skipped. It prints IDs and names only, never the key.

import { PAID_PLAN_IDS, PLANS } from "../src/billing/plans.ts";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_")) {
  throw new Error("Put your Stripe TEST secret key (sk_test_...) in .dev.vars as STRIPE_SECRET_KEY. Live keys are refused.");
}

async function stripe<T>(method: "GET" | "POST", path: string, params: Record<string, string>): Promise<T> {
  const query = new URLSearchParams(params);
  const response = await fetch(`https://api.stripe.com/v1${path}${method === "GET" ? `?${query}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    ...(method === "POST" && { body: query }),
  });
  const data = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(`Stripe ${method} ${path} failed (${response.status}): ${data.error?.message ?? "unknown error"}`);
  return data;
}

for (const id of PAID_PLAN_IDS) {
  const plan = PLANS[id];
  const lookupKey = plan.stripeLookupKey!;
  const existing = await stripe<{ data: { id: string }[] }>("GET", "/prices", { "lookup_keys[]": lookupKey, limit: "1" });
  if (existing.data[0]) {
    console.log(`${plan.name}: already set up (price ${existing.data[0].id}, lookup key ${lookupKey})`);
    continue;
  }
  const product = await stripe<{ id: string }>("POST", "/products", {
    name: `Stockroom ${plan.name}`,
    description: `${plan.monthlyToolCalls.toLocaleString("en-US")} tool calls, ${plan.monthlyPurchaseOrders.toLocaleString("en-US")} purchase orders and ${plan.monthlySearches.toLocaleString("en-US")} searches by meaning a month, up to ${plan.maxMembers} members.`,
  });
  const price = await stripe<{ id: string }>("POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.priceCents),
    "recurring[interval]": "month",
    lookup_key: lookupKey,
  });
  console.log(`${plan.name}: created product ${product.id} and price ${price.id} (lookup key ${lookupKey})`);
}
console.log("Done. Checkout links: /billing on your Worker shows one button per plan.");
