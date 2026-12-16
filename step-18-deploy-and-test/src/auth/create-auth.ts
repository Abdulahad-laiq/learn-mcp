import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { APIError, betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { STOCKROOM_SCOPES } from "../security/scope-names";
import { fetchClientMetadataResource } from "./cimd-fetch";

/** What the auth server needs from the outside world. */
export interface AuthConfig {
  /** The D1 binding (AUTH_DB). Left out only by the schema-generation CLI. */
  database?: BetterAuthOptions["database"];
  /** Where this Worker is served, e.g. https://learn-mcp-step-18.<you>.workers.dev */
  baseURL: string;
  /** Signs session cookies and the OAuth query. From .dev.vars, or `npx cf workers secrets update BETTER_AUTH_SECRET` (run by you). */
  secret: string;
}

/** Better Auth's routes live under this path, so its issuer is <baseURL>/api/auth. */
export const AUTH_BASE_PATH = "/api/auth";

/** Our own HTML pages (src/auth/pages.ts) that Better Auth sends the user to. */
export const PAGES = {
  signIn: "/sign-in",
  consent: "/consent",
  selectCompany: "/select-company",
  /** Where an invitee accepts an invitation (step 07): a signed-in page, see pages.ts. */
  acceptInvitation: "/accept-invitation",
} as const;

/** The MCP endpoint is the protected resource every token is made for. */
export function mcpResource(baseURL: string): string {
  return new URL("/mcp", baseURL).toString();
}

/**
 * Builds the Better Auth instance. It is a function, not a module-level
 * constant, so the Worker (src/auth/auth.ts) and the schema CLI
 * (auth.cli.ts) share one config without the CLI needing the Workers runtime.
 */
export function createAuth(config: AuthConfig) {
  // The hooks below need the finished instance (to create a company and read
  // memberships). These two are filled in right after betterAuth() returns,
  // which is long before any request runs a hook.
  type Membership = { organizationId: string; createdAt: Date };
  let memberships: (userId: string) => Promise<Membership[]> = async () => [];
  let createPersonalCompany: (userId: string) => Promise<unknown> = async () => {};

  const auth = betterAuth({
    // D1 binding passed straight in: Better Auth 1.7 talks to D1 natively.
    database: config.database,
    baseURL: config.baseURL,
    basePath: AUTH_BASE_PATH,
    secret: config.secret,

    // Choice 1 from the plan: email and password, nothing else to set up.
    // Users sign up on our sign-in page; there is no email verification yet.
    emailAndPassword: { enabled: true },

    // Better Auth's own rate limiter (slows password guessing and mass client
    // registration). Its counters live in D1 rather than in the Worker's
    // memory, which is not shared between requests or copies.
    rateLimit: {
      // Switched on explicitly: Better Auth only turns it on by itself when
      // NODE_ENV is "production", which a Worker never sets, so without this
      // it was off in the deployed server (found in the step 04 security review).
      enabled: true,
      storage: "database",
    },

    // Who is the client, for rate limits and session records? Cloudflare puts
    // the real visitor address in CF-Connecting-IP and overwrites any value a
    // visitor sends, so it can be trusted. Better Auth's default header
    // (X-Forwarded-For) isn't reliable on Workers, and without an address it
    // puts everyone in one shared bucket, so a few bad sign-ins anywhere
    // would block sign-in for everyone.
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    plugins: [
      // Signs access tokens (asymmetric keys stored in D1) and publishes the
      // public keys at /api/auth/jwks, so /mcp can check a token's signature.
      jwt({
        // Don't send a session JWT header on every auth response: tokens for
        // MCP clients come only from the OAuth token endpoint.
        disableSettingJwtHeader: true,
      }),

      // The OAuth 2.1 server for MCP. It is built on oauthProvider(), so we
      // don't add that plugin as well.
      mcp({
        // The audience: every token is stamped for this URL only, and a token
        // made for any other server is refused (prompt 5 checks this).
        resource: mcpResource(config.baseURL),

        // Where to send the user to sign in, and to approve the app.
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,

        // openid/profile/email identify the user; offline_access lets the
        // client get a refresh token so the user doesn't sign in every hour.
        // Step 16: plus our own scopes, what the app may do with /mcp
        // (src/security/scope-names.ts). They are published as scopes_supported
        // in the protected-resource metadata, so clients ask for them.
        scopes: ["openid", "profile", "email", "offline_access", ...STOCKROOM_SCOPES],

        // Dynamic Client Registration: only the fallback for clients that
        // don't support Client ID Metadata Documents yet. Deprecated in the
        // 2026-07-28 spec but still allowed. Open registration is needed
        // because a client registers before anyone has signed in.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Lets desktop clients with a http://127.0.0.1 callback register as
        // native apps without loosening the rules for web clients.
        clientRegistrationDefaultApplicationType: "infer",

        // After sign-in, before consent: make sure the user has picked the
        // company (tenant) this connection is for.
        postLogin: {
          page: PAGES.selectCompany,
          // Ask only when there is a real choice: no active company yet, or
          // more than one company and the user hasn't just picked one.
          shouldRedirect: async ({ session, user, isContinuation }): Promise<boolean> => {
            const activeOrgId = session.activeOrganizationId as string | null | undefined;
            if (!activeOrgId) return true;
            if (isContinuation) {
              // The client sends isContinuation; check the pick is a company
              // the user really belongs to before going on.
              return !(await isMember(user.id, activeOrgId));
            }
            return (await membershipCount(user.id)) > 1;
          },
          // The consent (and so the token) is tied to that company.
          consentReferenceId: ({ session }) => {
            const orgId = session.activeOrganizationId as string | null | undefined;
            if (!orgId) throw new Error("No company selected for this connection");
            return orgId;
          },
        },

        // Put the chosen company in the access token as org_id. /mcp reads it
        // from the verified token, never from a tool argument.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the client's ID is an HTTPS URL to a
      // JSON file describing it, which we fetch. Preferred by the spec.
      cimd({
        // Our Workers fetcher; Better Auth's ready-made one is Node-only.
        fetchClientMetadataResource,
        // Validate documents by the rules MCP 2026-07-28 pins.
        metadataProfile: "mcp-2026-07-28",
      }),

      // Companies (tenants), members and roles. The roles are owner, admin
      // and member; the creator is owner, and our tools treat owner like admin.
      organization({
        // Only our first-sign-in hook creates companies for now.
        allowUserToCreateOrganization: false,
        // This server sends no email, so the address on an invitation is only
        // proof of anything if the person accepting has PROVED they own it:
        // accept (or reject) only with a verified email that matches the
        // invitation (TENANCY.md, "Invitations"). The plugin checks the match
        // and, with this, the verification; the hook below checks both again.
        requireEmailVerificationOnInvitation: true,
        organizationHooks: {
          beforeAcceptInvitation: async ({ invitation, user }) => {
            if (!user.emailVerified || user.email.toLowerCase() !== invitation.email.toLowerCase()) {
              throw new APIError("FORBIDDEN", {
                message: "This invitation is for another email address, or your email address is not verified yet.",
              });
            }
          },
        },
      }),
    ],

    databaseHooks: {
      session: {
        create: {
          // Runs whenever someone signs in (or signs up). On their first
          // sign-in, give them a personal company with them as its owner.
          // Then start the session with a company selected, so a user with
          // only one company never sees the picker.
          //
          // This is a session hook rather than a user-created hook because
          // Better Auth may run user hooks after the first session already
          // exists, which would leave that session without a company.
          before: async (session) => {
            let orgId = await firstOrganizationId(session.userId);
            if (!orgId) {
              await createPersonalCompany(session.userId);
              orgId = await firstOrganizationId(session.userId);
            }
            return { data: { ...session, activeOrganizationId: orgId ?? null } };
          },
        },
      },
    },
  });

  memberships = async (userId) => {
    const ctx = await auth.$context;
    return ctx.adapter.findMany<Membership>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      sortBy: { field: "createdAt", direction: "asc" },
    });
  };
  // Created as a server action (a userId and no signed-in session), so the
  // allowUserToCreateOrganization: false rule above doesn't block it.
  createPersonalCompany = async (userId) => {
    const ctx = await auth.$context;
    const user = await ctx.internalAdapter.findUserById(userId);
    if (!user) return;
    await auth.api.createOrganization({
      body: {
        name: `${user.name || user.email}'s company`,
        slug: `personal-${user.id.toLowerCase()}`,
        userId: user.id,
      },
    });
  };

  async function firstOrganizationId(userId: string): Promise<string | undefined> {
    return (await memberships(userId))[0]?.organizationId;
  }
  async function membershipCount(userId: string): Promise<number> {
    return (await memberships(userId)).length;
  }
  async function isMember(userId: string, orgId: string): Promise<boolean> {
    return (await memberships(userId)).some((m) => m.organizationId === orgId);
  }

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
