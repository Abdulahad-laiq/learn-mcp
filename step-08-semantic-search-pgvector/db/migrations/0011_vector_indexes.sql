-- 0011: HNSW vector indexes for search by meaning (book lesson 19.13).
--
-- Without an index, a search reads every passage of the company and sorts
-- them by distance (EXPLAIN shows "Seq Scan" then "Sort"). At this step's
-- size, a few dozen rules a company, that takes well under a millisecond,
-- and Postgres keeps choosing it even after this index exists, because
-- reading 2 pages is cheaper than walking a graph.
--
-- HNSW is an approximate index: a graph of "nearby" vectors that a search
-- walks from the top, visiting a few hundred vectors instead of all of them.
-- It starts to matter at tens of thousands of passages in one database
-- (many companies, or long documents), where a full scan reads megabytes
-- per question. It costs memory and build time, and gives approximately the
-- nearest rows, which the retrieval question set checks for us.
--
-- vector_cosine_ops: the index must use the same distance as the query
-- (<=>, cosine). An index built for another operator is never used.
--
-- Multi-tenancy: the index covers all companies in the database, and the
-- company filter (org_id, plus row-level security) is applied to what the
-- graph walk returns. With many companies the nearest 40 vectors overall may
-- hold none of yours, so the search code turns on pgvector's iterative scan
-- (src/search/search.ts), which keeps walking until it has enough rows that
-- pass the filter. Never drop the org_id filter to "help" the index.
--
-- Like every migration, it runs on EVERY tenant database, with
-- npm run db:pg:migrate:all[:step].

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
