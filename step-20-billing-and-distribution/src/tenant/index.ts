// The tenant module: one tenant context per request, and the helpers that
// carry the company into every name and message. See TENANCY.md.
export { getTenant, isAdmin, ROLES, TIERS, toAuthInfo, type Role, type TenantContext, type Tier } from "./context";
export { companyObjectName, tenantEnvelope, tenantKey, tenantObjectName, type TenantEnvelope } from "./names";
export { recheckEnvelope, resolveTenant, strongestRole, type TenantProblem } from "./resolve";
export { routeFromRow, SHARED_ROUTE, TENANT_BINDING, type TenantRoute } from "./route";
