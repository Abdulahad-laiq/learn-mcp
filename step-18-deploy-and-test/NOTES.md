Live /mcp URL: https://learn-mcp-step-18.dev-abdulahad123.workers.dev/mcp

Staging: https://learn-mcp-step-18-staging.dev-abdulahad123.workers.dev/mcp

# Step 18: Deploy and test

## Summary

Stockroom's sales assistant now runs in three separate environments, and a release reaches production only after the tests, a staging deploy, an eval gate and my approval.

- **One config, three environments.** `cloudflare.config.ts` is a switch on the mode, reading from `environments.ts`. `cf dev` runs development (local only). `--mode staging` and `--mode production` each give a separate Worker with its own sign-in database (D1), KV, two Hyperdrives, Neon branch, queues and Workflow. A wrong mode such as `--mode prod` is refused, so nothing falls back to production by mistake.
- **Scripts per environment.** `npm run deploy:staging` and `npm run deploy:production` run `cf deploy --mode …`. Database scripts name the environment too (`db:migrate:staging`, `db:seed:production`, `embed:staging`, …), and the remote ones refuse to run without a mode.
- **Build once, deploy that build.** CI runs `cf build` once per environment and deploys exactly that output with `cf deploy --prebuilt`. cf refuses a prebuilt deploy whose mode doesn't match, so a staging build can't land on production.
- **No secrets committed.** Each environment has its own secrets: `.dev.vars`, `.dev.vars.staging` and `.dev.vars.production`, all git-ignored. `npm run check:secrets` fails if a secrets file or a secret value would be committed, and it runs in CI.
- **A release pipeline with an eval gate** (`.github/workflows/step-18.yml`), described below.
- **A manual test plan** for every tool and widget in claude.ai, Claude Desktop and ChatGPT ([MANUAL-TEST-PLAN.md](MANUAL-TEST-PLAN.md)), with a short "Minimal run" at the top.

## Environments

| | Development | Staging | Production |
| --- | --- | --- | --- |
| Worker | runs locally (`npm run dev`) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Sign-in database (D1) | local only | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| Neon branch (shared and BigRetail) | `step-18-dev` | `step-18-staging` | `step-18` |
| Hyperdrive | local connection string (`.env`) | 2 staging configs | 2 production configs |
| Queues, Workflow | local | `learn-mcp-step-18-staging-*` | `learn-mcp-step-18-*` |
| Secrets | `.dev.vars` | `.dev.vars.staging` | `.dev.vars.production` |
| Domain | localhost | workers.dev | workers.dev (one line in `environments.ts` adds a custom domain later) |

No tenant data or settings are shared between environments: each one has its own sign-in database, Neon branch, KV and secrets, and its own test accounts and companies.

## Deployment

| Environment | Version | How |
| --- | --- | --- |
| Staging | `37df53cb-9db8-4cb5-a525-952cce48be3e` | First deploy from my own terminal: `npm run deploy:staging -- --secrets-file .dev.vars.staging` |
| Production | `1106a05b-a1ee-47b5-9afe-a1c84b88c899` | The same, with `production` |

Before each deploy, Claude applied the D1 and Neon migrations and did a dry run. The dry run uploads nothing and showed that the build used only that environment's resources. I ran the deploy myself because it uploads the secrets. After that, every new version keeps the secrets, so CI never holds them.

Each environment got two test owners: Owner A signed up from Claude and Owner B from ChatGPT, each with their own company. Each company was then seeded with the sample sales (`db:seed:*`, 245 orders) and its sample policies (`embed:* --set company-a` / `company-b`).

## The release pipeline (CI)

| When | Job | What it does |
| --- | --- | --- |
| Every push and pull request | `check` | Type check, architecture check, secret check and the full tests. On main, skipped tests fail the run |
| A push or merge to main | `build` | `cf build` once for staging and once for production |
| | `deploy-staging` | Deploys the staging build with `cf deploy --prebuilt` |
| | `evals` | Runs the step 17 eval script against staging with Claude Haiku 5.5, then `npm run evals:gate` |
| | `deploy-production` | Waits for my approval (GitHub environment "production", required reviewer), then deploys the production build from the same run |

**The eval gate.** `evals/baseline.json` holds the recorded Haiku result: 27 of 30 chose a right tool, widgets right in 7 of 7, and the connector run 6 of 6. The release stops in any of these cases:

- the choice score falls by more than 1;
- any widget or connector check fails;
- the run used another model;
- the eval set changed without the baseline being updated.

Why one drop is allowed on choice: the model can flip one borderline prompt between two runs of the same code (E17, E19 and E23 are on that edge).

The connector run needs a signed-in user. In CI, `scripts/eval-sign-in.ts` signs a staging test account in with no browser and gets a fresh read-only token on each run. Cost: about $0.06 per merge to main, capped at $0.75.

**Set up on GitHub (by hand):** the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, the `staging` environment with `ANTHROPIC_API_KEY`, `EVAL_USER_EMAIL` and `EVAL_USER_PASSWORD`, and the `production` environment with me as its required reviewer. The step 17 Neon secrets are repository-wide, so the tests reuse them. The eval account is a staging-only test account with its own password.

**First automated release (CI and CD), 2026-12-16:** run step-18 #3 on main, commit `4bd36ce`, all 6 jobs green in 26 min 13 s.

| Job | Result |
| --- | --- |
| `check` (19 min 45 s) | Type check, architecture, secrets, and the tests: 34 of 34 files, **429 of 429** passing |
| `build` (staging, production) | Both built once |
| `deploy-staging` (27 s) | Staging updated from the build |
| `evals` (1 min 56 s) | Eval gate passed against staging |
| `deploy-production` (26 s) | Waited for my approval, then deployed the same build to production. `/mcp` still answers 401 without a token |

Screenshots: `github-CI.png` (the workflow runs) and `github-CD.png` (the pipeline graph, test report and my production approval).

**What I fixed on the way.** Pushing the commit and the `step-18-done` tag together started duplicate runs. Each test run needs a temporary Neon branch, and the free plan's 10-branch limit was hit, so the extra runs failed in 30 seconds. Both workflows now run on branch pushes only (`branches: ["**"]`), so a tag starts no run. I deleted the failed runs that came from it.

## Testing

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass |
| `npm run check:architecture` | pass, all 7 rules |
| `npm run check:secrets` | pass. A planted fake secret made it fail as expected, then I removed it |
| `npm test`, full suite on a throwaway Neon branch | 428 of 429. The one failure was a report test that timed out (90 s) while the machine was also building and deploying. That file plus the new eval-gate tests then passed 26 of 26 alone |
| Release gate (`npm run evals:gate`) on sample results | 27 and 26 pass. 25, a lower connector score, an Opus run and a missing run are all blocked |
| Headless eval sign-in, against the local server | A throwaway account got a token and listed 29 tools. A wrong password was refused |
| Live `/mcp` without a token, staging and production | `401`, with the OAuth discovery naming each environment's own URL |

## Cross-client test (manual)

The full plan is in [MANUAL-TEST-PLAN.md](MANUAL-TEST-PLAN.md): about 60 rows covering all 29 tools and 4 widgets. The automated tests and evals already check tool choice for every tool, so I ran the "Minimal run" at the top of the plan. It covers what only a person can see.

**Staging**

| Row | Claude (claude.ai) | ChatGPT |
| --- | --- | --- |
| Connect, sign in, consent | pass | pass |
| 2.1 Sales chart widget | pass (`claude-staging-chart.png`) | pass (`chatgpt-staging-chart.png`) |
| 2.3 to 2.5 Orders table, next page, a business question | pass | pass |
| 2.6, 2.7 | answer fine, but no `compare_designs` call | answer fine, but no `describe_schema` call |
| 3.1 Policy search with a citation | | pass: refused 20%, cited "Discounts, Rule 1" (`chatgpt-staging.png`) |
| Order form widget | pass, and an order was created through it (`claude-staging.png`) | |
| Report status widget | | pass (`chatgpt-staging.png`) |
| A write with confirmation | pass: the first call asked to confirm, and after "yes" the rule was saved to Company A's playbook | |
| **Tenant isolation** | | pass: Owner B's playbook and policy reads came from Company B only, and Company A's rule did not appear (logs: Company B's `org_id`) |

**Production**

| Row | Claude | ChatGPT |
| --- | --- | --- |
| Connect, sign in, consent | pass | pass |
| Sales chart widget | | pass (`chatgpt.png`) |
| A write with confirmation | pass: Claude found the existing rule, asked how to change it, and saved version 2 of the playbook (`claude.png`) | |
| **Tenant isolation** | | pass: Owner B asked "What does our company playbook say about order approvals?" and got "Playbook not configured". Company A's 200,000-rupee rule did not appear |

**Claude Desktop** (`claude-desktop.png`, staging): it used the step 18 server and gave the right top 5 customers. The chart widget was not visible in Desktop (row 11.1), so I recorded it as a Desktop difference. claude.ai showed the same widget.

**What I learned running it**

- With many Stockroom connectors switched on (steps 1 to 17), Claude picked an older server. Only the step 18 connector should be on, or the prompt should name it.
- "1 failed" in Claude was the confirmation step working: the server answers "Confirmation needed: nothing has been done yet" and marks it as an error on purpose.
- The first policy search on staging failed because seeding copies sales data, not policies. Loading each company's policies (`npm run embed:staging`) fixed it.

## Known limits

- CI can't check how widgets render in Claude and ChatGPT, write tools really running, or confirmations. Those stay in the manual pass.
- Database migrations for staging and production are applied by hand before merging a change that needs one.
- The model sometimes answers from what it already knows instead of calling the expected tool (2.6, 2.7).
- The Desktop chart widget is unconfirmed.

## Practice questions

I answered all 15 practice questions, then checked the key and studied the concept behind each one I got wrong.

## Reflection

- **What I learned:** Staging and production are two separate servers, not two names for one. Each has its own address, sign-in database, data and secrets, so a client needs a separate connector for each, and a test account on staging doesn't exist on production. One config file with a switch on the mode builds both. Building once and deploying that exact build (`--prebuilt`) means what I tested is what goes live. A release gate turns the evals into a rule: production waits until the pass rate holds and I approve.
- **What was hard and how I got past it:** Claude kept answering from my older step 16, 17 and 15 servers. I had more than 15 Stockroom connectors with the same tools, so I switched off every one except step 18. "1 failed" looked like a bug, but it was the confirmation step working. Production had none of my staging accounts, so I signed up again there. The first deploy of each Worker needs its secrets, so I ran that one command in my own terminal with the secrets file, and Claude never saw the values.
- **What I will learn next on my own:** I set up the GitHub secrets and environments and watched the first automated release go from tests to staging, the eval gate and my approval to production. Next I'll practise a rollback with `cf` versions, and make the test run faster so a release takes less than 26 minutes.
