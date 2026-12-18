// Step 20: the billing pages' paths, in a file of their own so the tools can
// link to them without importing the pages (and Better Auth with them).
export const BILLING_PATHS = { page: "/billing", checkout: "/billing/checkout", done: "/billing/done" } as const;
