# Architecture: the boundaries of the Stockroom sales server

When a coding agent writes most of the code, nobody reads every line, so the shape of the server is the control (book lesson 15.10). These are the boundaries this server keeps. Each one is written from the code as it is today, and `scripts/check-architecture.sh` checks every one on each push (`.github/workflows/step-19.yml`), so a change that crosses one fails the build. Run it yourself with `npm run check:architecture`.

**Never change a rule and the code it governs in the same change.** If a rule is wrong, change the rule first, on its own, with the reason; then the code.

## The rules

| # | Rule | Why |
| --- | --- | --- |
| 1 | Only `src/db.ts` imports the `pg` driver as a value, opens a connection (`new Client`, `new Pool`) or calls `set_config`. Other modules may `import type` from `pg`, to type the `db` they are handed. | Row-level security works only if the company is set in the same transaction as the query. One module doing both means there is one place to get it right, and one place to review. |
| 2 | Tools (`src/tools`) and widgets (`src/widgets`, `widgets/src`) never import `pg`, and tools import nothing from `src/db.ts` except `forTenant`. | A tool can't reach the database without a tenant transaction, so a new tool can't forget the company. |
| 3 | Only `src/index.ts` calls `resolveTenant` (inside `src/tenant`, where it is defined). | The company, user and role are resolved once per request, from the verified token, and re-checked against the database. A second resolver would be a second answer. |
| 4 | Strings that start with `org:` (KV keys, Durable Object names) are built only in `src/tenant/names.ts`, and only `src/state/index.ts` picks a Durable Object (`getByName`, `idFromName`). | A name built by hand could leave out or misplace the company; one helper makes every name the same shape: `org:<orgId>:user:<userId>`. |
| 5 | No tool's input has an `orgId`, `org_id`, `userId`, `user_id` or `organizationId` field. | The company and user come only from the token. If the model could pass them, a prompt injection could too. |
| 6 | `BETTER_AUTH_SECRET` is read only in `src/auth`, and `CONFIRMATION_SECRET` only in `src/security/confirm.ts`. | A secret read in one place is easy to rotate and can't leak through a tool result or a log line written elsewhere. |
| 7 | Widgets import nothing from `src/tools`, `src/db.ts` or `src/tenant`. | A widget runs in the user's chat, in a sandboxed iframe. It gets only the data its tool returned, never server code. |

## What the check can't see

The top of `scripts/check-architecture.sh` lists it: imports written another way (a re-export, an alias, a dynamic import), logic mistakes inside the allowed files, and IDs taken from free text. Those are what the tests are for, above all the cross-tenant suite (`test/tenancy/`) and the two-users suite (`test/two-users.test.ts`). The same boundaries are also checked from inside the Workers runtime by `test/architecture.test.ts`.

## Proof the check works

To prove a rule isn't checking nothing, add a forbidden import on purpose, run the check, see it fail, and undo the edit. The output of that run is in `NOTES.md`.
