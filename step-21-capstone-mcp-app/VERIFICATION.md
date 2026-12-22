# Verification: Stockroom Inventory (step 21), 2026-12-22, commit ____

**Draft, not complete.** Levels 1 and 2 were run on 2026-12-22 on uncommitted code (on top of `7c9f201`). Level 4 was compared the same day. Level 3 is not finished. Before tagging, fill in the commit above, and run levels 1 and 2 again if any code has changed.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | Typecheck (`src`, `test`, `widgets`), architecture check (12 rules), secret check | **Pass** | `npm run typecheck`, `npm run check:architecture`, `npm run check:secrets`, run locally. No CI run yet |
| 2. Automated tests | 285 tests in 26 files, including the cross-tenant suite, in the Workers runtime against a throwaway Neon branch | **284 passed, 1 failed** in the full run. The failed test's file then passed alone, 19 of 19 (see below) | `npx vitest run --maxWorkers=2`, run locally. No CI run yet |
| 2. Eval set (`npm run evals`) | Not run | **Not done** | Needs an eval token for staging |
| 3. Running app, by hand | 12 prompts on staging and the same 12 on production, in claude.ai, Claude Desktop and ChatGPT, as the company owner (2026-12-21) | **12 of 12 in each app**, as I reported them | NOTES.md, "Evaluation results". Screenshots from production: the dashboard (`claude.png`, `chatgpt.png`), the low-stock table (`claude-1.png`, `chatgpt-1.png`) and the reorder form (`claude-2.png`, `chatgpt-2.png`) |
| 3. Running app, agent-driven browser | Not run | **Not done** | Will go in `verification/browser/` |
| 4. Business answers | 5 questions, compared with the real tools over `/mcp` (money, quantities and dates exact) | **5 of 5 match**. Case 3 checks the lead time only. **Claude worked out the expected answers from the seed data; I have not checked them by hand** | `verification/oracle.md`, `test/oracle.test.ts` (4 tests, added after the full run above) |

**Browser driver for level 3 (my choice, and why):** ____

## What failed and what I changed

- **One test failed in the full run (2026-12-22).** In `test/rls-gaps.test.ts`, "create_purchase_order: another company's supplier gets the same refusal as one that never existed" got a 503 (temporarily unavailable) where it expected a normal reply. The request was refused before the test could compare anything, so no other company's data was shown. The file passed when run alone, with no code change. The likely cause is the test database dropping a connection under load, which happened in earlier runs too, but this one was not traced to its root. The full suite has not yet passed in one run on this code.
- **The low-stock list needed a second try in Claude on production.** In `claude-1.png`, Claude says it is trying the list "once more" and that it "loaded this time". The cause of the first failure has not been looked into.
- **Approving an order twice was an error** (found by the tests added on 2026-12-21). It now says "Already approved; nothing changed", so a retry is safe.

## What this does not prove

- That a person agrees with the business answers: Claude worked out the expected ones, and it also helped build the app.
- That every figure on the screens matches: only oracle cases 1 and 2 can be read from the screenshots (they match in both apps). Cases 3 to 5 were compared with the tools' results only.
- That staff see the right things in a real app: the hand runs used the owner account only. Staff permissions are covered by automated tests.
- That an upgrade works on production: no test payment has been made there.
- That a real client accepts it: the client in `CLIENT.md` is simulated.
- How it behaves with many users at once, or with a full-size catalog.
