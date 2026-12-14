// Step 16: the OAuth scopes this server defines (see scopes.ts for what each
// tool needs). Clients find them in /.well-known/oauth-protected-resource/mcp
// (scopes_supported) and in the 401's WWW-Authenticate header, and ask the
// user to grant them when connecting.

/** Every call to /mcp needs this one (checked by requireMcpAuth in src/index.ts). */
export const READ_SCOPE = "stockroom:read";
/** Tools that create or change the caller's own work: orders, drafts, reports. */
export const WRITE_SCOPE = "stockroom:write";
/** Tools that change the company itself: members, settings, playbook, policies, imports, approvals. */
export const ADMIN_SCOPE = "stockroom:admin";

/** The scopes this server defines, in the order clients should ask for them. */
export const STOCKROOM_SCOPES = [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE] as const;
