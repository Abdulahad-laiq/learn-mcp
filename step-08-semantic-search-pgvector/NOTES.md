Live /mcp URL: https://learn-mcp-step-08.nafees-banquet123.workers.dev/mcp

# Step 08 notes: search by meaning with pgvector

## What changed from step 7

- **Its own resources.** The Worker is `learn-mcp-step-08`. Like step 7's, its resources are its own:
  - D1 sign-in database `learn-mcp-step-08-auth`
  - Neon branches `step-08` and `step-08-dev`, in the shared project and in `learn-mcp-tenant-bigretail`
  - Hyperdrive configs for both databases, with caching off
  - a new KV namespace

  It also gets the Workers AI binding `AI`. Step 07 is untouched and still live.
- **Passages and embeddings in Neon** (migration 0010). No separate vector database.
  - `policy_documents` and `policy_passages` hold one numbered rule per row, with a `vector(1024)` embedding and the name of the model that made it.
  - `products` gets a one-sentence `description` and a `description_embedding`.
  - The company (`org_id`) is in every key, row-level security is **forced** (`USING` and `WITH CHECK` on `app.tenant_id`), and TRUNCATE is revoked.
  - The migration runs on every tenant database (shared and dedicated).
- **Embeddings with bge-m3** (`@cf/baai/bge-m3`, 1,024 numbers) through the `AI` binding.
  - `embed()` checks that every vector has exactly 1,024 numbers.
  - The question and the passages must use the **same model**, because each model places meanings in its own space. A vector from one model compared with a vector from another means nothing. So every row records its model, and the tools refuse to compare across models.
  - Tests and CI use a small, free, offline test embedder (`EMBEDDINGS=test`).
- **`npm run embed`** splits `policies/company-a` or `company-b` into rules, embeds them and the products, and writes them in one transaction for one company. The Cloudflare token for the script is `WORKERS_AI_API_TOKEN` in the git-ignored `.dev.vars`.
- **New tools:**
  - `search_sales_policy` (read-only)
    - Embeds the question, then finds the 3 nearest rules **inside the company's transaction**, as `stockroom_app`, never taking a company from input.
    - Returns each rule with its document, line, similarity and a citation such as "Discounts, rule 1".
    - Below the threshold it returns `abstained: true`, no rules, and a message telling the model to say the policies don't cover it.
  - `find_products` (read-only): searches product descriptions by meaning, and abstains the same way.
  - `add_policy_document` (admin only, destructive):
    - Splits a document into one passage per rule, embeds them and replaces the old version in one transaction.
    - Gives a member a clear `Forbidden (403)`, and refuses documents over 20,000 characters or 50 rules.
- **HNSW indexes** (migration 0011) on passages and product descriptions, with pgvector's iterative scan turned on. The company filter still returns 3 of the caller's own rows when other companies' vectors are nearer.

## Retrieval: the question set, the numbers and the threshold

`evals/retrieval.json` has 12 questions, 6 per company:
- 5 the policies answer, each with the expected document and line, written in a user's own words rather than the policy's.
- 1 off-topic question, which must abstain.

`npm run eval:retrieval` reports two numbers: **found in the top three** and **abstained when it should**.

| Run | Model | Threshold | Found in the top three | Abstained when it should |
| --- | --- | --- | --- | --- |
| First run | bge-m3 | 0.50 (the book's start) | 9 of 10 | 1 of 2 |
| After rewording the "discounts never stack" rule | bge-m3 | 0.50 | 10 of 10 | 1 of 2 ("How do I reset my email password?" got through at 0.531) |
| **Chosen** | bge-m3 | **0.55** | **10 of 10** | **2 of 2** |
| CI (`npm test`) | test embedder | 0.30 | 10 of 10 | 2 of 2 |

- **Threshold chosen: 0.55 for policies.** The off-topic questions reached at most 0.531, and every expected rule scored at least 0.562, so 0.55 sits between them. The gap is narrow, so I re-run the eval whenever the policies or the model change.
- **Products: 0.6.** One-sentence descriptions score close together: "a laptop with plenty of RAM" still reached the biscuits at 0.56. The right answer ("something to wash plates" finding the dish liquid) scored 0.64.
- **What failed first, and the fix:** "Can I combine the bulk discount with the repeat customer discount?" missed rule 4, because rule 4 said "never stack" and never said "combine". I reworded the rule so it says what stacking means. That fixed the policy, not the search.
- **CI:** `test/retrieval-eval.test.ts` runs the same 12 questions with the test embedder in `npm test`. It fails if either number drops below the pass mark in `evals/retrieval.json` (10 and 2).
- **Search by words beside meaning:** I tried 3 product-code questions (BR-5K, MJ-12 and BT-900). Meaning alone found all 3 in the top three, and adding Postgres full-text search with rank fusion changed nothing, so **I did not add hybrid search**. The question set didn't show it helps.

## Index and cost

- **EXPLAIN today** (about 20 rules a company):
  - `Seq Scan` on `policy_passages` filtered by company, then `Sort`, in **0.14 ms**. Postgres skips the HNSW index even though it exists, and that's correct at this size.
  - The vectors are stored out of line, so a scan only reads the vectors of rows that pass the company filter.
- **When the index starts to matter:** I tested on a temporary table, with one company holding 20,000 rules. With **no index**, a search took **87 ms**; **with HNSW**, the planner chose the index by itself and it took **1 to 8 ms**. The index took 30 s to build and 157 MB. It matters when **one company** has several thousand rules or products, not when many small companies share the table.
- **Storage per 1,000 passages:** about 5 MB of rows plus about 8 MB of HNSW index, roughly **13 MB**. On Neon's free 0.5 GB that's about 35,000 passages.
- **Workers AI per 1,000 passages:** about 40,000 tokens, which is about 43 neurons, roughly **$0.0005**. A question is about 20 tokens. The free 10,000 neurons a day covers millions of tokens, so this step cost $0.

## Tenant isolation

- Passages and embeddings use the same forced row-level security as every other business table, and the search runs only inside the company's transaction, as `stockroom_app`, which can't bypass it.
- `test/tenancy/cross-tenant.test.ts` uses two companies, A on the shared database and B on its own. Each has a nearly identical discount rule and cold-box product, **and** a stray copy planted in the other company's database.
  - `search_sales_policy` and `find_products`, asked as each company (even with the other's name in the question), return only the caller's own rules and products.
  - The raw search query, run as the caller with **no** `WHERE org_id`, sees only the caller's rows.
  - `add_policy_document` writes only to the caller's company.
  - Every tool is in the suite: a new tool that isn't added fails the test.
- `npm test`: 22 files, 251 tests, all passing.

## Deployed and verified

- Deployed on 2026-12-10, with a fresh `BETTER_AUTH_SECRET` set as a Worker secret.
- Test users:
  - **companya@gmail.com** (Company A) with company A's policies: up to 15% off, 14-day returns.
  - **companyb@gmail.com** (Company B) with company B's policies: up to 10% off, 7-day returns.
  - Both have the sample sales and 13 products with embedded descriptions.

| What I asked | Company A | Company B | Screenshot |
| --- | --- | --- | --- |
| "A shop is placing its very first order with us. Can I give them 20% off?" | No: 15% at most (Discounts, rule 1); also mentioned Credit terms, rule 1 | No: 10% at most (Discounts, rule 1, quoted) | `claude.png`, `chatgpt.png` |
| "What is our policy on staff parental leave?" (must abstain) | Abstained: the sales policies don't cover it; ask your manager or HR | Abstained: no policy covers parental leave; ask your manager | `claude.png`, `chatgpt.png` |
| "Do we sell anything for cleaning dirty dishes?" | Abstained: Dishwashing Liquid 750ml ranked first, but at 0.559, below the 0.6 product threshold | Same as Company A (same sample catalog) | |
| "How many days does a customer have to send back unopened goods?" | 14 days (Returns, rule 1, 0.784) | 7 days (Returns, rule 1, 0.814) | |

The first two rows come from Claude (Company A) and ChatGPT (Company B). I checked the last two rows on the deployed database by running the same search query with bge-m3 for each company.

**The dishes question showed me something:** the right product ranked first, but its score (0.559) was below the product threshold of 0.6, so the tool abstained. I chose 0.6 from four questions I tried by hand, not from the question set, because the question set only measures policies. One-sentence product descriptions score close together ("a laptop with plenty of RAM" still reached the biscuits at 0.56), so one threshold can't separate every right answer from every off-topic question. The fix is to add product questions to `evals/retrieval.json` and tune the product threshold on them, the same way I tuned 0.55 for policies.

## Practice questions

I answered all fifteen practice questions on my own, then checked them against the key. For any I got wrong, I read why each wrong option fails and studied the concept behind it.


## Submission evidence

- `claude.png`: a cited policy answer and an abstention in Claude.
- `chatgpt.png`: a cited policy answer and an abstention in ChatGPT.

## Reflection

- **What I learned:** a search by meaning turns every rule, and every question, into 1,024 numbers, and returns the rules that point in the same direction as the question. A good search also knows when it has nothing: below a threshold it abstains, so the model never passes off the nearest wrong rule as the answer. I learned to set that threshold by measuring, with a fixed set of questions that also runs in CI. And because the vectors sit in the same Neon tables under the same row-level security, one company's search can never reach another company's policies.
- **What was hard and how I got past it:** picking the threshold. At the book's starting value of 0.5, an off-topic question about resetting an email password slipped through, and one real question missed because the rule didn't use the words a user would. The eval showed me both problems in numbers, so I raised the threshold to 0.55 and reworded the rule, instead of guessing. Setting the Worker secret also tripped me up: I put the value where the name goes. Now I run the command first and paste the value only when it asks.
- **What I will learn next on my own:** how a real model copes with exact product codes and with other languages, such as an Urdu question against English policies, and when adding search by words is worth it. After that, React widgets for MCP Apps in step 9.
